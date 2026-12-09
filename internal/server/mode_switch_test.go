package server

import (
	"encoding/json"
	"strings"
	"testing"
	"time"

	"cc-remote/internal/claude"
	"cc-remote/internal/store"
)

func TestSwitchModeManagedToTerminalDoesNotImportHistoryTwice(t *testing.T) {
	s, ts, st := setup(t, noRun)
	x := createSession(t, ts)
	if err := st.SetResume(x.ID); err != nil {
		t.Fatal(err)
	}
	stamp := time.Now().UTC().Format(time.RFC3339Nano)
	firstID, answerID := store.ID(), store.ID()
	first := map[string]any{"type": "user", "uuid": firstID, "parentUuid": nil, "timestamp": stamp, "message": map[string]any{"content": "hello"}}
	answer := map[string]any{"type": "assistant", "uuid": answerID, "parentUuid": firstID, "timestamp": stamp, "message": map[string]any{"content": []any{map[string]any{"type": "text", "text": "hi there"}}}}
	writeBranchFixture(t, s, x.ClaudeSessionID, x.Cwd, first, answer)
	for _, e := range []store.Event{{Kind: "user", Text: "hello"}, {Kind: "assistant", Text: "hi there"}} {
		if _, err := st.AppendAt(x.ID, e.Kind, e.Text, e.Payload, stamp); err != nil {
			t.Fatal(err)
		}
	}
	before, _ := st.Events(x.ID, 0)

	code, b := request(t, ts, "POST", "/api/sessions/"+x.ID+"/mode", map[string]string{"mode": "terminal"}, testToken)
	if code != 200 {
		t.Fatalf("switch to terminal %d %s", code, b)
	}
	got, _ := st.Get(x.ID)
	if got.Mode != "terminal" || !st.TranscriptFlag(x.ID, store.TranscriptV2Key) {
		t.Fatalf("mode %q, v2 flag %v", got.Mode, st.TranscriptFlag(x.ID, store.TranscriptV2Key))
	}
	afterSwitch, _ := st.Events(x.ID, 0)
	if len(afterSwitch) != len(before)+1 { // only the status notice
		t.Fatalf("events %d -> %d", len(before), len(afterSwitch))
	}

	// The terminal's first sync of the same JSONL must add nothing.
	native, events, err := claude.NativeHistory(s.cfg.ClaudeConfigDir, strings.ToLower(x.ClaudeSessionID))
	if err != nil {
		t.Fatal(err)
	}
	s.mu.Lock()
	s.applyTranscriptLocked(&channelConnection{sessionID: x.ID, keyPrefix: strings.ToLower(x.ClaudeSessionID) + ":"}, native, events)
	s.mu.Unlock()
	synced, _ := st.Events(x.ID, 0)
	if len(synced) != len(afterSwitch) {
		t.Fatalf("history imported twice: %d -> %d", len(afterSwitch), len(synced))
	}

	code, b = request(t, ts, "POST", "/api/sessions/"+x.ID+"/mode", map[string]string{"mode": "managed"}, testToken)
	var back store.Session
	if code != 200 || json.Unmarshal(b, &back) != nil || back.Mode != "managed" {
		t.Fatalf("switch back %d %s", code, b)
	}
}

func TestSwitchModeRejectsBusyAndBadMode(t *testing.T) {
	_, ts, st := setup(t, noRun)
	x := createSession(t, ts)
	if code, _ := request(t, ts, "POST", "/api/sessions/"+x.ID+"/mode", map[string]string{"mode": "shared"}, testToken); code != 400 {
		t.Fatalf("bad mode %d", code)
	}
	if err := st.SetStatus(x.ID, "running"); err != nil {
		t.Fatal(err)
	}
	if code, _ := request(t, ts, "POST", "/api/sessions/"+x.ID+"/mode", map[string]string{"mode": "terminal"}, testToken); code != 409 {
		t.Fatalf("busy %d", code)
	}
	if got, _ := st.Get(x.ID); got.Mode != "managed" {
		t.Fatal("busy switch changed mode")
	}
}
