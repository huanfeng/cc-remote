package claude

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"testing"
)

const replacementClaudeUser = "11111111-2222-3333-4444-555555555559"

func rewindMarkerLine(cut string, retained any) string {
	line, _ := json.Marshal(map[string]any{
		"type": "last-prompt", "leafUuid": retained, "explicit": true, "rewound": true,
		"cutUuid": cut, "sessionId": testID,
	})
	return string(line) + "\n"
}

func TestNativeClaudeRewindProjection(t *testing.T) {
	dir, cwd := t.TempDir(), t.TempDir()
	writeNative(t, dir, "project", claudeForkFixture(t, cwd))
	path := filepath.Join(dir, "projects", "project", testID+".jsonl")
	appendRows := func(rows string) {
		t.Helper()
		f, err := os.OpenFile(path, os.O_WRONLY|os.O_APPEND, 0)
		if err != nil {
			t.Fatal(err)
		}
		_, err = f.WriteString(rows)
		if err := errors.Join(err, f.Close()); err != nil {
			t.Fatal(err)
		}
	}
	read := func(want []string) (NativeSession, []Event) {
		t.Helper()
		s, events, err := NativeHistory(dir, testID)
		var got []string
		for _, event := range events {
			got = append(got, event.Text)
		}
		if err != nil || !slices.Equal(got, want) {
			t.Fatalf("history %q, want %q: %v", got, want, err)
		}
		return s, events
	}
	initial, oldEvents := read([]string{"original question", "original response", "later question"})
	if initial.ClaudeLatestUserID != thirdForkMessage || initial.ClaudeRewindHead {
		t.Fatalf("initial head: %+v", initial)
	}
	var cutCursor, retainedCursor string
	if _, err := SearchNative(t.Context(), dir, testID, func(e Event, cursor string) bool {
		switch e.NativeAnchor {
		case thirdForkMessage:
			cutCursor = cursor
		case secondForkMessage:
			retainedCursor = cursor
		}
		return true
	}); err != nil || cutCursor == "" || retainedCursor == "" {
		t.Fatalf("initial search: %q %q %v", cutCursor, retainedCursor, err)
	}

	marker := rewindMarkerLine(thirdForkMessage, secondForkMessage)
	appendRows(marker[:len(marker)/2])
	read([]string{"original question", "original response", "later question"})
	appendRows(marker[len(marker)/2:] + fmt.Sprintf(`{"type":"last-prompt","leafUuid":%q,"lastPrompt":"later question"}`+"\n", secondForkMessage))
	cut, _ := read([]string{"original question", "original response"})
	if !cut.ClaudeRewindHead || cut.ClaudeRewindCutID != thirdForkMessage || cut.ClaudeRewindParentID != secondForkMessage || cut.ClaudeLatestUserID != firstForkMessage {
		t.Fatalf("rewind head: %+v", cut)
	}
	if oldEvents[2].Text != "later question" {
		t.Fatalf("rewind changed a previously returned event: %+v", oldEvents)
	}
	if _, _, _, err := NativeSearchContext(t.Context(), dir, testID, cutCursor); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("former search cursor: %v", err)
	}
	f, _, err := openNativeSearch(dir, testID)
	if err != nil {
		t.Fatal(err)
	}
	if err := verifyForkHistory(t.Context(), f, thirdForkMessage, false); err == nil {
		f.Close()
		t.Fatal("rewound text remained a fork source")
	}
	if err := verifyForkHistory(t.Context(), f, secondForkMessage, false); err != nil {
		f.Close()
		t.Fatalf("retained text was not a fork source: %v", err)
	}
	if err := f.Close(); err != nil {
		t.Fatal(err)
	}

	appendRows(fmt.Sprintf(`{"type":"user","uuid":%q,"parentUuid":%q,"message":{"content":"replacement"}}`+"\n", replacementClaudeUser, secondForkMessage))
	advanced, _ := read([]string{"original question", "original response", "replacement"})
	if advanced.ClaudeRewindHead || advanced.ClaudeLatestUserID != replacementClaudeUser {
		t.Fatalf("replacement head: %+v", advanced)
	}
	_, context, focus, err := NativeSearchContext(t.Context(), dir, testID, retainedCursor)
	if err != nil || len(context) != 3 || focus != 1 || context[2].Text != "replacement" {
		t.Fatalf("retained search context: %d %+v %v", focus, context, err)
	}
	var matches []string
	if err := SearchNativeAll(t.Context(), dir, func(NativeSession) bool { return true }, func(_ NativeSession, e Event, _ string) bool {
		matches = append(matches, e.Text)
		return true
	}); err != nil || !slices.Equal(matches, []string{"original question", "original response", "replacement"}) {
		t.Fatalf("host search: %q %v", matches, err)
	}

	appendRows(rewindMarkerLine(firstForkMessage, nil))
	root, _ := read(nil)
	if root.ClaudeLatestUserID != "" || !root.ClaudeRewindHead || root.ClaudeRewindCutID != firstForkMessage || root.ClaudeRewindParentID != "" || root.Cwd != cwd {
		t.Fatalf("rewind to empty: %+v", root)
	}
	const rootReplacement = "11111111-2222-3333-4444-555555555560"
	appendRows(fmt.Sprintf(`{"type":"user","uuid":%q,"parentUuid":null,"message":{"content":"new first question"}}`+"\n", rootReplacement))
	resumed, events := read([]string{"new first question"})
	if resumed.ClaudeRewindHead || resumed.ClaudeLatestUserID != rootReplacement || !events[0].NativeParentKnown || events[0].NativeParentAnchor != "" {
		t.Fatalf("replacement after root rewind: %+v %+v", resumed, events)
	}
}

