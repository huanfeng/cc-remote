package server

import (
	"database/sql"
	"errors"
	"log"
	"os"
	"sort"
	"strings"
	"time"

	"cc-remote/internal/claude"
	"cc-remote/internal/codex"
)

// A new Codex terminal is started without a thread ID: the TUI picks it when
// the first message is sent. Until the host knows which thread it is, the
// terminal cannot be restored after a restart, and its history cannot be
// matched. The host finds the thread the way a person would: the first
// conversation created in the terminal's directory after it started.
var (
	codexBindEvery  = 3 * time.Second
	codexBindWindow = 6 * time.Hour
)

const codexBindSlack = 2 * time.Second // the TUI stamps the thread with its own clock

func sameDirectory(a, b string) bool {
	if strings.EqualFold(a, b) {
		return true
	}
	x, errA := os.Stat(a)
	y, errB := os.Stat(b)
	return errA == nil && errB == nil && os.SameFile(x, y)
}

// bindCodexThread waits for the launch thread of a fresh Codex terminal and
// records it, so the host can start the terminal again by resuming it.
func (s *Server) bindCodexThread(ts *terminalSession, every time.Duration) {
	tick := time.NewTicker(every)
	defer tick.Stop()
	for {
		select {
		case <-ts.runner.Done():
			return
		case <-tick.C:
		}
		if time.Since(ts.started) > codexBindWindow {
			return
		}
		if bound, err := s.tryBindCodexThread(ts); bound {
			return
		} else if err != nil {
			log.Printf("Codex terminal %s: looking for its thread: %v", ts.id, err)
		}
	}
}

func (s *Server) tryBindCodexThread(ts *terminalSession) (bool, error) {
	candidates, err := s.codexThreadsSince(ts.cwd, ts.codexAccountID, ts.started.Add(-codexBindSlack))
	if err != nil {
		return false, err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.terminals[ts.id] != ts || ts.closing {
		return true, nil
	}
	current, err := s.store.Get(ts.id)
	if err != nil {
		return errors.Is(err, sql.ErrNoRows), err
	}
	if current.Resume {
		return true, nil
	}
	n, err := s.bindableThreadLocked(ts.id, ts.cwd, candidates)
	if err != nil || n == nil {
		return false, err
	}
	if err := s.store.SetClaudeID(ts.id, n.ID); err != nil {
		return false, err
	}
	if err := s.store.SetResume(ts.id); err != nil {
		return false, err
	}
	log.Printf("Codex terminal %s is thread %s", ts.id, n.ID)
	return true, nil
}

// codexThreadsSince lists the Codex conversations of a directory created at or
// after since, oldest first.
func (s *Server) codexThreadsSince(cwd, accountID string, since time.Time) ([]claude.NativeSession, error) {
	// Only recent folders: this runs every few seconds while a terminal waits.
	threads, err := s.listCodexHomes(func(dir string) ([]claude.NativeSession, error) {
		return codex.ListNativeSince(dir, since)
	})
	if err != nil {
		return nil, err
	}
	var out []claude.NativeSession
	for _, n := range threads {
		created, err := time.Parse(time.RFC3339Nano, n.CreatedAt)
		if err != nil || created.Before(since) {
			continue
		}
		if n.ProfileID != accountID || !channelUUID.MatchString(n.ID) || !sameDirectory(n.Cwd, cwd) {
			continue
		}
		out = append(out, n)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].CreatedAt < out[j].CreatedAt })
	return out, nil
}

// bindableThreadLocked picks the first candidate that no session owns, unless
// another terminal of the directory without a thread could own it as well.
// The caller holds s.mu.
func (s *Server) bindableThreadLocked(self, cwd string, candidates []claude.NativeSession) (*claude.NativeSession, error) {
	for i := range candidates {
		n := &candidates[i]
		if _, err := s.store.FindNative("codex", n.ID); err == nil {
			continue // already belongs to another session
		} else if !errors.Is(err, sql.ErrNoRows) {
			return nil, err
		}
		for _, other := range s.terminals {
			if other.id == self || !other.codex || other.closing || isDone(other.runner.Done()) || !sameDirectory(other.cwd, cwd) {
				continue
			}
			if o, err := s.store.Get(other.id); err == nil && !o.Resume {
				return nil, nil
			}
		}
		return n, nil
	}
	return nil, nil
}
