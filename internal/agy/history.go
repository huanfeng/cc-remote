package agy

import (
	"context"
	"errors"
	"fmt"
	"path/filepath"
	"regexp"
	"runtime"
	"sort"
	"time"

	"cc-remote/internal/engine"
)

// Session is a conversation agy has stored, as `session/list` reports it.
type Session struct {
	ID        string `json:"sessionId"`
	Cwd       string `json:"cwd"`
	Title     string `json:"title"`
	UpdatedAt string `json:"updatedAt"`
}

// agy writes Windows directories as "/D:/work/x"; turn that back into a path.
var urlDrivePath = regexp.MustCompile(`^/[A-Za-z]:[\\/]`)

func normalizeCwd(cwd string) string {
	if runtime.GOOS == "windows" && urlDrivePath.MatchString(cwd) {
		cwd = cwd[1:]
	}
	return filepath.FromSlash(cwd)
}

// openReader starts agy for a read-only question and runs initialize.
func openReader(ctx context.Context, executable, cwd string, onMessage func(message)) (*client, error) {
	c, err := startClient(executable, cwd, onMessage, nil)
	if err != nil {
		return nil, err
	}
	if err = c.call(ctx, "initialize", map[string]any{"protocolVersion": 1, "clientCapabilities": map[string]any{}}, nil); err != nil {
		c.close()
		return nil, fmt.Errorf("initialize agy: %w", err)
	}
	return c, nil
}

// List returns the conversations agy knows, newest first. They belong to every
// working directory, not just the host's.
func List(ctx context.Context, executable string) ([]Session, error) {
	ctx, cancel := context.WithTimeout(ctx, startupTimeout)
	defer cancel()
	c, err := openReader(ctx, executable, "", nil)
	if err != nil {
		return nil, err
	}
	defer c.close()
	var out struct {
		Sessions []Session `json:"sessions"`
	}
	if err = c.call(ctx, "session/list", map[string]any{}, &out); err != nil {
		return nil, err
	}
	sessions := make([]Session, 0, len(out.Sessions))
	for _, s := range out.Sessions {
		if s.ID == "" {
			continue
		}
		s.Cwd = normalizeCwd(s.Cwd)
		sessions = append(sessions, s)
	}
	sort.SliceStable(sessions, func(i, j int) bool { return sessions[i].UpdatedAt > sessions[j].UpdatedAt })
	return sessions, nil
}

// History replays a stored conversation into the same events a live session
// produces. cwd is the conversation's own working directory.
func History(ctx context.Context, executable, id, cwd string) ([]engine.Event, error) {
	if id == "" {
		return nil, errors.New("agy session ID is empty")
	}
	ctx, cancel := context.WithTimeout(ctx, 2*startupTimeout)
	defer cancel()
	var events []engine.Event
	p := &Process{
		sessionID: id, history: true,
		started: map[string]bool{}, finished: map[string]bool{}, requests: map[string]context.CancelFunc{},
		hooks: engine.ProcessHooks{Event: func(e engine.Event) error {
			e.CreatedAt = ""
			events = append(events, e)
			return nil
		}},
	}
	c, err := openReader(ctx, executable, cwd, p.handle)
	if err != nil {
		return nil, err
	}
	defer c.close()
	p.rpc = c
	// Replayed notifications arrive before the response, on the same reader.
	if err = c.call(ctx, "session/load", map[string]any{"sessionId": id, "cwd": cwd, "mcpServers": []any{}}, nil); err != nil {
		return nil, err
	}
	select {
	case <-c.done:
		return nil, errors.New("agy exited while loading the session")
	default:
	}
	if err = p.flushUser(); err != nil {
		return nil, err
	}
	if err = p.flushText(); err != nil {
		return nil, err
	}
	return events, nil
}

// Stamp is a helper for callers that need a time from Session.UpdatedAt.
func (s Session) Stamp() string {
	if t, err := time.Parse(time.RFC3339, s.UpdatedAt); err == nil {
		return t.UTC().Format(time.RFC3339Nano)
	}
	return ""
}
