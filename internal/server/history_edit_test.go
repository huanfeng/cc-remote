package server

import (
	"cc-remote/internal/engine"
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"strconv"
	"strings"
	"testing"
	"time"

	"cc-remote/internal/claude"
	"cc-remote/internal/codex"
	"cc-remote/internal/store"
)

func TestHistoryEditResendsInOriginalSession(t *testing.T) {
	s, ts, st := setup(t, nil)
	x := createCodexSession(t, ts)
	if err := st.SetResume(x.ID); err != nil {
		t.Fatal(err)
	}
	stamp := time.Now().UTC().Format(time.RFC3339Nano)
	s.cfg.CodexConfigDir = t.TempDir()
	dir := filepath.Join(s.cfg.CodexConfigDir, "sessions")
	if err := os.Mkdir(dir, 0700); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, "rollout-"+x.ClaudeSessionID+".jsonl")
	var rollout strings.Builder
	write := func(kind string, payload map[string]any) {
		t.Helper()
		if err := json.NewEncoder(&rollout).Encode(map[string]any{"type": kind, "timestamp": stamp, "payload": payload}); err != nil {
			t.Fatal(err)
		}
	}
	write("session_meta", map[string]any{"id": x.ClaudeSessionID, "cwd": x.Cwd, "history_mode": "paginated"})
	firstTurn, secondTurn := store.ID(), store.ID()
	turn := func(id, question, answer string) int64 {
		t.Helper()
		write("event_msg", map[string]any{"type": "task_started", "turn_id": id})
		var userSeq int64
		for _, msg := range []struct{ role, text, contentType string }{{"user", question, "input_text"}, {"assistant", answer, "output_text"}} {
			write("response_item", map[string]any{"type": "message", "role": msg.role, "content": []map[string]string{{"type": msg.contentType, "text": msg.text}}})
			if event, err := st.AppendAt(x.ID, msg.role, msg.text, nil, stamp); err != nil {
				t.Fatal(err)
			} else if msg.role == "user" {
				userSeq = event.Seq
			}
		}
		write("event_msg", map[string]any{"type": "task_complete", "turn_id": id})
		return userSeq
	}
	firstSeq := turn(firstTurn, "keep question", "keep answer")
	prefix := rollout.String()
	secondSeq := turn(secondTurn, "old question", "old answer")
	if err := os.WriteFile(path, []byte(rollout.String()), 0600); err != nil {
		t.Fatal(err)
	}
	if err := st.SetStatus(x.ID, "completed"); err != nil {
		t.Fatal(err)
	}
	started := make(chan *fakeProc, 1)
	s.cfg.StartCodexProcess = func(o claude.Options, h claude.ProcessHooks) (engine.Process, error) {
		if o.SessionID != x.ClaudeSessionID || !o.Resume {
			t.Errorf("replacement did not resume the original thread: %+v", o)
		}
		p := &fakeProc{hooks: h, done: make(chan struct{})}
		started <- p
		return p, nil
	}
	calls := 0
	s.cfg.revertNativeSession = func(_ context.Context, o claude.Options, before, latest, predecessor string, retry bool) error {
		calls++
		if o.SessionID != x.ClaudeSessionID || before != secondTurn || latest != secondTurn || predecessor != firstTurn || retry != (calls > 1) {
			t.Errorf("wrong native edit: %s %s %s %s retry=%t", o.SessionID, before, latest, predecessor, retry)
		}
		if calls == 1 {
			if err := os.WriteFile(path, []byte(prefix), 0600); err != nil {
				t.Error(err)
			}
			return codex.ErrNativeRevertUncertain
		}
		return nil
	}
	base := "/api/sessions/" + x.ID
	read := func() []store.Event {
		t.Helper()
		code, body := request(t, ts, "GET", base+"?tail=40&compact=1", nil, testToken)
		var result struct{ Events []store.Event }
		if code != 200 || json.Unmarshal(body, &result) != nil {
			t.Fatalf("read conversation: %d %s", code, body)
		}
		return result.Events
	}
	initial := read()
	if len(initial) != 4 || !initial[0].EditableInPlace || !initial[2].EditableInPlace || initial[3].EditableInPlace {
		t.Fatalf("wrong edit capabilities: %+v", initial)
	}
	anchor := historyEditAnchor{AnchorSeq: secondSeq, AnchorToken: initial[2].BranchAnchor}
	preview := func() historyEditPreview {
		t.Helper()
		code, body := request(t, ts, "POST", base+"/revert/preview", anchor, testToken)
		var result historyEditPreview
		if code != 200 || json.Unmarshal(body, &result) != nil || result.MessageCount != 2 ||
			!reflect.DeepEqual(result.Messages, []historyEditMessage{{Kind: "user", Text: "old question"}, {Kind: "assistant", Text: "old answer"}}) {
			t.Fatalf("preview: %d %s", code, body)
		}
		return result
	}
	old := preview()
	if old.Pending != nil || calls != 0 || !reflect.DeepEqual(initial, read()) {
		t.Fatal("preview modified the history")
	}
	if _, err := st.Append(x.ID, "status", "local history advanced", nil); err != nil {
		t.Fatal(err)
	}
	req := historyEditRequest{historyEditAnchor: anchor, Token: old.Token, Text: "replacement question", AttachmentIDs: []string{}, RequestID: "history-edit-request"}
	if code, body := request(t, ts, "POST", base+"/revert", req, testToken); code != 409 || calls != 0 {
		t.Fatalf("stale confirmation: %d %s, native calls %d", code, body, calls)
	}
	req.Token = preview().Token
	if code, body := request(t, ts, "POST", base+"/revert", req, testToken); code != 502 || calls != 1 {
		t.Fatalf("uncertain confirmation: %d %s, native calls %d", code, body, calls)
	}
	if got := read(); len(got) != 5 || !got[2].EditableInPlace || got[2].BranchAnchor != anchor.AnchorToken {
		t.Fatalf("pending edit lost original transcript or recovery action: %+v", got)
	}
	if code, body := request(t, ts, "POST", base+"/messages", map[string]string{"text": "another device"}, testToken); code != 409 {
		t.Fatalf("send raced an unfinished edit: %d %s", code, body)
	}
	recovery := preview()
	if recovery.Token != req.Token || recovery.Pending == nil || !reflect.DeepEqual(*recovery.Pending, req) {
		t.Fatalf("pending edit lost its scope or replacement: %+v", recovery)
	}
	for _, change := range []func(*historyEditRequest){
		func(req *historyEditRequest) { req.Text = "different replacement" },
		func(req *historyEditRequest) { req.RequestID = "second-device" },
		func(req *historyEditRequest) { req.AttachmentIDs = []string{"different-attachment"} },
	} {
		stale := req
		change(&stale)
		if code, body := request(t, ts, "POST", base+"/revert", stale, testToken); code != 409 || calls != 1 {
			t.Fatalf("a stale client changed the confirmed replacement: %d %s, native calls %d", code, body, calls)
		}
	}
	for i, wantStatus := range []string{"running", "recorded"} {
		code, body := request(t, ts, "POST", base+"/revert", recovery.Pending, testToken)
		var result struct {
			Status    string
			Duplicate bool
		}
		if code != 202 || json.Unmarshal(body, &result) != nil || result.Status != wantStatus || result.Duplicate != (i > 0) || calls != 2 {
			t.Fatalf("confirm attempt %d: %d %s, native calls %d", i, code, body, calls)
		}
	}
	select {
	case p := <-started:
		await(t, func() bool { return reflect.DeepEqual(p.sentCopy(), []string{req.Text}) })
		p.replay(req.Text)
		p.result(nil)
	case <-time.After(3 * time.Second):
		t.Fatal("replacement never started")
	}
	if got := read(); len(got) != 5 || got[0].Seq != firstSeq || got[1].Text != "keep answer" || got[2].Kind != "history_reset" || got[3].Text != req.Text || got[4].Text != "completed" {
		t.Fatalf("wrong replacement history: %+v", got)
	}
	for _, cursor := range []int64{firstSeq, initial[3].Seq} {
		if code, body := request(t, ts, "GET", base+"/events?after="+strconv.FormatInt(cursor, 10), nil, testToken); code != 409 {
			t.Fatalf("stale transcript cursor: %d %s", code, body)
		}
	}
}

