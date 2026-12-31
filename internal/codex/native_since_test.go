package codex

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
	"time"
)

// Folders dated before since are not opened; undated ones still are.
func TestListNativeSinceSkipsOldFolders(t *testing.T) {
	home := t.TempDir()
	write := func(dir, id string) {
		dir = filepath.Join(home, "sessions", filepath.FromSlash(dir))
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
		meta, _ := json.Marshal(map[string]any{"type": "session_meta", "payload": map[string]string{"id": id, "cwd": home, "timestamp": "2026-06-15T10:00:00Z"}})
		if err := os.WriteFile(filepath.Join(dir, "rollout-2026-06-15T10-00-00-"+id+".jsonl"), append(meta, '\n'), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	const recent, flat, old = "11111111-1111-1111-1111-111111111111", "22222222-2222-2222-2222-222222222222", "33333333-3333-3333-3333-333333333333"
	write("2026/06/15", recent)
	write("", flat)
	write("2026/05/01", old)
	out, err := ListNativeSince(home, time.Date(2026, 6, 15, 12, 0, 0, 0, time.UTC))
	if err != nil {
		t.Fatal(err)
	}
	got := map[string]bool{}
	for _, s := range out {
		got[s.ID] = true
	}
	if len(got) != 2 || !got[recent] || !got[flat] {
		t.Fatalf("threads: %v", got)
	}
}
