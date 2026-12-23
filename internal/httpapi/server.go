package httpapi

import (
	"database/sql"
	"log/slog"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/srrma/sett/internal/config"
	"github.com/srrma/sett/internal/core"
	"github.com/srrma/sett/internal/security"
	"github.com/srrma/sett/internal/wire"
)

// App is everything a route needs. Built once at boot, never mutated after.
type App struct {
	Config        config.Config
	DB            *sql.DB
	SecretKey     []byte
	Metrics       *core.MetricsService
	Apps          *core.AppService
	Stacks        *core.StackService
	Games         *core.GameService
	Monitors      *core.MonitorService
	Alerts        *core.AlertService
	Notifications *core.NotificationService
	Updates       *core.UpdateService
	Jobs          *core.JobService
	Events        *core.EventBus
	Agent         core.AgentClient
	Registry      *core.HostRegistry
	HubKey        security.HubKey
	Limiter       security.RateLimiter
	Version       string
	WebRoot       string
	InstallerPath string
	Logger        *slog.Logger
	AgentHub      *AgentHub
}

type Server struct {
	app        *App
	mux        *http.ServeMux
	agentHub   *AgentHub
	fileWrites *security.WindowLimiter
}

func New(app *App) *Server {
	server := &Server{
		app: app, mux: http.NewServeMux(), agentHub: app.AgentHub,
		// The docs' ceiling on file changes, per game and minute.
		fileWrites: security.NewWindowLimiter(20, time.Minute, nil),
	}
	server.routes()
	return server
}

// ServeHTTP adds the request id and the security headers every answer
// carries, then routes.
func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	requestID := newRequestID()
	r = withRequestID(r, requestID)
	w.Header().Set("X-Request-Id", requestID)
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("X-Frame-Options", "DENY")
	w.Header().Set("Referrer-Policy", "no-referrer")
	w.Header().Set("Content-Security-Policy",
		"default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; "+
			"img-src 'self' data:; font-src 'self' data:; connect-src 'self' ws: wss:; "+
			"object-src 'none'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'")
	s.mux.ServeHTTP(w, r)
}

