package core

import (
	"context"
	"sync"
	"testing"
	"time"

	"github.com/srrma/sett/internal/agent/docker"
	"github.com/srrma/sett/internal/wire"
)

// fakeRemoteClient answers only what the sampler and the app sync touch;
// embedding the interface keeps the rest of the contract out of the test.
type fakeRemoteClient struct {
	AgentClient
	mu    sync.Mutex
	stats int
}

func (f *fakeRemoteClient) StatsOnce(ctx context.Context) (wire.MetricSample, error) {
	f.mu.Lock()
	f.stats++
	f.mu.Unlock()
	return wire.MetricSample{TS: time.Now().UnixMilli(), CPU: wire.CPUInfo{Cores: 1}}, nil
}

func (f *fakeRemoteClient) ListApps(ctx context.Context) ([]docker.ContainerSummary, error) {
	return nil, nil
}

func (f *fakeRemoteClient) count() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.stats
}

// A remote host must keep sampling while its agent is connected: one sample at
// connect time is not enough, its status decays to degraded and then offline.
func TestRemoteSamplerKeepsSampling(t *testing.T) {
	db := testDB(t)
	events := NewEventBus(nil)
	registry := NewHostRegistry(db, NewMetricsService(db), events, NewJobService(events), t.TempDir())
	registry.samplerInterval = 20 * time.Millisecond
	if _, err := db.Exec(
		`INSERT INTO hosts (id, name, kind, status, labels, maintenance, created_at)
		 VALUES ('remote-1', 'remote', 'agent', 'online', '{}', 0, 1)`,
	); err != nil {
		t.Fatal(err)
	}
	fake := &fakeRemoteClient{}
	entry := registry.RegisterRemote("remote-1", fake)
	defer entry.Stop()

	time.Sleep(150 * time.Millisecond)
	if got := fake.count(); got < 3 {
		t.Fatalf("StatsOnce ran %d times; the remote sampler is not running", got)
	}

	entry.Stop()
	time.Sleep(60 * time.Millisecond)
	after := fake.count()
	time.Sleep(100 * time.Millisecond)
	if fake.count() != after {
		t.Fatal("sampling continued after the host was stopped")
	}
}
