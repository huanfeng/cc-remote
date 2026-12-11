package codex

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestReadNativeLive(t *testing.T) {
	lines := []string{
		`{"type":"session_meta","payload":{"id":"x"}}`,
		`{"type":"event_msg","payload":{"type":"task_started","turn_id":"t1","root_turn_id":"t1","model_context_window":200000}}`,
		`{"type":"turn_context","payload":{"turn_id":"t1","model":"model-a","effort":"low"}}`,
		`{"type":"event_msg","payload":{"type":"token_count","info":{"last_token_usage":{"total_tokens":1200},"model_context_window":190000}}}`,
		`{"type":"event_msg","payload":{"type":"task_complete","turn_id":"t1","root_turn_id":"t1"}}`,
		`{"type":"event_msg","payload":{"type":"task_started","turn_id":"t2","root_turn_id":"t2"}}`,
		`{"type":"turn_context","payload":{"turn_id":"t2","model":"model-b","effort":"high"}}`,
		// A sub-agent finishing must not end the busy root turn.
		`{"type":"event_msg","payload":{"type":"task_complete","turn_id":"sub","root_turn_id":"t2"}}`,
		`not json`,
	}
	live, err := readNativeLive(strings.NewReader(strings.Join(lines, "\n")+"\n"), 0)
	if err != nil {
		t.Fatal(err)
	}
	if !live.Running || live.TurnID != "t2" {
		t.Fatalf("running = %v turn %q, want running t2", live.Running, live.TurnID)
	}
	if live.Model != "model-b" || live.Effort != "high" {
		t.Fatalf("model = %q/%q", live.Model, live.Effort)
	}
	if live.ContextTokens != 1200 || live.ContextSize != 190000 {
		t.Fatalf("context = %d/%d", live.ContextTokens, live.ContextSize)
	}

	lines = append(lines, `{"type":"event_msg","payload":{"type":"turn_aborted","turn_id":"t2"}}`)
	live, _ = readNativeLive(strings.NewReader(strings.Join(lines, "\n")), 0)
	if live.Running {
		t.Fatal("an aborted turn must not stay running")
	}
}

func TestNativeTitleReadsTheSessionIndex(t *testing.T) {
	dir := t.TempDir()
	id := "019d2db7-5dbd-71f1-9707-c010dda2214c"
	index := `{"id":"` + id + `","thread_name":"  Fix the build  "}` + "\n"
	if err := os.WriteFile(filepath.Join(dir, "session_index.jsonl"), []byte(index), 0o600); err != nil {
		t.Fatal(err)
	}
	if got := NativeTitle(dir, strings.ToUpper(id)); got != "Fix the build" {
		t.Fatalf("title = %q", got)
	}
	if got := NativeTitle(dir, "019d2db7-5dbd-71f1-9707-000000000000"); got != "" {
		t.Fatalf("unknown thread title = %q", got)
	}
}
