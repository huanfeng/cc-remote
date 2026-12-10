package server

import (
	"context"
	"errors"
	"os"
	"sync"
	"time"

	"cc-remote/internal/agy"
	"cc-remote/internal/claude"
	"cc-remote/internal/engine"
)

// agy has no history files this host can read: its conversations come from
// `agy acp` (session/list and session/load), one short-lived process each.
// Results are kept briefly so paging through a transcript starts it once.
const (
	agyListTTL    = 15 * time.Second
	agyHistoryTTL = 30 * time.Second
	agyHistoryMax = 8
)

type agyHistoryEntry struct {
	at       time.Time
	updated  string
	session  claude.NativeSession
	events   []claude.Event
	loadedBy chan struct{} // closed once the load finishes
	err      error
}

type agyNativeCache struct {
	mu      sync.Mutex
	listAt  time.Time
	list    []agy.Session
	listing chan struct{}
	history map[string]*agyHistoryEntry
}

func (s *Server) agyExecutable() string {
	if s.cfg.AgyExecutable == "" {
		return "agy"
	}
	return s.cfg.AgyExecutable
}

func agyNativeSession(x agy.Session) claude.NativeSession {
	return claude.NativeSession{
		Provider: engine.Agy, ID: x.ID, Title: titleOr(x.Title), Cwd: x.Cwd,
		UpdatedAt: x.UpdatedAt, LastConversationAt: x.Stamp(),
	}
}

func titleOr(title string) string {
	if title == "" {
		return "Antigravity"
	}
	return title
}

// agySessions lists agy's conversations. Concurrent callers share one run.
func (s *Server) agySessions(ctx context.Context) ([]agy.Session, error) {
	c := &s.agyNative
	for {
		c.mu.Lock()
		if c.list != nil && time.Since(c.listAt) < agyListTTL {
			list := c.list
			c.mu.Unlock()
			return list, nil
		}
		if wait := c.listing; wait != nil {
			c.mu.Unlock()
			select {
			case <-wait:
				continue
			case <-ctx.Done():
				return nil, ctx.Err()
			}
		}
		done := make(chan struct{})
		c.listing = done
		c.mu.Unlock()
		list, err := agy.List(ctx, s.agyExecutable())
		c.mu.Lock()
		c.listing = nil
		if err == nil {
			c.list, c.listAt = list, time.Now()
		}
		c.mu.Unlock()
		close(done)
		return list, err
	}
}

func (s *Server) listAgyNative(ctx context.Context) ([]claude.NativeSession, error) {
	list, err := s.agySessions(ctx)
	if err != nil {
		return nil, err
	}
	out := make([]claude.NativeSession, 0, len(list))
	for _, x := range list {
		out = append(out, agyNativeSession(x))
	}
	return out, nil
}

// agyNativeHistory replays one conversation as events.
func (s *Server) agyNativeHistory(ctx context.Context, id string) (claude.NativeSession, []claude.Event, error) {
	list, err := s.agySessions(ctx)
	if err != nil {
		return claude.NativeSession{}, nil, err
	}
	var found *agy.Session
	for i := range list {
		if list[i].ID == id {
			found = &list[i]
			break
		}
	}
	if found == nil {
		return claude.NativeSession{}, nil, os.ErrNotExist
	}
	c := &s.agyNative
	c.mu.Lock()
	if e := c.history[id]; e != nil && e.updated == found.UpdatedAt && (e.loadedBy == nil || time.Since(e.at) < agyHistoryTTL) {
		wait := e.loadedBy
		c.mu.Unlock()
		if wait != nil {
			select {
			case <-wait:
			case <-ctx.Done():
				return claude.NativeSession{}, nil, ctx.Err()
			}
		}
		if e.err == nil {
			return e.session, e.events, nil
		}
		return claude.NativeSession{}, nil, e.err
	}
	e := &agyHistoryEntry{at: time.Now(), updated: found.UpdatedAt, session: agyNativeSession(*found), loadedBy: make(chan struct{})}
	if c.history == nil {
		c.history = map[string]*agyHistoryEntry{}
	}
	for len(c.history) >= agyHistoryMax {
		oldest := ""
		for k, v := range c.history {
			if oldest == "" || v.at.Before(c.history[oldest].at) {
				oldest = k
			}
		}
		delete(c.history, oldest)
	}
	c.history[id] = e
	c.mu.Unlock()

	// The load must not die with the first requester: others wait on it.
	events, err := agy.History(context.WithoutCancel(ctx), s.agyExecutable(), id, found.Cwd)
	c.mu.Lock()
	e.at, e.events, e.err = time.Now(), events, err
	if err != nil {
		delete(c.history, id)
	}
	wait := e.loadedBy
	e.loadedBy = nil
	c.mu.Unlock()
	close(wait)
	if err != nil {
		return claude.NativeSession{}, nil, err
	}
	if len(events) == 0 {
		return claude.NativeSession{}, nil, errors.New("agy returned no history for this session")
	}
	return e.session, e.events, nil
}
