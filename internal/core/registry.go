package core

import (
	"context"
	"sync"
	"time"
)

// HostServices is everything the server can do on one host. Local and remote
// hosts both provide an AgentClient, so features ask the registry for a host
// instead of asking which kind of host it is.
type HostServices struct {
	HostID    string
	Client    AgentClient
	Apps      *AppService
	Stacks    *StackService
	Games     *GameService
	Sampler   *Sampler
	AppSync   func()
	Connected bool

	stopOnce sync.Once
	stop     func()
}

func (h *HostServices) Stop() {
	h.stopOnce.Do(func() {
		if h.stop != nil {
			h.stop()
		}
	})
}

type HostRegistry struct {
	mu        sync.RWMutex
	services  map[string]*HostServices
	db        DB
	metrics   *MetricsService
	events    *EventBus
	jobs      *JobService
	stacksDir string
}

func NewHostRegistry(db DB, metrics *MetricsService, events *EventBus, jobs *JobService, stacksDir string) *HostRegistry {
	return &HostRegistry{
		services: map[string]*HostServices{}, db: db, metrics: metrics, events: events,
		jobs: jobs, stacksDir: stacksDir,
	}
}

func (r *HostRegistry) RegisterLocal(entry *HostServices) *HostServices {
	entry.Connected = true
	r.mu.Lock()
	r.services[entry.HostID] = entry
	r.mu.Unlock()
	return entry
}

// RegisterRemote builds the per-host services an agent connection backs.
func (r *HostRegistry) RegisterRemote(hostID string, client AgentClient) *HostServices {
	r.mu.Lock()
	previous := r.services[hostID]
	if previous != nil {
		previous.Stop()
		delete(r.services, hostID)
	}
	r.mu.Unlock()

	apps := NewAppService(r.db, client, hostID, r.stacksDir, r.events)
	sampler := StartSampler(client, r.db, r.metrics, hostID, r.events)
	appSync := apps.StartSync(context.Background(), time.Minute, nil)
	entry := &HostServices{
		HostID: hostID, Client: client, Apps: apps, Sampler: sampler,
		AppSync: appSync, Connected: true,
	}
	entry.stop = func() {
		if entry.Sampler != nil {
			entry.Sampler = nil
		}
		if entry.AppSync != nil {
			entry.AppSync()
			entry.AppSync = nil
		}
	}
	r.mu.Lock()
	r.services[hostID] = entry
	r.mu.Unlock()
	// Never block the connection's read loop: the first sample is a request
	// over the same socket that only that loop can answer.
	go func() { _ = sampler.CollectNow(context.Background()) }()
	return entry
}

func (r *HostRegistry) Disconnect(hostID string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	entry := r.services[hostID]
	if entry == nil {
		return
	}
	entry.Connected = false
	if entry.Sampler != nil {
		entry.Sampler = nil
	}
	if entry.AppSync != nil {
		entry.AppSync()
		entry.AppSync = nil
	}
}

func (r *HostRegistry) Remove(hostID string) {
	r.mu.Lock()
	entry := r.services[hostID]
	delete(r.services, hostID)
	r.mu.Unlock()
	if entry != nil {
		entry.Stop()
	}
}

func (r *HostRegistry) Get(hostID string) *HostServices {
	r.mu.RLock()
	defer r.mu.RUnlock()
	return r.services[hostID]
}

func (r *HostRegistry) ForApp(appID string) *HostServices {
	var hostID string
	if err := r.db.QueryRow(`SELECT host_id FROM apps WHERE id = ?`, appID).Scan(&hostID); err != nil {
		return nil
	}
	return r.Get(hostID)
}

func (r *HostRegistry) IsConnected(hostID string) bool {
	entry := r.Get(hostID)
	return entry != nil && entry.Connected
}

func (r *HostRegistry) Close() {
	r.mu.Lock()
	entries := make([]*HostServices, 0, len(r.services))
	for _, entry := range r.services {
		entries = append(entries, entry)
	}
	r.services = map[string]*HostServices{}
	r.mu.Unlock()
	for _, entry := range entries {
		entry.Stop()
	}
}