func (s *Server) routes() {
	// Health and version
	s.mux.HandleFunc("GET /api/v1/health", s.handle(s.health))
	s.mux.HandleFunc("GET /api/v1/version", s.handle(s.version))

	// Setup and auth
	s.mux.HandleFunc("GET /api/v1/setup/status", s.handle(s.setupStatus))
	s.mux.HandleFunc("GET /api/v1/setup/checks", s.handle(s.setupChecks))
	s.mux.HandleFunc("POST /api/v1/setup/admin", s.handle(s.setupAdmin))
	s.mux.HandleFunc("POST /api/v1/auth/login", s.handle(s.login))
	s.mux.HandleFunc("PATCH /api/v1/auth/password", s.handle(s.changePassword))
	s.mux.HandleFunc("POST /api/v1/auth/logout", s.handle(s.logout))
	s.mux.HandleFunc("GET /api/v1/auth/me", s.handle(s.me))

	// The one-line installer is fetched by curl before any account exists.
	s.mux.HandleFunc("GET /install-agent.sh", s.handle(s.installAgentScript))

	// Hosts and everything that hangs off one
	s.mux.HandleFunc("GET /api/v1/hosts", s.handle(s.listHosts))
	s.mux.HandleFunc("GET /api/v1/hosts/{id}", s.handle(s.getHost))
	s.mux.HandleFunc("POST /api/v1/hosts/pairing", s.handle(s.createPairing))
	s.mux.HandleFunc("PATCH /api/v1/hosts/{id}", s.handle(s.updateHost))
	s.mux.HandleFunc("DELETE /api/v1/hosts/{id}", s.handle(s.removeHost))
	s.mux.HandleFunc("GET /api/v1/hosts/{id}/metrics/now", s.handle(s.hostMetricsNow))
	s.mux.HandleFunc("GET /api/v1/hosts/{id}/metrics", s.handle(s.hostMetricsSeries))
	s.mux.HandleFunc("GET /api/v1/hosts/{id}/apps", s.handle(s.listHostApps))
	s.mux.HandleFunc("GET /api/v1/hosts/{id}/stacks", s.handle(s.listHostStacks))
	s.mux.HandleFunc("POST /api/v1/hosts/{id}/stacks", s.handle(s.createStack))
	s.mux.HandleFunc("GET /api/v1/hosts/{id}/games", s.handle(s.listHostGames))
	s.mux.HandleFunc("POST /api/v1/hosts/{id}/games", s.handle(s.createGame))

	// Apps
	s.mux.HandleFunc("GET /api/v1/apps/{appId}", s.handle(s.getApp))
	s.mux.HandleFunc("POST /api/v1/apps/{appId}/{action}", s.handle(s.appAction))
	s.mux.HandleFunc("DELETE /api/v1/apps/{appId}", s.handle(s.deleteApp))
	s.mux.HandleFunc("GET /api/v1/apps/{appId}/logs", s.handle(s.appLogs))
	s.mux.HandleFunc("GET /api/v1/apps/{appId}/stats", s.handle(s.appStats))
	s.mux.HandleFunc("POST /api/v1/apps/{appId}/update", s.handle(s.updateApp))

	// Stacks
	s.mux.HandleFunc("GET /api/v1/stacks/{id}", s.handle(s.getStack))
	s.mux.HandleFunc("PUT /api/v1/stacks/{id}", s.handle(s.updateStack))
	s.mux.HandleFunc("POST /api/v1/stacks/{id}/adopt", s.handle(s.adoptStack))
	s.mux.HandleFunc("POST /api/v1/stacks/{id}/{action}", s.handle(s.stackAction))
	s.mux.HandleFunc("GET /api/v1/stacks/{id}/logs", s.handle(s.stackLogs))
	s.mux.HandleFunc("DELETE /api/v1/stacks/{id}", s.handle(s.deleteStack))
	s.mux.HandleFunc("GET /api/v1/stacks/{id}/updates", s.handle(s.stackUpdates))
	s.mux.HandleFunc("POST /api/v1/stacks/{id}/check-updates", s.handle(s.checkStackUpdates))
	s.mux.HandleFunc("GET /api/v1/stacks/{id}/rollbacks", s.handle(s.stackRollbacks))
	s.mux.HandleFunc("POST /api/v1/stacks/{id}/rollback", s.handle(s.rollbackStack))

	// Games
	s.mux.HandleFunc("GET /api/v1/games/templates", s.handle(s.gameTemplates))
	s.mux.HandleFunc("GET /api/v1/games/{id}", s.handle(s.getGame))
	s.mux.HandleFunc("POST /api/v1/games/{id}/{action}", s.handle(s.gameAction))
	s.mux.HandleFunc("POST /api/v1/games/{id}/limits", s.handle(s.gameLimits))
	s.mux.HandleFunc("POST /api/v1/games/{id}/command", s.handle(s.gameCommand))
	s.mux.HandleFunc("GET /api/v1/games/{id}/backups", s.handle(s.gameBackups))
	s.mux.HandleFunc("POST /api/v1/games/{id}/backups", s.handle(s.createGameBackup))
	s.mux.HandleFunc("POST /api/v1/games/{id}/backups/{backupId}/restore", s.handle(s.restoreGameBackup))
	s.mux.HandleFunc("DELETE /api/v1/games/{id}/backups/{backupId}", s.handle(s.deleteGameBackup))
	s.mux.HandleFunc("PATCH /api/v1/games/{id}/backup-settings", s.handle(s.gameBackupSettings))
	s.mux.HandleFunc("GET /api/v1/games/{id}/players", s.handle(s.gamePlayers))
	s.mux.HandleFunc("DELETE /api/v1/games/{id}", s.handle(s.deleteGame))
	s.mux.HandleFunc("GET /api/v1/games/{id}/files", s.handle(s.gameFilesList))
	s.mux.HandleFunc("GET /api/v1/games/{id}/files/content", s.handle(s.gameFileRead))
	s.mux.HandleFunc("GET /api/v1/games/{id}/files/download", s.handle(s.gameFileDownload))
	s.mux.HandleFunc("POST /api/v1/games/{id}/files/upload", s.handle(s.gameFileUpload))
	s.mux.HandleFunc("PUT /api/v1/games/{id}/files/content", s.handle(s.gameFileWrite))
	s.mux.HandleFunc("POST /api/v1/games/{id}/files", s.handle(s.gameFileOp))
	s.mux.HandleFunc("GET /api/v1/games/{id}/config", s.handle(s.gameConfigRead))
	s.mux.HandleFunc("PUT /api/v1/games/{id}/config", s.handle(s.gameConfigWrite))

	// Operations
	s.mux.HandleFunc("GET /api/v1/monitors", s.handle(s.listMonitors))
	s.mux.HandleFunc("POST /api/v1/monitors", s.handle(s.createMonitor))
	s.mux.HandleFunc("PUT /api/v1/monitors/{id}", s.handle(s.updateMonitor))
	s.mux.HandleFunc("DELETE /api/v1/monitors/{id}", s.handle(s.removeMonitor))
	s.mux.HandleFunc("GET /api/v1/monitors/{id}/events", s.handle(s.monitorEvents))
	s.mux.HandleFunc("POST /api/v1/monitors/{id}/check", s.handle(s.checkMonitor))
	s.mux.HandleFunc("GET /api/v1/alert-rules", s.handle(s.listAlertRules))
	s.mux.HandleFunc("POST /api/v1/alert-rules", s.handle(s.createAlertRule))
	s.mux.HandleFunc("PUT /api/v1/alert-rules/{id}", s.handle(s.updateAlertRule))
	s.mux.HandleFunc("DELETE /api/v1/alert-rules/{id}", s.handle(s.removeAlertRule))
	s.mux.HandleFunc("GET /api/v1/alerts/active", s.handle(s.activeAlerts))
	s.mux.HandleFunc("GET /api/v1/notifications", s.handle(s.listNotifications))
	s.mux.HandleFunc("POST /api/v1/notifications", s.handle(s.createNotification))
	s.mux.HandleFunc("PUT /api/v1/notifications/{id}", s.handle(s.updateNotification))
	s.mux.HandleFunc("DELETE /api/v1/notifications/{id}", s.handle(s.removeNotification))
	s.mux.HandleFunc("POST /api/v1/notifications/{id}/test", s.handle(s.testNotification))
	s.mux.HandleFunc("GET /api/v1/updates", s.handle(s.listUpdates))
	s.mux.HandleFunc("GET /api/v1/events", s.handle(s.listEvents))

	// Jobs
	s.mux.HandleFunc("GET /api/v1/jobs/{id}", s.handle(s.getJob))

	// WebSockets
	s.mux.HandleFunc("GET /api/v1/ws/events", s.handle(s.eventsSocket))
	s.mux.HandleFunc("GET /api/v1/ws/stream", s.handle(s.streamSocket))
	if s.agentHub != nil {
		s.mux.HandleFunc("GET /api/v1/agent", s.agentHub.Handle)
	}

	// Static dashboard and the fallback
	s.mux.HandleFunc("/", s.serveWeb)
}

