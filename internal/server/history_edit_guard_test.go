package server

import (
	"net/http"
	"testing"

	"cc-remote/internal/store"
)

func TestPendingHistoryEditBlocksProfileChangesAndTerminalTakeover(t *testing.T) {
	s, ts, st := setup(t, nil)
	installProfiles(t, s)
	x := createSession(t, ts)
	if err := st.SetResume(x.ID); err != nil {
		t.Fatal(err)
	}
	anchor, err := st.Append(x.ID, "user", "original message", nil)
	if err != nil {
		t.Fatal(err)
	}
	if err := st.BeginHistoryEdit(x.ID, store.HistoryEditPlan{
		NativeID: x.ClaudeSessionID, AnchorSeq: anchor.Seq, LatestSeq: anchor.Seq,
	}); err != nil {
		t.Fatal(err)
	}
	profilePath := "/api/sessions/" + x.ID + "/profile"
	if code, body := request(t, ts, "POST", profilePath, map[string]any{"profileId": "two", "force": true}, testToken); code != http.StatusLocked {
		t.Fatalf("profile switch: %d %s", code, body)
	}
	importPath := "/api/native/sessions/" + x.ClaudeSessionID + "/import"
	if code, body := request(t, ts, "POST", importPath, map[string]any{"profileId": "two", "confirmStopped": true}, testToken); code != http.StatusConflict {
		t.Fatalf("import with another supplier: %d %s", code, body)
	}
	other := createSession(t, ts)
	s.mu.Lock()
	allowed, _ := s.rebindFreeLocked(other.ID, x.ClaudeSessionID, &terminalSession{})
	s.mu.Unlock()
	if allowed {
		t.Fatal("terminal took over a conversation with an unfinished history edit")
	}
	current, err := st.Get(x.ID)
	if err != nil || current.ProfileID != x.ProfileID || current.ClaudeSessionID != x.ClaudeSessionID || !current.Resume {
		t.Fatalf("unfinished edit lost its session configuration: %+v %v", current, err)
	}
	events, err := st.Events(x.ID, anchor.Seq)
	if err != nil || len(events) != 0 {
		t.Fatalf("pending edit's confirmed tail changed: %+v %v", events, err)
	}
	if err := st.CancelHistoryEdit(x.ID); err != nil {
		t.Fatal(err)
	}
	if code, body := request(t, ts, "POST", profilePath, map[string]string{"profileId": "two"}, testToken); code != http.StatusOK {
		t.Fatalf("profile switch after clearing the edit: %d %s", code, body)
	}
}
