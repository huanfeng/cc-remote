package server

import (
	"context"
	"log"
	"strings"

	"cc-remote/internal/claude"
)

// TitleGenerator names a session from its first exchange.
type TitleGenerator func(ctx context.Context, o claude.Options, user, assistant string) (string, error)

// autoTitle names a managed Claude session after its first turn, the way
// Claude Code does in a terminal (a managed `claude -p` writes no title). It
// runs once per process, off the event path, and never replaces a title the
// user set: SetTitle only writes while the title is unedited.
func (s *Server) autoTitle(rt *sessionRuntime) {
	s.mu.Lock()
	if rt.titled {
		s.mu.Unlock()
		return
	}
	x, err := s.store.Get(rt.id)
	if err != nil || x.Mode != "managed" || s.store.TitleEdited(rt.id) {
		s.mu.Unlock()
		return
	}
	rt.titled = true
	opts := claude.Options{Executable: s.cfg.ClaudeExecutable, ConfigDir: s.cfg.ClaudeConfigEnv}
	profileErr := s.profileOptions(x, &opts)
	gen := s.cfg.TitleGenerator
	if gen == nil && s.cfg.Runner == nil && s.cfg.StartProcess == nil {
		gen = claude.GenerateTitle
	}
	s.mu.Unlock()
	if gen == nil || profileErr != nil {
		return
	}
	events, err := s.store.Events(rt.id, 0)
	if err != nil {
		return
	}
	var user, assistant string
	for _, e := range events {
		if e.Kind == "user" && user == "" {
			user = e.Text
		} else if e.Kind == "assistant" && user != "" && assistant == "" {
			assistant = e.Text
		}
	}
	if strings.TrimSpace(user) == "" {
		return
	}
	go func() {
		title, err := gen(context.Background(), opts, user, assistant)
		if err != nil {
			log.Printf("auto title: %v", err)
			title = claude.TitleFromText(user)
		}
		if title == "" {
			return
		}
		s.mu.Lock()
		defer s.mu.Unlock()
		if err := s.store.SetTitle(rt.id, title); err != nil {
			log.Printf("save title: %v", err)
		}
	}()
}