func TestClaudeHistoryEditResendsEarlierTurnInOriginalSession(t *testing.T) {
	s, ts, st := setup(t, nil)
	x := createSession(t, ts)
	if err := st.SetResume(x.ID); err != nil {
		t.Fatal(err)
	}
	if err := st.SetStatus(x.ID, "completed"); err != nil {
		t.Fatal(err)
	}
	stamp := time.Now().UTC().Format(time.RFC3339Nano)
	var transcript strings.Builder
	var parent any
	var messageIDs []string
	for i, line := range []string{"keep question", "keep answer", "edit this question", "remove this answer", "remove this question", "remove this reply"} {
		id := store.ID()
		messageIDs = append(messageIDs, id)
		role := "user"
		var content any = line
		if i%2 != 0 {
			role = "assistant"
			content = []map[string]string{{"type": "text", "text": line}}
		}
		row := map[string]any{
			"type": role, "uuid": id, "parentUuid": parent, "sessionId": x.ClaudeSessionID, "cwd": x.Cwd,
			"timestamp": stamp, "message": map[string]any{"role": role, "content": content},
		}
		if err := json.NewEncoder(&transcript).Encode(row); err != nil {
			t.Fatal(err)
		}
		if _, err := st.AppendAt(x.ID, role, line, nil, stamp); err != nil {
			t.Fatal(err)
		}
		parent = id
	}
	dir := filepath.Join(s.cfg.ClaudeConfigDir, "projects", "test")
	if err := os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, x.ClaudeSessionID+".jsonl"), []byte(transcript.String()), 0600); err != nil {
		t.Fatal(err)
	}

	started := make(chan *fakeProc, 1)
	s.startProcess = func(o claude.Options, h claude.ProcessHooks) (engine.Process, error) {
		if o.SessionID != x.ClaudeSessionID || !o.Resume {
			t.Errorf("replacement did not resume the original Claude session: %+v", o)
		}
		p := &fakeProc{hooks: h, done: make(chan struct{})}
		started <- p
		return p, nil
	}
	calls := 0
	s.cfg.revertNativeSession = func(_ context.Context, o claude.Options, before, latest, predecessor string, retry bool) error {
		calls++
		if o.Provider != "claude" || o.ConfigDir != s.cfg.ClaudeConfigDir || o.SessionID != x.ClaudeSessionID ||
			before != messageIDs[2] || latest != messageIDs[4] || predecessor != messageIDs[1] || retry {
			t.Errorf("wrong Claude rewind boundary: %s %s %s retry=%t", before, latest, predecessor, retry)
		}
		return nil
	}
	base := "/api/sessions/" + x.ID
	code, body := request(t, ts, "GET", base+"?tail=40&compact=1", nil, testToken)
	var initial struct{ Events []store.Event }
	if code != 200 || json.Unmarshal(body, &initial) != nil || len(initial.Events) != 6 {
		t.Fatalf("Claude conversation: %d %s", code, body)
	}
	selected := initial.Events[2]
	if !selected.EditableInPlace || !selected.EditableInBranch || selected.BranchAnchor == "" {
		t.Fatalf("Claude did not offer both edit actions: %+v", selected)
	}
	anchor := historyEditAnchor{AnchorSeq: selected.Seq, AnchorToken: selected.BranchAnchor}
	code, body = request(t, ts, "POST", base+"/revert/preview", anchor, testToken)
	var preview historyEditPreview
	if code != 200 || json.Unmarshal(body, &preview) != nil || preview.MessageCount != 4 || len(preview.Messages) != 4 ||
		preview.Messages[0].Text != selected.Text || preview.Messages[3].Text != initial.Events[5].Text || calls != 0 {
		t.Fatalf("Claude edit preview: %d %s", code, body)
	}
	req := historyEditRequest{historyEditAnchor: anchor, Token: preview.Token, Text: "/clear", RequestID: "claude-history-edit"}
	if code, body = request(t, ts, "POST", base+"/revert", req, testToken); code != 400 || calls != 0 {
		t.Fatalf("reset command reached native rewind: %d %s, native calls %d", code, body, calls)
	}
	req.Text = "replacement question"
	if code, body = request(t, ts, "POST", base+"/revert", req, testToken); code != 202 || calls != 1 {
		t.Fatalf("Claude edit confirmation: %d %s, native calls %d", code, body, calls)
	}
	select {
	case p := <-started:
		await(t, func() bool { return reflect.DeepEqual(p.sentCopy(), []string{req.Text}) })
		p.replay(req.Text)
		p.result(nil)
	case <-time.After(3 * time.Second):
		t.Fatal("replacement never started")
	}
	if code, body = request(t, ts, "GET", base+"/events?after="+strconv.FormatInt(initial.Events[5].Seq, 10), nil, testToken); code != 409 {
		t.Fatalf("another client would retain the replaced Claude history: %d %s", code, body)
	}
	got, err := st.Events(x.ID, 0)
	if err != nil || len(got) != 5 || got[0].Text != "keep question" || got[1].Text != "keep answer" ||
		got[2].Kind != "history_reset" || got[3].Text != req.Text {
		t.Fatalf("Claude replacement history: %+v, %v", got, err)
	}
}
