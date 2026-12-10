package server

import (
	"context"
	"encoding/json"
	"errors"
	"log"
	"os"
	"path/filepath"
	"slices"
	"time"

	"cc-remote/internal/i18n"
	"cc-remote/internal/store"
)

// restoreFile lists the terminal sessions that ran when the host
// stopped (an update, a restart): the next host starts them again, resumed.
const restoreFile = "restore.json"

// saveRunningTerminalsLocked records the terminal sessions running now.
func (s *Server) saveRunningTerminalsLocked() {
	if s.cfg.DataDir == "" {
		return
	}
	ids := []string{}
	for id, ts := range s.terminals {
		if terminalOffline(ts) {
			continue
		}
		if ts.codex {
			x, err := s.store.Get(id)
			if err != nil || !x.Resume || x.Archived {
				continue
			}
		}
		ids = append(ids, id)
	}
	path := filepath.Join(s.cfg.DataDir, restoreFile)
	if len(ids) == 0 {
		_ = os.Remove(path)
		return
	}
	data, _ := json.Marshal(ids)
	if err := os.WriteFile(path, data, 0o600); err != nil {
		log.Printf("restore list: %v", err)
	}
}

// RestoreTerminals starts the terminal sessions that ran when the host last
// stopped. Call it once the host listens: Claude Code's hooks report to it.
func (s *Server) RestoreTerminals() {
	if s.cfg.DataDir == "" {
		return
	}
	path := filepath.Join(s.cfg.DataDir, restoreFile)
	data, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return
	}
	// Retain the list during startup so reconnects can wait. A concurrent
	// shutdown owns the next restore list and must not lose it here.
	defer func() {
		s.mu.Lock()
		defer s.mu.Unlock()
		if !s.closing {
			_ = os.Remove(path)
		}
	}()
	var ids []string
	if err != nil || json.Unmarshal(data, &ids) != nil {
		log.Printf("restore list unreadable: %v", err)
		return
	}
	for _, id := range ids {
		x, err := s.store.Get(id)
		if err != nil || x.Mode != "terminal" || x.Archived {
			continue
		}
		if x.Provider == "codex" {
			err = s.restoreCodexTerminal(x)
			if err != nil {
				log.Printf("restore Codex terminal session %s: %v", id, err)
				continue
			}
			log.Printf("Restored Codex terminal session %s (%s)", id, x.Title)
			continue
		}
		s.mu.Lock()
		if s.closing {
			s.mu.Unlock()
			return
		}
		_, err = s.terminalLocked(x)
		s.mu.Unlock()
		if err != nil {
			log.Printf("restore terminal session %s: %v", id, err)
			continue
		}
		log.Printf("Restored terminal session %s (%s)", id, x.Title)
	}
}

func (s *Server) restoringTerminal(id string) bool {
	if s.cfg.DataDir == "" {
		return false
	}
	data, err := os.ReadFile(filepath.Join(s.cfg.DataDir, restoreFile))
	var ids []string
	return err == nil && json.Unmarshal(data, &ids) == nil && slices.Contains(ids, id)
}

func (s *Server) restoreCodexTerminal(x store.Session) error {
	if !x.Resume || !channelUUID.MatchString(x.ClaudeSessionID) {
		return errors.New("Codex terminal has no verified launch thread")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	native, _, err := s.codexNativeHistory(ctx, x.ClaudeSessionID)
	if err != nil {
		return err
	}
	cwd, err := validateCwd(i18n.Current(), native.Cwd)
	if err != nil {
		return err
	}
	args, err := codexTerminalArgs(x.ClaudeArgs)
	if err != nil {
		return err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closing {
		return errors.New("host is shutting down")
	}
	if ts := s.terminals[x.ID]; ts != nil && !terminalOffline(ts) {
		return nil // a manual attach or resume already started it
	}
	current, err := s.store.Get(x.ID)
	if err != nil {
		return err
	}
	if current.Archived || current.ClaudeSessionID != x.ClaudeSessionID {
		return errors.New("saved terminal changed during restore")
	}
	x, err = s.codexTerminalProfile(current, codexTerminalRequest{Resume: x.ClaudeSessionID}, native, args)
	if err != nil {
		return err
	}
	launch, err := s.codexTerminalLaunchOptions(x, args)
	if err != nil {
		return err
	}
	return s.startCodexTerminalLocked(x.ID, cwd, x.ClaudeSessionID, "", launch.accountID, launch.args, launch.env)
}
