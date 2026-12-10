package server

import (
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"testing"
	"time"

	"cc-remote/internal/store"
)

func writeRollout(t *testing.T, home, id, cwd string, created time.Time) {
	t.Helper()
	dir := filepath.Join(home, "sessions")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	stamp := created.UTC().Format(time.RFC3339Nano)
	meta, _ := json.Marshal(map[string]any{"type": "session_meta", "payload": map[string]string{"id": id, "cwd": cwd, "timestamp": stamp}})
	name := "rollout-" + created.UTC().Format("2006-01-02T15-04-05") + "-" + id + ".jsonl"
	if err := os.WriteFile(filepath.Join(dir, name), append(meta, '\n'), 0o600); err != nil {
		t.Fatal(err)
	}
}

// A terminal opened without a thread learns its thread from the conversation
// Codex creates there, so the host can resume it after a restart.
func TestFreshCodexTerminalLearnsItsThread(t *testing.T) {
	old := codexBindEvery
	codexBindEvery = 20 * time.Millisecond
	t.Cleanup(func() { codexBindEvery = old })
	s, server, st := setup(t, nil)
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	s.cfg.CodexExecutable, s.cfg.CodexConfigDir, s.cfg.DataDir = exe, t.TempDir(), t.TempDir()
	t.Setenv("FAKE_CODEX_TERMINAL", "1")
	cwd, other := t.TempDir(), t.TempDir()
	taken := store.ID()
	claimed, err := st.CreateProvider("claimed", other, taken, true, "codex")
	if err != nil || claimed.ID == "" {
		t.Fatal(err)
	}

	code, raw := call(t, server.URL, http.MethodPost, "/api/sessions", map[string]any{"provider": "codex", "mode": "terminal", "cwd": cwd})
	var fresh store.Session
	if code != 201 || json.Unmarshal(raw, &fresh) != nil {
		t.Fatalf("create: %d %s", code, raw)
	}
	state := func() store.Session {
		x, err := st.Get(fresh.ID)
		if err != nil {
			t.Fatal(err)
		}
		return x
	}

	now := time.Now()
	writeRollout(t, s.cfg.CodexConfigDir, store.ID(), cwd, now.Add(-time.Hour))    // before the terminal started
	writeRollout(t, s.cfg.CodexConfigDir, store.ID(), other, now.Add(time.Second)) // another project
	writeRollout(t, s.cfg.CodexConfigDir, taken, cwd, now.Add(time.Second))        // already a managed session
	time.Sleep(300 * time.Millisecond)
	if x := state(); x.Resume {
		t.Fatalf("bound to a thread that is not its own: %+v", x)
	}

	mine, later := store.ID(), store.ID()
	writeRollout(t, s.cfg.CodexConfigDir, mine, cwd, now.Add(2*time.Second))
	writeRollout(t, s.cfg.CodexConfigDir, later, cwd, now.Add(time.Minute)) // a /new inside the TUI
	awaitLong(t, func() string { return "bound" }, func() bool { return state().Resume })
	if x := state(); x.ClaudeSessionID != mine {
		t.Fatalf("launch thread %q, want the first one %q", x.ClaudeSessionID, mine)
	}
}

func fakeCodexHost(t *testing.T) (*Server, string, *store.Store) {
	t.Helper()
	s, server, st := setup(t, nil)
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	s.cfg.CodexExecutable, s.cfg.CodexConfigDir, s.cfg.DataDir = exe, t.TempDir(), t.TempDir()
	t.Setenv("FAKE_CODEX_TERMINAL", "1")
	return s, server.URL, st
}

func lastLaunch(t *testing.T, s *Server, want []string) {
	t.Helper()
	var got codexTerminalLaunch
	awaitLong(t, func() string { return fmt.Sprintf("%+v", got) }, func() bool {
		b, _ := os.ReadFile(filepath.Join(s.cfg.CodexConfigDir, "launch.json"))
		return json.Unmarshal(b, &got) == nil && slices.Equal(got.Args, want)
	})
}

