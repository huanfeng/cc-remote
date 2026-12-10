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
func (s *Server) bindCodexThread(ts *terminalSession) {
	tick := time.NewTicker(codexBindEvery)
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
	threads, err := s.listCodexNative()
	if err != nil {
		return false, err
	}
	var candidates []claude.NativeSession
	for _, n := range threads {
		created, err := time.Parse(time.RFC3339Nano, n.CreatedAt)
		if err != nil || created.Before(ts.started.Add(-codexBindSlack)) {
			continue
		}
		if n.ProfileID != ts.codexAccountID || !channelUUID.MatchString(n.ID) || !sameDirectory(n.Cwd, ts.cwd) {
			continue
		}
		candidates = append(candidates, n)
	}
	sort.Slice(candidates, func(i, j int) bool { return candidates[i].CreatedAt < candidates[j].CreatedAt })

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
	for _, n := range candidates {
		if _, err := s.store.FindNative("codex", n.ID); err == nil {
			continue // already belongs to another session
		} else if !errors.Is(err, sql.ErrNoRows) {
			return false, err
		}
		// Another fresh terminal in this directory could own it as well.
		for _, other := range s.terminals {
			if other == ts || !other.codex || other.closing || isDone(other.runner.Done()) || !sameDirectory(other.cwd, ts.cwd) {
				continue
			}
			if o, err := s.store.Get(other.id); err == nil && !o.Resume {
				return false, nil
			}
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
	return false, nil
}
