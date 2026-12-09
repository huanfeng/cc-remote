package server

import (
	"context"
	"net/http"
	"sync"
	"time"

	"cc-remote/internal/agy"
)

// agyUsageTimeout is generous: `agy usage` asks the service and takes seconds.
const agyUsageTimeout = 25 * time.Second

type agyUsageReply struct {
	agy.Usage
	FetchedAt *time.Time `json:"fetchedAt,omitempty"`
	Stale     bool       `json:"stale,omitempty"`
	Error     string     `json:"error,omitempty"`
}

// agyUsageCache serves one account's quota: every page asks, but agy is run at
// most once per usageFresh, and a failed read keeps the last good numbers,
// marked stale.
type agyUsageCache struct {
	mu      sync.Mutex
	reply   agyUsageReply
	retryAt time.Time
	fetch   func(ctx context.Context, executable string) (agy.Usage, error)
}

func (s *Server) agyUsage(w http.ResponseWriter, r *http.Request) {
	respond(w, 200, s.readAgyUsage(r.Context()))
}

func (s *Server) readAgyUsage(ctx context.Context) agyUsageReply {
	c := &s.agyUsageCache
	c.mu.Lock()
	defer c.mu.Unlock()
	now := time.Now().UTC()
	if now.Before(c.retryAt) {
		return c.reply
	}
	fetch := c.fetch
	if fetch == nil {
		fetch = agy.ReadUsage
	}
	ctx, cancel := context.WithTimeout(ctx, agyUsageTimeout)
	usage, err := fetch(ctx, s.cfg.AgyExecutable)
	cancel()
	c.retryAt = now.Add(usageFresh)
	if err != nil {
		c.reply.Stale, c.reply.Error = true, "request-failed"
		return c.reply
	}
	c.reply = agyUsageReply{Usage: usage, FetchedAt: &now}
	return c.reply
}
