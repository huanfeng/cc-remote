package agy

import (
	"context"
	"os"
	"runtime"
	"strings"
	"testing"
)

func fakeExecutable(t *testing.T) string {
	t.Helper()
	t.Setenv("AGY_FAKE", "1")
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	return exe
}

func TestListSortsAndNormalizesDirectories(t *testing.T) {
	list, err := List(context.Background(), fakeExecutable(t))
	if err != nil {
		t.Fatal(err)
	}
	if len(list) != 2 || list[0].ID != "new" || list[1].ID != "old" {
		t.Fatalf("not newest first: %+v", list)
	}
	// agy reports a Windows directory as /C:/work/old; only Windows strips the leading slash.
	if list[0].Cwd == "" || runtime.GOOS == "windows" && (strings.HasPrefix(list[1].Cwd, "/C:") || !strings.HasPrefix(list[1].Cwd, "C:")) {
		t.Fatalf("directory not normalized: %q", list[1].Cwd)
	}
	if list[0].Stamp() == "" {
		t.Fatal("no conversation time")
	}
}

func TestHistoryRebuildsTheConversation(t *testing.T) {
	events, err := History(context.Background(), fakeExecutable(t), "past", t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	type step struct{ kind, text string }
	var got []step
	for _, e := range events {
		got = append(got, step{e.Kind, e.Text})
	}
	want := []step{
		{"user", "first question"},
		{"thinking", "thinking"},
		{"assistant", "let me look"},
		{"tool", ""},
		{"tool_result", "a.txt"},
		{"assistant", "done"},
		{"user", "@notes.md second"},
	}
	if len(got) != len(want) {
		t.Fatalf("events = %+v", got)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("event %d = %+v, want %+v (all: %+v)", i, got[i], want[i], got)
		}
	}
}
