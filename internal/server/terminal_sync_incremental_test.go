package server

import (
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"cc-remote/internal/store"
)

func TestTerminalIncrementalSyncAcknowledgesNormalizedPastes(t *testing.T) {
	s, base, st, _ := setupTerminal(t)
	session := createTerminal(t, base)
	url := "/api/sessions/" + session.ID
	call(t, base, "POST", url+"/messages", map[string]string{"text": "start terminal"})
	awaitLong(t, func() string { return fmt.Sprint(eventTexts(st, session.ID)) }, func() bool {
		current, _ := st.Get(session.ID)
		return current.Status == "completed" && len(eventTexts(st, session.ID)) == 2
	})

	prompt := strings.Repeat("first\tsecond\n", 450) + "end"
	echo := strings.ReplaceAll(prompt, "\t", "    ")
	s.mu.Lock()
	runtime := s.terminals[session.ID]
	path := filepath.Join(s.cfg.ClaudeConfigDir, "projects", "fake", runtime.claudeID+".jsonl")
	s.mu.Unlock()

	for _, tc := range []struct {
		name, original, transcript string
	}{
		{"expanded-tabs", prompt, echo},
		{"filtered-backspace", prompt + " before\bafter", echo + " beforeafter"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s.mu.Lock()
			runtime.queued = append(runtime.queued, terminalQueued{
				text: tc.original, message: store.QueuedMessage{ID: tc.name, Text: tc.original, Sending: true},
			})
			s.mu.Unlock()

			appendTranscript(t, path, map[string]any{
				"type": "user", "message": map[string]string{"content": strings.ReplaceAll(tc.transcript, "    ", "  ")},
			})
			s.syncTerminal(runtime)
			if got := terminalErrorSession(t, base, session.ID).Queued; len(got) != 1 || got[0].ID != tc.name {
				t.Fatal("a different prompt incorrectly cleared the queue")
			}

			eventsBefore := len(eventTexts(st, session.ID))
			appendTranscript(t, path, map[string]any{
				"type": "user", "message": map[string]string{"content": "<pasted_content id=\"3dad\">\n" + tc.transcript + "\n</pasted_content id=\"3dad\">"},
			})
			s.syncTerminal(runtime)
			current := terminalErrorSession(t, base, session.ID)
			if len(current.Queued) != 0 {
				t.Fatalf("Claude recorded the paste, but %d message(s) remain in the queue", len(current.Queued))
			}
			if got := eventTexts(st, session.ID); len(got) != eventsBefore+1 || got[eventsBefore] != "user:"+tc.transcript {
				t.Fatalf("expected one new transcript event for the paste, got %d", len(got)-eventsBefore)
			}
		})
	}
}

// Exercise the real terminal writer and /resume hook, while controlling when
// the JSONL record acknowledges a paste that Claude already accepted.
func TestTerminalIncrementalSyncAndResume(t *testing.T) {
	s, base, st, _ := setupTerminal(t)
	targetID := store.ID()
	t.Setenv("CC_REMOTE_FAKE_RESUME_ID", targetID)
	session := createTerminal(t, base)
	path := "/api/sessions/" + session.ID
	project := filepath.Join(s.cfg.ClaudeConfigDir, "projects", "fake")
	if err := os.MkdirAll(project, 0700); err != nil {
		t.Fatal(err)
	}
	target := filepath.Join(project, targetID+".jsonl")
	const repeated = "the same prompt"
	appendUser := func(filename, text string) {
		t.Helper()
		appendTranscript(t, filename, map[string]any{
			"type":    "user",
			"message": map[string]string{"content": text},
		})
	}
	send := func(text, id string) {
		t.Helper()
		code, body := call(t, base, "POST", path+"/messages", map[string]any{"text": text, "sendId": id, "defer": true})
		if code != http.StatusAccepted {
			t.Fatalf("send %q: %d %s", text, code, body)
		}
	}
	queueIDs := func() []string {
		t.Helper()
		current := terminalErrorSession(t, base, session.ID)
		var ids []string
		for _, queued := range current.Queued {
			ids = append(ids, queued.ID)
		}
		return ids
	}
	assertQueue := func(want ...string) {
		t.Helper()
		if got := queueIDs(); !slices.Equal(got, want) {
			t.Fatalf("queue = %v, want %v; history = %q", got, want, eventTexts(st, session.ID))
		}
	}

	send(repeated, "incremental-first")
	awaitLong(t, func() string { return fmt.Sprint(eventTexts(st, session.ID)) }, func() bool {
		current, _ := st.Get(session.ID)
		return current.Status == "completed" && len(eventTexts(st, session.ID)) == 2
	})
	assertQueue()
	s.mu.Lock()
	runtime := s.terminals[session.ID]
	original := filepath.Join(project, runtime.claudeID+".jsonl")
	s.mu.Unlock()

	// A second submission with the same text must wait for its own JSONL
	// record, even with an earlier occurrence already in the conversation.
	// Keep an editable item ahead of it, as after promoting one queue item.
	if err := st.SetStatus(session.ID, "running"); err != nil {
		t.Fatal(err)
	}
	send("keep this held", "incremental-held")
	s.mu.Lock()
	runtime.queued = append(runtime.queued, terminalQueued{
		text: repeated, message: store.QueuedMessage{ID: "incremental-second", Text: repeated},
	})
	s.mu.Unlock()
	s.syncTerminal(runtime)
	assertQueue("incremental-held", "incremental-second")
	appendUser(original, repeated)
	s.syncTerminal(runtime)
	s.syncTerminal(runtime)
	assertQueue("incremental-held")
	if got := eventTexts(st, session.ID); !slices.Equal(got, []string{"user:" + repeated, "assistant:echo: " + repeated, "user:" + repeated}) {
		t.Fatalf("identical appended prompt was lost or duplicated: %q", got)
	}
	if code, body := call(t, base, "DELETE", path+"/queue/incremental-held", nil); code != http.StatusOK {
		t.Fatalf("remove the held message: %d %s", code, body)
	}

	// The same text in the selected conversation's old history must not
	// acknowledge a queued paste. The first new record after /resume must.
	const afterResume = "matching prompt in the resumed conversation"
	appendUser(target, afterResume)
	s.mu.Lock()
	runtime.queued = append(runtime.queued, terminalQueued{
		text: afterResume, message: store.QueuedMessage{ID: "incremental-resume-new", Text: afterResume},
	})
	s.mu.Unlock()
	send("/resume", "incremental-resume")
	awaitLong(t, func() string { return fmt.Sprint(eventTexts(st, session.ID)) }, func() bool {
		current, _ := st.Get(session.ID)
		return current.ClaudeSessionID == targetID && current.Status == "completed" && len(eventTexts(st, session.ID)) == 4
	})
	assertQueue("incremental-resume-new")
	appendUser(target, afterResume)
	s.syncTerminal(runtime)
	s.syncTerminal(runtime)
	assertQueue()
	if got := eventTexts(st, session.ID); !slices.Equal(got, []string{
		"user:" + repeated, "assistant:echo: " + repeated, "user:" + repeated,
		"user:" + afterResume, "user:" + afterResume,
	}) {
		t.Fatalf("history after /resume was lost or duplicated: %q", got)
	}
}