func TestNativeClaudeRewindRefusalRestoresPreviousLeaf(t *testing.T) {
	dir, cwd := t.TempDir(), t.TempDir()
	writeNative(t, dir, "project", claudeForkFixture(t, cwd)+rewindMarkerLine(thirdForkMessage, secondForkMessage))
	path := filepath.Join(dir, "projects", "project", testID+".jsonl")
	appendLeaf := func(leaf string) {
		t.Helper()
		f, err := os.OpenFile(path, os.O_WRONLY|os.O_APPEND, 0)
		if err != nil {
			t.Fatal(err)
		}
		_, err = fmt.Fprintf(f, `{"type":"last-prompt","leafUuid":%q,"explicit":true,"sessionId":%q}`+"\n", leaf, testID)
		if err := errors.Join(err, f.Close()); err != nil {
			t.Fatal(err)
		}
	}
	appendLeaf(secondForkMessage)
	cut, events, err := NativeHistory(dir, testID)
	if err != nil || !cut.ClaudeRewindHead || len(events) != 2 {
		t.Fatalf("explicit reference to kept leaf changed the cut: %+v %+v %v", cut, events, err)
	}
	appendLeaf(thirdForkMessage)
	restored, events, err := NativeHistory(dir, testID)
	if err != nil || restored.ClaudeRewindHead || restored.ClaudeRewindCutID != "" || restored.ClaudeLatestUserID != thirdForkMessage || len(events) != 3 {
		t.Fatalf("restore prior active leaf: %+v %+v %v", restored, events, err)
	}
	var matches []string
	if _, err := SearchNative(t.Context(), dir, testID, func(e Event, _ string) bool {
		matches = append(matches, e.Text)
		return true
	}); err != nil || !slices.Equal(matches, []string{"original question", "original response", "later question"}) {
		t.Fatalf("search after restoring leaf: %q %v", matches, err)
	}
}

func TestNativeClaudeForkAfterRewindWithInstalledCLI(t *testing.T) {
	executable := os.Getenv("CC_REMOTE_TEST_CLAUDE_FORK")
	if executable == "" {
		t.Skip("set CC_REMOTE_TEST_CLAUDE_FORK to the installed Claude CLI")
	}
	configDir, cwd := t.TempDir(), t.TempDir()
	project := regexp.MustCompile(`[^a-zA-Z0-9]`).ReplaceAllString(cwd, "-")
	replacement, err := json.Marshal(map[string]any{
		"type": "user", "uuid": replacementClaudeUser, "parentUuid": secondForkMessage, "cwd": cwd, "sessionId": testID,
		"version": "2.1.332", "timestamp": "2026-07-17T12:01:00Z", "message": map[string]string{"role": "user", "content": "replacement"},
	})
	if err != nil {
		t.Fatal(err)
	}
	writeNative(t, configDir, project, claudeForkFixture(t, cwd)+rewindMarkerLine(thirdForkMessage, secondForkMessage)+string(replacement)+"\n")
	opts := Options{ConfigDir: configDir, Cwd: cwd, SessionID: testID, Executable: executable}
	for _, test := range []struct {
		anchor, last string
		count        int
	}{{"", replacementClaudeUser, 3}, {secondForkMessage, secondForkMessage, 2}} {
		child, err := ForkNativeSession(t.Context(), opts, test.anchor)
		if err != nil {
			t.Fatal(err)
		}
		_, events, err := NativeHistory(configDir, child)
		if err != nil || len(events) != test.count || events[len(events)-1].NativeAnchor != test.last {
			t.Fatalf("fork of rewound history: %+v %v", events, err)
		}
	}
}
