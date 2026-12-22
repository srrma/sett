// Package core is the Hearth server: the services behind the web page, the
// agent registry and the HTTP API.
package core

import (
	"sync"

	"github.com/srrma/hearth/internal/wire"
)

type eventSubscriber struct {
	id     int
	topics []string // nil means the default stream
	send   chan wire.WSEvent
}

// EventBus keeps one sequence counter for every browser socket, so a gap on
// one page is a reliable sign to refetch. Delivery is non-blocking: a slow
// page drops events and notices the gap from the sequence number.
type EventBus struct {
	mu     sync.Mutex
	seq    int64
	nextID int
	subs   map[int]*eventSubscriber
	now    func() int64
}

func NewEventBus(now func() int64) *EventBus {
	if now == nil {
		now = defaultNow
	}
	return &EventBus{seq: 1, subs: map[int]*eventSubscriber{}, now: now}
}

// Publish adds a monotonic sequence number and delivers to matching
// subscribers.
func (b *EventBus) Publish(payload wire.WSEvent) wire.WSEvent {
	b.mu.Lock()
	b.seq++
	payload.Seq = b.seq
	subs := make([]*eventSubscriber, 0, len(b.subs))
	for _, sub := range b.subs {
		subs = append(subs, sub)
	}
	b.mu.Unlock()

	for _, sub := range subs {
		if !wantsTopic(sub.topics, payload.Type) {
			continue
		}
		select {
		case sub.send <- payload:
		default:
			// The socket is behind; the sequence gap tells the page to refetch.
		}
	}
	return payload
}

func topicOf(eventType string) string {
	if eventType == "host.metrics" {
		return "hostmetrics"
	}
	return eventType
}

func wantsTopic(topics []string, eventType string) bool {
	if topics == nil {
		return eventType != "host.metrics"
	}
	topic := topicOf(eventType)
	for _, wanted := range topics {
		if wanted == topic || wanted == eventType {
			return true
		}
	}
	return false
}

// Hello reports the current sequence without consuming a number, so another
// page connecting does not look like a missed event.
func (b *EventBus) Hello() wire.WSEvent {
	b.mu.Lock()
	seq := b.seq
	b.mu.Unlock()
	return wire.HelloEvent(seq, b.now())
}

func (b *EventBus) Subscribe(topics []string) (<-chan wire.WSEvent, func()) {
	b.mu.Lock()
	b.nextID++
	id := b.nextID
	sub := &eventSubscriber{id: id, topics: topics, send: make(chan wire.WSEvent, 64)}
	b.subs[id] = sub
	b.mu.Unlock()
	return sub.send, func() {
		b.mu.Lock()
		delete(b.subs, id)
		b.mu.Unlock()
	}
}

func (b *EventBus) SubscriberCount() int {
	b.mu.Lock()
	defer b.mu.Unlock()
	return len(b.subs)
}

func defaultNow() int64 { return timeNow().UnixMilli() }
