// Package hub wires the server together: the database, the local agent, every
// service and the HTTP listener. It is what `sett` runs.
package hub

import (
	"context"
	"database/sql"
	"errors"
	"log/slog"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"sync"
	"time"

	"github.com/srrma/sett/internal/agent"
	"github.com/srrma/sett/internal/agent/collect"
	"github.com/srrma/sett/internal/agent/docker"
	"github.com/srrma/sett/internal/config"
	"github.com/srrma/sett/internal/core"
	"github.com/srrma/sett/internal/db"
	"github.com/srrma/sett/internal/gametemplates"
	"github.com/srrma/sett/internal/httpapi"
	"github.com/srrma/sett/internal/security"
	"github.com/srrma/sett/internal/wire"
)

type Options struct {
	Config  config.Config
	WebRoot *string
	// SkipTimers stops the background jobs, for tests.
	SkipTimers bool
	Logger     *slog.Logger
}

type Hub struct {
	Config config.Config
	DB     *sql.DB
	URL    string

	server   *httpapi.Server
	agentHub *httpapi.AgentHub
	http     *http.Server
	cancel   context.CancelFunc
	stops    []func()
	closeMu  sync.Mutex
	closed   bool
}

const retentionInterval = time.Minute
const lastVacuumKey = "last_vacuum_at"

