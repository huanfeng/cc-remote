package server

import (
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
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
	writeRollout(t, s.cfg.CodexConfigDir, store.ID(), cwd, now.Add(-time.Hour)) // before the terminal started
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
