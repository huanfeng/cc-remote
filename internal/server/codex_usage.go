package server

import (
	"context"
	"net/http"
	"sync"
	"time"

	"cc-remote/internal/claude"
	"cc-remote/internal/codex"
)

type codexUsageReply struct {
	codex.SubscriptionUsage
	FetchedAt *time.Time `json:"fetchedAt,omitempty"`
	Stale     bool       `json:"stale,omitempty"`
	Error     string     `json:"error,omitempty"`
}
type codexUsageCache struct {
	mu      sync.Mutex
	entries map[string]*codexUsageEntry
	fetch   func(context.Context, claude.Options) (codex.SubscriptionUsage, error)
}
type codexUsageEntry struct {
	reply   codexUsageReply
	retryAt time.Time
}

func (s *Server) codexUsage(w http.ResponseWriter, r *http.Request) {
	o := claude.Options{Executable: s.cfg.CodexExecutable, ConfigDir: s.cfg.CodexConfigDir, Cwd: s.cfg.Cwd}
	if id := r.URL.Query().Get("sessionId"); id != "" {
		x, err := s.store.Get(id)
		if err != nil || x.Provider != "codex" {
			fail(w, 404, "Codex session not found")
			return
		}
		o.Cwd = x.Cwd
		if isCodexAccountID(x.ProfileID) {
			release, err := s.holdCodexAccount(x.ProfileID)
			if err != nil {
				respond(w, 200, codexUsageReply{SubscriptionUsage: codex.SubscriptionUsage{Reason: "no-login"}})
				return
			}
			defer release()
			s.configureCodexAccount(&o, x.ProfileID)
		} else if x.ProfileID != "" {
			// Supplier profiles carry API credentials and their own accounting.
			respond(w, 200, codexUsageReply{SubscriptionUsage: codex.SubscriptionUsage{Reason: "third-party", Provider: x.ProfileName}})
			return
		}
	}
	respond(w, 200, s.readCodexUsage(r.Context(), o))
}

func (s *Server) readCodexUsage(ctx context.Context, o claude.Options) codexUsageReply {
	c := &s.codexUsageCache
	c.mu.Lock()
	defer c.mu.Unlock()
	// The quota is the account's, whose login is in ConfigDir. Sessions in several
	// folders share one reading, and accounts do not push each other's out.
	key := o.ConfigDir + "\x00" + o.Executable
	e := c.entries[key]
	if e == nil {
		if c.entries == nil {
			c.entries = map[string]*codexUsageEntry{}
		}
		e = &codexUsageEntry{}
		c.entries[key] = e
	}
	now := time.Now().UTC()
	if !now.Before(e.retryAt) {
		fetch := c.fetch
		if fetch == nil {
			fetch = codex.ReadSubscriptionUsage
		}
		ctx, cancel := context.WithTimeout(ctx, usageTimeout)
		usage, err := fetch(ctx, o)
		cancel()
		e.retryAt = now.Add(s.usageGap())
		if err != nil {
			e.reply.Stale, e.reply.Error = true, "request-failed"
		} else {
			e.reply = codexUsageReply{SubscriptionUsage: usage, FetchedAt: &now}
		}
	}
	return e.reply
}
