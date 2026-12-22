package core

import (
	"sync"
	"time"

	"github.com/srrma/hearth/internal/wire"
)

const (
	DegradedAfter = 30 * time.Second
	OfflineAfter  = 90 * time.Second
)

// ComputeHostStatus: a host stays online while samples are recent. Without one
// for 30 s it is degraded (numbers are old, not gone); after 90 s it is offline.
func ComputeHostStatus(host *Host, connected bool, now int64) wire.HostStatus {
	if !connected {
		return wire.HostStatusOffline
	}
	if host.LastSeenAt == nil {
		if host.Status == string(wire.HostStatusUnknown) {
			return wire.HostStatusUnknown
		}
		return wire.HostStatusOffline
	}
	age := now - *host.LastSeenAt
	if age > OfflineAfter.Milliseconds() {
		return wire.HostStatusOffline
	}
	if age > DegradedAfter.Milliseconds() {
		return wire.HostStatusDegraded
	}
	if host.Status == string(wire.HostStatusOffline) || host.Status == string(wire.HostStatusDegraded) ||
		host.Status == string(wire.HostStatusUnknown) {
		if age <= DegradedAfter.Milliseconds() {
			return wire.HostStatusOnline
		}
		return wire.HostStatusDegraded
	}
	return wire.HostStatusOnline
}

func SetHostStatusWithEvent(db DB, events *EventBus, hostID string, status wire.HostStatus, lastSeen int64) error {
	if err := SetHostStatus(db, hostID, string(status)); err != nil {
		return err
	}
	events.Publish(wire.HostStatusEvent(0, hostID, status, lastSeen))
	return nil
}

type OfflineMonitor struct {
	stopOnce sync.Once
	stopCh   chan struct{}
}

// StartOfflineMonitor keeps host status honest when an agent goes quiet,
// whether or not its socket is still connected.
func StartOfflineMonitor(db DB, events *EventBus, isConnected func(hostID string) bool, interval time.Duration, now func() int64) *OfflineMonitor {
	if interval == 0 {
		interval = 5 * time.Second
	}
	if now == nil {
		now = defaultNowMs
	}
	monitor := &OfflineMonitor{stopCh: make(chan struct{})}
	tick := func(at int64) {
		hosts, err := ListHosts(db)
		if err != nil {
			return
		}
		for _, host := range hosts {
			next := ComputeHostStatus(host, isConnected(host.ID), at)
			if string(next) != host.Status {
				lastSeen := int64(0)
				if host.LastSeenAt != nil {
					lastSeen = *host.LastSeenAt
				}
				_ = SetHostStatusWithEvent(db, events, host.ID, next, lastSeen)
			}
		}
	}
	go func() {
		ticker := time.NewTicker(interval)
		defer ticker.Stop()
		for {
			select {
			case <-monitor.stopCh:
				return
			case <-ticker.C:
				tick(now())
			}
		}
	}()
	return monitor
}

func (m *OfflineMonitor) Stop() {
	m.stopOnce.Do(func() { close(m.stopCh) })
}
