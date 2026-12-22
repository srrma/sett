package security

import (
	"math"
	"sync"
	"time"
)

type LimitDecision struct {
	Allowed           bool
	RetryAfterSeconds int
}

type RateLimiter interface {
	Check(key string) LimitDecision
	RecordFailure(key string)
	Reset(key string)
}

type limitEntry struct {
	failures     int
	windowStart  int64
	blockedUntil int64
	blocks       int
}

type LimiterOptions struct {
	Limit     int
	Window    time.Duration
	BaseBlock time.Duration
	MaxBlock  time.Duration
	Now       func() int64 // unix milliseconds
}

// NewLoginLimiter limits sign-in attempts per address: a burst limit inside a
// window, then a block that doubles on each repeat. In memory on purpose - a
// restart clearing a homelab owner's lockout is a feature, not a hole.
func NewLoginLimiter(options LimiterOptions) RateLimiter {
	if options.Limit == 0 {
		options.Limit = 5
	}
	if options.Window == 0 {
		options.Window = time.Minute
	}
	if options.BaseBlock == 0 {
		options.BaseBlock = time.Minute
	}
	if options.MaxBlock == 0 {
		options.MaxBlock = 15 * time.Minute
	}
	if options.Now == nil {
		options.Now = func() int64 { return time.Now().UnixMilli() }
	}
	windowMs := options.Window.Milliseconds()
	baseBlockMs := options.BaseBlock.Milliseconds()
	maxBlockMs := options.MaxBlock.Milliseconds()

	var mu sync.Mutex
	entries := map[string]*limitEntry{}

	return &loginLimiter{
		check: func(key string) LimitDecision {
			mu.Lock()
			defer mu.Unlock()
			entry := entries[key]
			if entry == nil {
				return LimitDecision{Allowed: true}
			}
			current := options.Now()
			if entry.blockedUntil > current {
				return LimitDecision{
					Allowed:           false,
					RetryAfterSeconds: int(math.Ceil(float64(entry.blockedUntil-current) / 1000)),
				}
			}
			return LimitDecision{Allowed: true}
		},
		recordFailure: func(key string) {
			mu.Lock()
			defer mu.Unlock()
			current := options.Now()
			entry := entries[key]
			if entry == nil {
				entry = &limitEntry{windowStart: current}
				entries[key] = entry
			}
			if current-entry.windowStart >= windowMs {
				entry.failures = 0
				entry.windowStart = current
			}
			entry.failures++
			if entry.failures >= options.Limit {
				entry.blocks++
				entry.blockedUntil = current + min(baseBlockMs*int64(1)<<uint(entry.blocks-1), maxBlockMs)
				entry.failures = 0
				entry.windowStart = current
			}
		},
		reset: func(key string) {
			mu.Lock()
			defer mu.Unlock()
			delete(entries, key)
		},
	}
}

type loginLimiter struct {
	check         func(string) LimitDecision
	recordFailure func(string)
	reset         func(string)
}

func (l *loginLimiter) Check(key string) LimitDecision { return l.check(key) }
func (l *loginLimiter) RecordFailure(key string)       { l.recordFailure(key) }
func (l *loginLimiter) Reset(key string)               { l.reset(key) }

type WindowLimiter struct {
	mu     sync.Mutex
	limit  int
	window int64
	now    func() int64
	hits   map[string]*windowEntry
}

type windowEntry struct {
	count       int
	windowStart int64
}

// NewWindowLimiter is a plain count per window, for limits the docs state as
// "N per minute per game": every key gets limit hits in each window, and a key
// nobody touches for a window is forgotten so the table cannot grow without
// end.
func NewWindowLimiter(limit int, window time.Duration, now func() int64) *WindowLimiter {
	if now == nil {
		now = func() int64 { return time.Now().UnixMilli() }
	}
	if window == 0 {
		window = time.Minute
	}
	return &WindowLimiter{limit: limit, window: window.Milliseconds(), now: now, hits: map[string]*windowEntry{}}
}

// Hit counts one attempt against the key and says whether it may go ahead.
func (l *WindowLimiter) Hit(key string) LimitDecision {
	l.mu.Lock()
	defer l.mu.Unlock()
	current := l.now()
	entry := l.hits[key]
	if entry == nil || current-entry.windowStart >= l.window {
		if len(l.hits) >= 10_000 {
			for k, e := range l.hits {
				if current-e.windowStart >= l.window {
					delete(l.hits, k)
				}
			}
		}
		entry = &windowEntry{windowStart: current}
		l.hits[key] = entry
	}
	entry.count++
	if entry.count <= l.limit {
		return LimitDecision{Allowed: true}
	}
	return LimitDecision{
		Allowed:           false,
		RetryAfterSeconds: max(1, int(math.Ceil(float64(entry.windowStart+l.window-current)/1000))),
	}
}