func Start(ctx context.Context, options Options) (*Hub, error) {
	cfg := options.Config
	logger := options.Logger
	if logger == nil {
		logger = slog.New(slog.NewTextHandler(os.Stderr, &slog.HandlerOptions{Level: slog.LevelInfo}))
	}
	if err := os.MkdirAll(cfg.DataDir, 0o750); err != nil {
		return nil, err
	}
	conn, err := db.Open(filepath.Join(cfg.DataDir, "sett.db"))
	if err != nil {
		return nil, err
	}
	cleanup := func(err error) (*Hub, error) {
		conn.Close()
		return nil, err
	}

	secretKey, err := security.LoadOrCreateSecretKey(cfg.DataDir)
	if err != nil {
		return cleanup(err)
	}
	hubKey, err := security.LoadOrCreateHubKey(cfg.DataDir)
	if err != nil {
		return cleanup(err)
	}

	runCtx, cancel := context.WithCancel(ctx)
	h := &Hub{Config: cfg, DB: conn, cancel: cancel}

	paths := collect.DefaultPaths()
	if cfg.HostProc != "" {
		paths.Proc = cfg.HostProc
	}
	if cfg.HostSys != "" {
		paths.Sys = cfg.HostSys
	}
	collector := collect.NewCollector(paths, 120*time.Millisecond)
	dockerClient := docker.NewClient(docker.Options{SocketPath: cfg.DockerSocket})

	metrics := core.NewMetricsService(conn)
	events := core.NewEventBus(nil)
	jobs := core.NewJobService(events)
	templates, err := gametemplates.LoadTemplates()
	if err != nil {
		return cleanup(err)
	}

	stackForGame := func(string) (string, bool) { return "", false }
	runtime := agent.NewRuntime(agent.RuntimeOptions{
		Collector: collector,
		Docker:    dockerClient,
		ListeningPorts: func() []wire.PortUse {
			return agent.ListListeningPorts(paths.Proc)
		},
		StacksDir: cfg.StacksDir,
		DataDir:   cfg.DataDir,
		StackForGame: func(gameID string) (string, bool) {
			return stackForGame(gameID)
		},
	})
	localAgent := core.NewLocalClient(collector, dockerClient, runtime, func() []wire.PortUse {
		return agent.ListListeningPorts(paths.Proc)
	})

	apps := core.NewAppService(conn, localAgent, core.LocalHostID, cfg.StacksDir, events)
	stacks := core.NewStackService(conn, localAgent, core.LocalHostID, cfg.StacksDir,
		docker.NewComposeRunner(""), jobs, events, func() error { return apps.Sync(runCtx) })
	games := core.NewGameService(conn, secretKey, templates, stacks, cfg.StacksDir, cfg.DataDir,
		localAgent, core.LocalHostID, events, 0)
	stackForGame = func(gameID string) (string, bool) {
		stack := games.StackForGame(gameID)
		if stack == nil {
			return "", false
		}
		return stack.Name, true
	}

	notifications := core.NewNotificationService(conn, secretKey, nil)
	monitors := core.NewMonitorService(conn, core.LocalHostID, localAgent, notifications, nil)
	alerts, err := core.NewAlertService(conn, notifications, nil)
	if err != nil {
		return cleanup(err)
	}
	updates := core.NewUpdateService(conn, localAgent, nil)
	limiter := security.NewLoginLimiter(security.LimiterOptions{})

	if metadata, err := collector.Metadata(runCtx); err == nil {
		if _, err := core.EnsureLocalHost(conn, &metadata, time.Now().UnixMilli()); err != nil {
			return cleanup(err)
		}
	} else if _, err := core.EnsureLocalHost(conn, nil, time.Now().UnixMilli()); err != nil {
		return cleanup(err)
	}

	registry := core.NewHostRegistry(conn, metrics, events, jobs, cfg.StacksDir)
	registry.RegisterLocal(&core.HostServices{
		HostID: core.LocalHostID, Client: localAgent, Apps: apps, Stacks: stacks, Games: games,
	})

	webRoot := ""
	if options.WebRoot != nil {
		webRoot = *options.WebRoot
	} else if cfg.WebRoot != "" {
		webRoot = cfg.WebRoot
	} else {
		webRoot = findWebRoot()
	}
	if webRoot != "" {
		if info, err := os.Stat(webRoot); err != nil || !info.IsDir() {
			webRoot = ""
		}
	}

	agentHub := httpapi.NewAgentHub(httpapi.AgentHubOptions{
		DB: conn, Events: events, Registry: registry, HubKey: hubKey, Logger: logger,
	})
	h.agentHub = agentHub
	server := httpapi.New(&httpapi.App{
		Config: cfg, DB: conn, SecretKey: secretKey, Metrics: metrics, Apps: apps,
		Stacks: stacks, Games: games, Monitors: monitors, Alerts: alerts,
		Notifications: notifications, Updates: updates, Jobs: jobs, Events: events,
		Agent: localAgent, Registry: registry, HubKey: hubKey, Limiter: limiter,
		Version: wire.Version, WebRoot: webRoot, InstallerPath: findInstaller(),
		Logger: logger, AgentHub: agentHub,
	})
	h.server = server

	sampler := core.StartSampler(localAgent, conn, metrics, core.LocalHostID, events)
	go sampler.Run(runCtx, 10*time.Second)
	if _, err := stacks.List(runCtx); err != nil {
		logger.Warn("stack scan failed", "err", err)
	}
	_ = sampler.CollectNow(runCtx)

	if !options.SkipTimers {
		h.stops = append(h.stops, apps.StartSync(runCtx, time.Minute, func(err error) {
			logger.Warn("app list refresh failed", "err", err)
		}))
		offline := core.StartOfflineMonitor(conn, events, registry.IsConnected, 5*time.Second, nil)
		h.stops = append(h.stops, offline.Stop)
		h.stops = append(h.stops, games.StartBackupSchedule(runCtx))
		h.stops = append(h.stops, games.StartPlayerRefresh(runCtx))
		h.stops = append(h.stops, monitors.Start(runCtx, 15*time.Second))
		h.stops = append(h.stops, alerts.Start(runCtx, 30*time.Second))
		h.stops = append(h.stops, updates.Start(runCtx, 6*time.Hour))
		h.stops = append(h.stops, startRetention(runCtx, conn, cfg, logger))
	}

	listen, err := config.ParseListen(cfg.Listen, cfg.BindLAN)
	if err != nil {
		cancel()
		_ = h.Close()
		return nil, err
	}
	address := net.JoinHostPort(listen.Host, strconv.Itoa(listen.Port))
	listener, err := net.Listen("tcp", address)
	if err != nil {
		cancel()
		_ = h.Close()
		return nil, err
	}
	h.http = &http.Server{Handler: server, ReadHeaderTimeout: 15 * time.Second}
	go func() {
		if serveErr := h.http.Serve(listener); serveErr != nil && !errors.Is(serveErr, http.ErrServerClosed) {
			logger.Error("http server stopped", "err", serveErr)
		}
	}()

	displayHost := listen.Host
	if displayHost == "0.0.0.0" || displayHost == "::" {
		displayHost = "localhost"
	}
	h.URL = "http://" + net.JoinHostPort(displayHost, strconv.Itoa(listen.Port))
	loopback := listen.Host == "127.0.0.1" || listen.Host == "::1" || listen.Host == "localhost"
	if !loopback {
		logger.Warn("Sett is answering on " + listen.Host + ":" + strconv.Itoa(listen.Port) +
			" without TLS. Keep it on your network or put a reverse proxy in front.")
	}
	return h, nil
}

