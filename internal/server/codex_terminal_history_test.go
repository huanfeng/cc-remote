package server

import (
	"testing"

	"cc-remote/internal/store"
)

func TestCodexTerminalHistoryLaunchThread(t *testing.T) {
	server := &Server{}
	id := "641ca304-5624-43c2-8470-06601dc52564"
	for _, resume := range []bool{false, true} {
		session := store.Session{Provider: "codex", Mode: "terminal", ClaudeSessionID: id, Resume: resume}
		server.decorate(&session)
		want := ""
		if resume {
			want = id
		}
		if session.CodexLaunchThreadID != want || session.ClaudeSessionID != "" {
			t.Fatalf("resume=%v: launch thread %q, current thread %q", resume, session.CodexLaunchThreadID, session.ClaudeSessionID)
		}
	}
}
