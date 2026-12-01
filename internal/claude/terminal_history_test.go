package claude

import (
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"
)

func terminalHistoryFile(t *testing.T) (string, string) {
	t.Helper()
	dir := t.TempDir()
	project := filepath.Join(dir, "projects", "-workspace")
	if err := os.MkdirAll(project, 0700); err != nil {
		t.Fatal(err)
	}
	return dir, filepath.Join(project, testID+".jsonl")
}

func promptLine(text string) string {
	return `{"type":"user","message":{"content":"` + text + `"}}` + "\n"
}

func writeTranscript(t *testing.T, path, content string) {
	t.Helper()
	if err := os.WriteFile(path, []byte(content), 0600); err != nil {
		t.Fatal(err)
	}
}

func appendTranscript(t *testing.T, path, content string) {
	t.Helper()
	f, err := os.OpenFile(path, os.O_APPEND|os.O_WRONLY, 0)
	if err != nil {
		t.Fatal(err)
	}
	_, err = f.WriteString(content)
	if err = errors.Join(err, f.Close()); err != nil {
		t.Fatal(err)
	}
}

func assertTerminalHistory(t *testing.T, h *TerminalHistory, dir, id string, reset, changed bool, want ...string) NativeSession {
	t.Helper()
	native, events, gotReset, gotChanged, err := h.Read(dir, id)
	var texts []string
	for _, event := range events {
		texts = append(texts, event.Text)
	}
	if err != nil || gotReset != reset || gotChanged != changed || !reflect.DeepEqual(want, texts) {
		t.Fatalf("Read(%q) returned reset=%v changed=%v texts=%q error=%v, want reset=%v changed=%v texts=%q",
			id, gotReset, gotChanged, texts, err, reset, changed, want)
	}
	return native
}

func TestTerminalHistoryIncremental(t *testing.T) {
	dir, path := terminalHistoryFile(t)
	var h TerminalHistory
	if _, _, _, _, err := h.Read(dir, testID); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("missing history error = %v", err)
	}
	two := promptLine("second")
	cut := len(two) - 5
	writeTranscript(t, path, promptLine("first")+two[:cut])
	assertTerminalHistory(t, &h, dir, testID, true, true, "first")
	assertTerminalHistory(t, &h, dir, testID, false, false)
	appendTranscript(t, path, two[cut:])
	assertTerminalHistory(t, &h, dir, testID, false, true, "second")
	appendTranscript(t, path, `{"type":"custom-title","customTitle":"Updated title"}`+"\n")
	if got := assertTerminalHistory(t, &h, dir, testID, false, true); got.Title != "Updated title" {
		t.Fatalf("metadata-only update: %+v", got)
	}
	assertTerminalHistory(t, &h, dir, testID, false, false)

	// An existing browsing reader can parse a snapshot without changing this
	// terminal's position or feeding it events a second time.
	_, full, err := NativeHistory(dir, testID)
	if err != nil || len(full) != 2 {
		t.Fatalf("shared history has %d events, %v", len(full), err)
	}
	assertTerminalHistory(t, &h, dir, testID, false, false)
	different := "11111111-1111-1111-1111-111111111111"
	writeTranscript(t, filepath.Join(filepath.Dir(path), different+".jsonl"), promptLine("resumed"))
	assertTerminalHistory(t, &h, dir, different, true, true, "resumed")
	appendTranscript(t, path, promptLine("after switch"))
	assertTerminalHistory(t, &h, dir, different, false, false)
	assertTerminalHistory(t, &h, dir, testID, true, true, "first", "second", "after switch")
}

func TestTerminalHistoryRewrites(t *testing.T) {
	dir, path := terminalHistoryFile(t)
	var h TerminalHistory
	prefix := promptLine(strings.Repeat("a", 300))
	writeTranscript(t, path, prefix+promptLine("old"))
	stamp := time.Now().Add(-time.Hour).Truncate(time.Second)
	if err := os.Chtimes(path, stamp, stamp); err != nil {
		t.Fatal(err)
	}
	assertTerminalHistory(t, &h, dir, testID, true, true, strings.Repeat("a", 300), "old")

	// Replace the file with the same size, mtime, and prefix. The inode check
	// distinguishes the replacement from an idle read.
	temporary := path + ".replaced"
	writeTranscript(t, temporary, prefix+promptLine("new"))
	if err := os.Chtimes(temporary, stamp, stamp); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(temporary, path); err != nil {
		t.Fatal(err)
	}
	assertTerminalHistory(t, &h, dir, testID, true, true, strings.Repeat("a", 300), "new")

	// An in-place rewrite can regrow beyond the old length before the next poll
	// and keep the original prefix. The anchor near the old offset catches it.
	writeTranscript(t, path, prefix+promptLine("updated")+promptLine("another"))
	assertTerminalHistory(t, &h, dir, testID, true, true, strings.Repeat("a", 300), "updated", "another")
	writeTranscript(t, path, promptLine("truncated"))
	assertTerminalHistory(t, &h, dir, testID, true, true, "truncated")
	assertTerminalHistory(t, &h, dir, testID, false, false)
}