func exitAndWait(t *testing.T, s *Server, base, id string) {
	t.Helper()
	if code, b := call(t, base, http.MethodPost, "/api/sessions/"+id+"/exit", nil); code != 200 {
		t.Fatalf("exit: %d %s", code, b)
	}
	awaitLong(t, func() string { return id }, func() bool {
		s.mu.Lock()
		defer s.mu.Unlock()
		return s.terminals[id] == nil
	})
	_ = os.Remove(filepath.Join(s.cfg.CodexConfigDir, "launch.json"))
}

func reconnect(t *testing.T, base, id string) {
	t.Helper()
	if code, b := call(t, base, http.MethodPost, "/api/terminals/"+id+"/ticket", nil); code != 200 {
		t.Fatalf("reconnect: %d %s", code, b)
	}
}

// Reconnecting an offline terminal starts Codex again, whatever it knows.
func TestReconnectingACodexTerminalResumesItsThread(t *testing.T) {
	s, base, _ := fakeCodexHost(t)
	cwd := t.TempDir()
	id := store.ID()
	writeRollout(t, s.cfg.CodexConfigDir, id, cwd, time.Now().Add(-time.Hour))
	code, raw := call(t, base, http.MethodPost, "/api/sessions", map[string]any{"provider": "codex", "mode": "terminal", "cwd": cwd, "resume": id})
	var x store.Session
	if code != 201 || json.Unmarshal(raw, &x) != nil {
		t.Fatalf("create: %d %s", code, raw)
	}
	lastLaunch(t, s, []string{"resume", "--no-daemon", "--", id})
	exitAndWait(t, s, base, x.ID)
	reconnect(t, base, x.ID)
	lastLaunch(t, s, []string{"resume", "--no-daemon", "--", id})
}

// A terminal that ran before the host could learn its thread claims the
// conversation Codex created in its directory, instead of losing it.
func TestReconnectingAnUnlinkedCodexTerminalFindsItsThread(t *testing.T) {
	old := codexBindEvery
	codexBindEvery = time.Hour // only the reconnect may link it
	t.Cleanup(func() { codexBindEvery = old })
	s, base, st := fakeCodexHost(t)
	cwd := t.TempDir()
	code, raw := call(t, base, http.MethodPost, "/api/sessions", map[string]any{"provider": "codex", "mode": "terminal", "cwd": cwd})
	var x store.Session
	if code != 201 || json.Unmarshal(raw, &x) != nil {
		t.Fatalf("create: %d %s", code, raw)
	}
	exitAndWait(t, s, base, x.ID)
	mine := store.ID()
	writeRollout(t, s.cfg.CodexConfigDir, mine, cwd, time.Now().Add(time.Second))
	reconnect(t, base, x.ID)
	lastLaunch(t, s, []string{"resume", "--no-daemon", "--", mine})
	if got, err := st.Get(x.ID); err != nil || !got.Resume || got.ClaudeSessionID != mine {
		t.Fatalf("thread not recorded: %+v %v", got, err)
	}
}

// When the thread was deleted there is nothing to resume: start over.
func TestReconnectingACodexTerminalWhoseThreadIsGoneStartsFresh(t *testing.T) {
	old := codexBindEvery
	codexBindEvery = time.Hour
	t.Cleanup(func() { codexBindEvery = old })
	s, base, st := fakeCodexHost(t)
	cwd := t.TempDir()
	id := store.ID()
	writeRollout(t, s.cfg.CodexConfigDir, id, cwd, time.Now().Add(-time.Hour))
	code, raw := call(t, base, http.MethodPost, "/api/sessions", map[string]any{"provider": "codex", "mode": "terminal", "cwd": cwd, "resume": id})
	var x store.Session
	if code != 201 || json.Unmarshal(raw, &x) != nil {
		t.Fatalf("create: %d %s", code, raw)
	}
	exitAndWait(t, s, base, x.ID)
	if err := os.RemoveAll(filepath.Join(s.cfg.CodexConfigDir, "sessions")); err != nil {
		t.Fatal(err)
	}
	reconnect(t, base, x.ID)
	lastLaunch(t, s, []string{"--no-daemon"})
	if got, err := st.Get(x.ID); err != nil || got.Resume || got.ClaudeSessionID == id {
		t.Fatalf("a missing thread stayed linked: %+v %v", got, err)
	}
}