// serveWeb serves the built dashboard: a real file if it exists, the app for a
// page route, and an honest 404 for a missing asset.
func (s *Server) serveWeb(w http.ResponseWriter, r *http.Request) {
	if strings.HasPrefix(r.URL.Path, "/api/") {
		writeJSON(w, http.StatusNotFound, wire.NewAPIError("NOT_FOUND", "Sett has nothing at that address."))
		return
	}
	webRoot := s.app.WebRoot
	if webRoot == "" {
		// The dashboard has not been built (or this is a fresh source checkout).
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		w.WriteHeader(http.StatusServiceUnavailable)
		_, _ = w.Write([]byte("The Sett web app has not been built yet.\nRun \"pnpm build\" in the project folder, then start Sett again.\n"))
		return
	}
	cleaned := filepath.Clean(strings.TrimPrefix(r.URL.Path, "/"))
	if cleaned == "." {
		cleaned = "index.html"
	}
	full := filepath.Join(webRoot, cleaned)
	if inside, err := filepath.Rel(webRoot, full); err != nil || strings.HasPrefix(inside, "..") {
		http.NotFound(w, r)
		return
	}
	if info, err := os.Stat(full); err == nil && info.Mode().IsRegular() {
		if strings.HasPrefix(r.URL.Path, "/assets/") {
			// The names carry a content hash: this exact file never changes.
			w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
		}
		http.ServeFile(w, r, full)
		return
	}
	// A page route gets the app; a missing script or image is a real 404, so a
	// stale tab shows a broken asset instead of caching HTML as JS.
	wantsHTML := strings.Contains(r.Header.Get("Accept"), "text/html")
	if strings.HasPrefix(r.URL.Path, "/assets/") || !wantsHTML {
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		w.WriteHeader(http.StatusNotFound)
		_, _ = w.Write([]byte("Not found"))
		return
	}
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	// Never let a stale index.html point a tab at chunks that are gone.
	w.Header().Set("Cache-Control", "no-cache")
	http.ServeFile(w, r, filepath.Join(webRoot, "index.html"))
}
