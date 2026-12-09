package server

import (
	"cc-remote/internal/engine"
	"cc-remote/internal/claude"
	"encoding/json"
	"strings"
	"testing"

	"cc-remote/internal/store"
)

func TestBuildHandoffKeepsLatestRoundsAndSummarisesTools(t *testing.T) {
	ev := func(kind, text, payload string) store.Event {
		return store.Event{Kind: kind, Text: text, Payload: json.RawMessage(payload)}
	}
	events := []store.Event{
		ev("user", "old question", "null"),
		ev("assistant", "old answer", "null"),
		ev("user", "run the tests", "null"),
		ev("tool", "", `{"id":"t1","name":"Bash","input":{"command":"go test ./..."}}`),
		ev("tool_result", "boom", `{"tool_use_id":"t1","is_error":true}`),
		ev("assistant", "tests fail", "null"),
	}
	out := buildHandoff("demo", "claude", "/work", events, 1)
	for _, want := range []string{"Claude Code", "run the tests", "[工具] Bash：go test ./...（失败）", "tests fail", "更早的 1 轮"} {
		if !strings.Contains(out, want) {
			t.Fatalf("missing %q in:\n%s", want, out)
		}
	}
	if strings.Contains(out, "old question") {
		t.Fatal("rounds limit ignored")
	}
	long := []store.Event{ev("user", strings.Repeat("字", 100000), "null")}
	if got := buildHandoff("demo", "codex", "/work", long, 5); len(got) > handoffTotalLimit+200 {
		t.Fatalf("summary not bounded: %d", len(got))
	}
}

func TestConvertSessionRejectsInvalidRequests(t *testing.T) {
	_, ts, st := setup(t, nil)
	src := createSession(t, ts)
	if _, err := st.AppendAt(src.ID, "user", "fix the bug", nil, "2026-01-01T00:00:00Z"); err != nil {
		t.Fatal(err)
	}
	code, b := request(t, ts, "POST", "/api/sessions/"+src.ID+"/convert", map[string]any{"provider": "claude"}, testToken)
	if code != 400 {
		t.Fatalf("same engine %d %s", code, b)
	}
	code, b = request(t, ts, "POST", "/api/sessions/"+src.ID+"/convert", map[string]any{"provider": "gemini"}, testToken)
	if code != 400 {
		t.Fatalf("unknown engine %d %s", code, b)
	}
	code, b = request(t, ts, "POST", "/api/sessions/"+src.ID+"/convert", map[string]any{"provider": "codex", "rounds": 999}, testToken)
	if code != 400 {
		t.Fatalf("rounds %d %s", code, b)
	}
	if got, _ := st.Get(src.ID); got.Title != src.Title {
		t.Fatal("source changed")
	}
}

func TestHandoffRidesWithFirstMessageOnly(t *testing.T) {
	s, ts, st := setup(t, nil)
	procs := make(chan *fakeProc, 2)
	s.startProcess = func(o claude.Options, h claude.ProcessHooks) (engine.Process, error) {
		p := &fakeProc{hooks: h, done: make(chan struct{})}
		procs <- p
		return p, nil
	}
	x := createSession(t, ts)
	if err := st.SetHandoff(x.ID, "HANDOFF-CONTEXT"); err != nil {
		t.Fatal(err)
	}
	send := func(text string) {
		t.Helper()
		if code, b := request(t, ts, "POST", "/api/sessions/"+x.ID+"/messages", map[string]string{"text": text}, testToken); code != 202 {
			t.Fatalf("send %d %s", code, b)
		}
	}
	send("hello there")
	p := <-procs
	await(t, func() bool { p.mu.Lock(); defer p.mu.Unlock(); return len(p.sent) == 1 })
	p.mu.Lock()
	first := p.sent[0]
	p.mu.Unlock()
	if !strings.HasPrefix(first, "HANDOFF-CONTEXT") || !strings.HasSuffix(first, "hello there") {
		t.Fatalf("first prompt %q", first)
	}
	if st.Handoff(x.ID) != "" {
		t.Fatal("handoff not cleared after the first message")
	}
	events, _ := st.Events(x.ID, 0)
	for _, e := range events {
		if strings.Contains(e.Text, "HANDOFF-CONTEXT") {
			t.Fatalf("handoff leaked into the conversation: %q", e.Text)
		}
	}
}
