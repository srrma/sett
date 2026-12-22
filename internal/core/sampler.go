package core

import (
	"context"
	"sync"
	"time"

	"github.com/srrma/hearth/internal/wire"
)

// Sampler is one timer per host, writing every 10 s. If a collection takes
// longer than the interval the next tick is simply missed: samples are never
// queued.
type Sampler struct {
	client  AgentClient
	db      DB
	metrics *MetricsService
	hostID  string
	events  *EventBus

	mu   sync.Mutex
	busy bool
}

func StartSampler(client AgentClient, db DB, metrics *MetricsService, hostID string, events *EventBus) *Sampler {
	return &Sampler{client: client, db: db, metrics: metrics, hostID: hostID, events: events}
}

func (s *Sampler) CollectNow(ctx context.Context) *wire.MetricSample {
	s.mu.Lock()
	if s.busy {
		s.mu.Unlock()
		return nil
	}
	s.busy = true
	s.mu.Unlock()
	defer func() {
		s.mu.Lock()
		s.busy = false
		s.mu.Unlock()
	}()

	sample, err := s.client.StatsOnce(ctx)
	if err != nil {
		// A failed collection is not fatal; the offline monitor turns a host
		// degraded after 30 s without a sample and offline after 90 s.
		return nil
	}
	if err := s.metrics.Record(s.hostID, sample); err != nil {
		return nil
	}
	host, _ := GetHost(s.db, s.hostID)
	before := ""
	if host != nil {
		before = host.Status
	}
	seen := sample.TS
	_ = MarkSeen(s.db, s.hostID, string(wire.HostStatusOnline), seen)
	if before != string(wire.HostStatusOnline) && s.events != nil {
		s.events.Publish(wire.HostStatusEvent(0, s.hostID, wire.HostStatusOnline, seen))
	}
	if s.events != nil {
		s.events.Publish(wire.HostMetricsEvent(0, s.hostID, sample))
	}
	return &sample
}

// Run samples on an interval until the context is done.
func (s *Sampler) Run(ctx context.Context, interval time.Duration) {
	if interval == 0 {
		interval = 10 * time.Second
	}
	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			_ = s.CollectNow(ctx)
		}
	}
}