func startRetention(ctx context.Context, conn *sql.DB, cfg config.Config, logger *slog.Logger) func() {
	if value, ok := core.GetSettingNumber(conn, lastVacuumKey); !ok || value == 0 {
		_ = core.SetSetting(conn, lastVacuumKey, strconv.FormatInt(time.Now().UnixMilli(), 10))
	}
	ticker := time.NewTicker(retentionInterval)
	stop := make(chan struct{})
	go func() {
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-stop:
				return
			case <-ticker.C:
				now := time.Now().UnixMilli()
				result, err := core.RunRetention(ctx, conn, core.RetentionOptions{
					RawMs: cfg.RetentionRaw.Milliseconds(), Now: now,
				})
				if err != nil {
					logger.Warn("retention run failed", "err", err)
					continue
				}
				if result.SamplesDeleted > 0 {
					logger.Info("old metric samples removed", "deleted", result.SamplesDeleted)
				}
				lastVacuum, ok := core.GetSettingNumber(conn, lastVacuumKey)
				var last *int64
				if ok {
					value := int64(lastVacuum)
					last = &value
				}
				if core.VacuumIfDue(conn, last, now) {
					_ = core.SetSetting(conn, lastVacuumKey, strconv.FormatInt(now, 10))
					logger.Info("database vacuumed")
				}
			}
		}
	}()
	return func() { close(stop) }
}

func findWebRoot() string {
	for _, candidate := range []string{"apps/web/dist", "../apps/web/dist", "web/dist"} {
		if info, err := os.Stat(candidate); err == nil && info.IsDir() {
			return candidate
		}
	}
	return ""
}

func findInstaller() string {
	candidates := []string{"apps/installer/install-agent.sh", "../install-agent.sh", "install-agent.sh"}
	// A release install keeps the script beside the binary; the service's
	// working directory and the executable's folder are not always the same.
	if executable, err := os.Executable(); err == nil {
		dir := filepath.Dir(executable)
		candidates = append(candidates, filepath.Join(dir, "install-agent.sh"))
	}
	for _, candidate := range candidates {
		if _, err := os.Stat(candidate); err == nil {
			return candidate
		}
	}
	return ""
}

func (h *Hub) Close() error {
	h.closeMu.Lock()
	if h.closed {
		h.closeMu.Unlock()
		return nil
	}
	h.closed = true
	h.closeMu.Unlock()

	if h.agentHub != nil {
		h.agentHub.CloseAll()
	}
	if h.cancel != nil {
		h.cancel()
	}
	var firstErr error
	if h.http != nil {
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		if err := h.http.Shutdown(shutdownCtx); err != nil {
			firstErr = err
		}
		cancel()
	}
	for _, stop := range h.stops {
		stop()
	}
	h.stops = nil
	if h.DB != nil {
		if err := h.DB.Close(); err != nil && firstErr == nil {
			firstErr = err
		}
	}
	return firstErr
}
