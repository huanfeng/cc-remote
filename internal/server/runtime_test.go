package server

import (
	"bufio"
	"cc-remote/internal/engine"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"cc-remote/internal/claude"
	"cc-remote/internal/store"
)

// Exercise the actual stream reader and server queue together: the CLI merges
// two messages and acknowledges them using content blocks before tool output.
func fakeReplayProcess() {
	in := bufio.NewScanner(os.Stdin)
	out := json.NewEncoder(os.Stdout)
	var messages []string
	batchSize := 2
	for in.Scan() {
		var msg struct {
			Message struct {
				Content string `json:"content"`
			} `json:"message"`
		}
		if json.Unmarshal(in.Bytes(), &msg) != nil {
			continue
		}
		messages = append(messages, msg.Message.Content)
		if len(messages) != batchSize {
			continue
		}
		_ = out.Encode(map[string]any{"type": "user", "isReplay": true, "message": map[string]any{"content": []any{map[string]any{"type": "text", "text": strings.Join(messages, "\n")}}}})
		_ = out.Encode(map[string]any{"type": "assistant", "message": map[string]any{"content": []any{map[string]any{"type": "tool_use", "id": "read-image", "name": "Read", "input": map[string]any{"file_path": "image.png"}}}}})
		_ = out.Encode(map[string]any{"type": "result", "subtype": "success", "result": "done"})
		// This marker is read after Result returns, so assertions do not race
		// the server's completion callback.
		_ = out.Encode(map[string]any{"type": "system", "subtype": "replay_test_done"})
		messages, batchSize = nil, 1
	}
}

func TestMergedBlockReplayClearsQueue(t *testing.T) {
	t.Setenv("CC_REMOTE_FAKE_REPLAY", "1")
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	s, ts, st := setup(t, nil)
	s.startProcess = func(o claude.Options, h claude.ProcessHooks) (engine.Process, error) {
		o.Executable, o.HostExecutable = exe, exe
		return claude.StartProcess(o, h)
	}
	x := createSession(t, ts)
	for _, text := range []string{"fix the card", "fix the card corners with image.png"} {
		if code, b := request(t, ts, "POST", "/api/sessions/"+x.ID+"/messages", map[string]string{"text": text}, testToken); code != 202 {
			t.Fatalf("send: %d %s", code, b)
		}
	}
	await(t, func() bool {
		events, _ := st.Events(x.ID, 0)
		for _, e := range events {
			if e.Kind == "status" && e.Text == "replay_test_done" {
				return true
			}
		}
		return false
	})
	code, b := request(t, ts, "GET", "/api/sessions", nil, testToken)
	var sessions []store.Session
	if code != 200 || json.Unmarshal(b, &sessions) != nil {
		t.Fatalf("sessions: %d %s", code, b)
	}
	for _, y := range sessions {
		if y.ID == x.ID && (len(y.Queued) != 0 || y.Status != "completed") {
			t.Fatalf("processed message still waiting: status=%s queue=%+v", y.Status, y.Queued)
		}
	}
	if got := strings.Join(userTexts(st, x.ID), "|"); got != "fix the card|fix the card corners with image.png" {
		t.Fatalf("messages must be recorded once: %q", got)
	}
	if code, b := request(t, ts, "POST", "/api/sessions/"+x.ID+"/messages", map[string]string{"text": "next turn"}, testToken); code != 202 {
		t.Fatalf("next send: %d %s", code, b)
	}
	await(t, func() bool {
		y, _ := st.Get(x.ID)
		return len(userTexts(st, x.ID)) == 3 && y.Status == "completed"
	})
	code, b = request(t, ts, "GET", "/api/sessions", nil, testToken)
	if code != 200 || strings.Contains(string(b), `"queued"`) {
		t.Fatalf("queue reappeared on the next turn: %d %s", code, b)
	}
}

// TestIdleProcessIsReaped: an idle session process exits after the idle
// timeout and the next message starts a new one that resumes the conversation.
func TestIdleProcessIsReaped(t *testing.T) {
	starts := make(chan claude.Options, 4)
	s, ts, st := setup(t, nil)
	s.mu.Lock()
	s.idleTimeout = 50 * time.Millisecond
	s.mu.Unlock()
	stop := make(chan struct{})
	t.Cleanup(func() { close(stop) })
	go s.reapIdle(stop, 20*time.Millisecond)
	run := func(_ context.Context, o claude.Options, emit func(claude.Event) error) error {
		return emit(claude.Event{Kind: "result", Text: "ok"})
	}
	inner := runnerStarter(run)
	s.startProcess = func(o claude.Options, h claude.ProcessHooks) (engine.Process, error) {
		starts <- o
		return inner(o, h)
	}
	x := createSession(t, ts)
	if code, b := request(t, ts, "POST", "/api/sessions/"+x.ID+"/messages", map[string]string{"text": "one"}, testToken); code != 202 {
		t.Fatalf("send %d %s", code, b)
	}
	await(t, func() bool { y, _ := st.Get(x.ID); return y.Status == "completed" })
	await(t, func() bool { s.mu.Lock(); defer s.mu.Unlock(); return s.procs[x.ID] == nil })
	if code, b := request(t, ts, "POST", "/api/sessions/"+x.ID+"/messages", map[string]string{"text": "two"}, testToken); code != 202 {
		t.Fatalf("send %d %s", code, b)
	}
	<-starts
	select {
	case o := <-starts:
		if !o.Resume {
			t.Fatal("restarted process did not resume")
		}
	case <-time.After(3 * time.Second):
		t.Fatal("no new process after reaping")
	}
	await(t, func() bool { y, _ := st.Get(x.ID); return y.Status == "completed" })
}

// fakeProc is a scripted Claude process: the test ends turns with finish.
type fakeProc struct {
	hooks  claude.ProcessHooks
	mu     sync.Mutex
	sent   []string
	now    []string        // the messages written through SendNow (also in sent)
	stops  int             // how often the turn was asked to stop
	tasks  map[string]bool // tasks this process tracks as running
	closed bool
	done   chan struct{}
}

func (p *fakeProc) Send(text string) error {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.sent = append(p.sent, text)
	return nil
}

func (p *fakeProc) SendNow(text string) error {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.sent = append(p.sent, text)
	p.now = append(p.now, text)
	return nil
}

func (p *fakeProc) stopCount() int {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.stops
}

func (p *fakeProc) nowCopy() []string {
	p.mu.Lock()
	defer p.mu.Unlock()
	return append([]string(nil), p.now...)
}
func (p *fakeProc) Interrupt() error { // counted, but the turn goes on: it ends when the test says so
	p.mu.Lock()
	defer p.mu.Unlock()
	p.stops++
	return nil
}
func (p *fakeProc) BackgroundTasks() int { return 0 }
func (p *fakeProc) HasTask(id string) bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.tasks[id]
}
func (p *fakeProc) Done() <-chan struct{} { return p.done }
func (p *fakeProc) Close() {
	p.mu.Lock()
	if p.closed {
		p.mu.Unlock()
		return
	}
	p.closed = true
	p.mu.Unlock()
	close(p.done)
	p.hooks.Exit(nil)
}

// replay, output and result play Claude's side of a turn.
func (p *fakeProc) replay(content string) { p.hooks.Replay(content) }
func (p *fakeProc) result(err error)      { p.hooks.Result(err, false) }
func (p *fakeProc) output(kind string)    { _ = p.hooks.Event(claude.Event{Kind: kind, Text: kind}) }

func (p *fakeProc) sentCopy() []string {
	p.mu.Lock()
	defer p.mu.Unlock()
	return append([]string(nil), p.sent...)
}

func withFakeProc(t *testing.T) (*Server, *httptest.Server, *store.Store, chan *fakeProc) {
	t.Helper()
	s, ts, st := setup(t, nil)
	procs := make(chan *fakeProc, 4)
	s.startProcess = func(o claude.Options, h claude.ProcessHooks) (engine.Process, error) {
		p := &fakeProc{hooks: h, done: make(chan struct{})}
		procs <- p
		return p, nil
	}
	return s, ts, st, procs
}

func userTexts(st *store.Store, id string) []string {
	events, _ := st.Events(id, 0)
	var users []string
	for _, e := range events {
		if e.Kind == "user" {
			users = append(users, e.Text)
		}
	}
	return users
}

// Messages go straight to Claude, which queues and merges them; each enters
// the history when Claude echoes it, and the session stays busy until no sent
// message is left unechoed.
func TestMessagesUseClaudeQueue(t *testing.T) {
	_, ts, st, procs := withFakeProc(t)
	x := createSession(t, ts)
	for _, text := range []string{"one", "two", "three"} {
		if code, b := request(t, ts, "POST", "/api/sessions/"+x.ID+"/messages", map[string]string{"text": text}, testToken); code != 202 {
			t.Fatalf("send %s: %d %s", text, code, b)
		}
	}
	p := <-procs
	await(t, func() bool { return strings.Join(p.sentCopy(), ",") == "one,two,three" })
	p.replay("one")
	p.output("assistant")
	code, b := request(t, ts, "GET", "/api/sessions", nil, testToken)
	if code != 200 || !strings.Contains(string(b), `"queued":[{"text":"two"},{"text":"three"}]`) {
		t.Fatalf("queued listing %d %s", code, b)
	}
	p.result(nil)
	if y, _ := st.Get(x.ID); y.Status != "running" {
		t.Fatalf("status with unechoed messages: %s", y.Status)
	}
	p.replay("two\nthree") // Claude merged the queued messages
	p.output("assistant")
	p.result(nil)
	await(t, func() bool { y, _ := st.Get(x.ID); return y.Status == "completed" })
	if got := strings.Join(userTexts(st, x.ID), ","); got != "one,two,three" {
		t.Fatalf("history %s", got)
	}
}

// A slash command is echoed after its output; it is recorded before it.
func TestSlashCommandRecordedBeforeItsOutput(t *testing.T) {
	_, ts, st, procs := withFakeProc(t)
	x := createSession(t, ts)
	_ = st.SetResume(x.ID)
	request(t, ts, "POST", "/api/sessions/"+x.ID+"/messages", map[string]string{"text": "/compact"}, testToken)
	p := <-procs
	await(t, func() bool { return len(p.sentCopy()) == 1 })
	p.output("compact")
	p.replay("/compact")
	p.result(nil)
	await(t, func() bool { y, _ := st.Get(x.ID); return y.Status == "completed" })
	events, _ := st.Events(x.ID, 0)
	var kinds []string
	for _, e := range events {
		if e.Kind == "user" || e.Kind == "compact" {
			kinds = append(kinds, e.Kind)
		}
	}
	if strings.Join(kinds, ",") != "user,compact" {
		t.Fatalf("order %v", kinds)
	}
}

// Output without a message of ours is a turn Claude started; it keeps the
// session busy until its result.
func TestSelfStartedTurnKeepsSessionBusy(t *testing.T) {
	_, ts, st, procs := withFakeProc(t)
	x := createSession(t, ts)
	request(t, ts, "POST", "/api/sessions/"+x.ID+"/messages", map[string]string{"text": "start"}, testToken)
	p := <-procs
	await(t, func() bool { return len(p.sentCopy()) == 1 })
	p.replay("start")
	p.result(nil)
	await(t, func() bool { y, _ := st.Get(x.ID); return y.Status == "completed" })
	p.output("assistant")
	await(t, func() bool { y, _ := st.Get(x.ID); return y.Status == "running" })
	p.result(nil)
	await(t, func() bool { y, _ := st.Get(x.ID); return y.Status == "completed" })
}

// A second stop ends a turn that ignores the interrupt; the next message
// starts a new process.
func TestSecondStopEndsTheProcess(t *testing.T) {
	_, ts, st, procs := withFakeProc(t)
	x := createSession(t, ts)
	request(t, ts, "POST", "/api/sessions/"+x.ID+"/messages", map[string]string{"text": "hang"}, testToken)
	p := <-procs
	await(t, func() bool { return len(p.sentCopy()) == 1 })
	p.replay("hang")
	for i := 0; i < 2; i++ {
		if code, _ := request(t, ts, "POST", "/api/sessions/"+x.ID+"/stop", nil, testToken); code != 200 {
			t.Fatalf("stop %d: %d", i, code)
		}
	}
	await(t, func() bool { y, _ := st.Get(x.ID); return y.Status == "interrupted" })
	request(t, ts, "POST", "/api/sessions/"+x.ID+"/messages", map[string]string{"text": "again"}, testToken)
	select {
	case next := <-procs:
		await(t, func() bool { return len(next.sentCopy()) == 1 })
	case <-time.After(3 * time.Second):
		t.Fatal("no new process after the second stop")
	}
}

// An approval request between turns (a background agent) keeps the session
// busy instead of being refused.
func TestBridgeRequestWhileIdle(t *testing.T) {
	s, ts, st, procs := withFakeProc(t)
	x := createSession(t, ts)
	request(t, ts, "POST", "/api/sessions/"+x.ID+"/messages", map[string]string{"text": "start agent"}, testToken)
	p := <-procs
	await(t, func() bool { return len(p.sentCopy()) == 1 })
	p.replay("start agent")
	p.result(nil)
	await(t, func() bool { y, _ := st.Get(x.ID); return y.Status == "completed" })
	s.mu.Lock()
	token := s.procs[x.ID].token
	s.mu.Unlock()
	got := make(chan int, 1)
	go func() {
		req, _ := http.NewRequest("POST", ts.URL+"/api/bridge/request", strings.NewReader(`{"kind":"approval","toolName":"Write","input":{}}`))
		req.Header.Set("Authorization", "Bearer "+token)
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			got <- 0
			return
		}
		resp.Body.Close()
		got <- resp.StatusCode
	}()
	var pending []store.Interaction
	await(t, func() bool { pending, _ = st.Pending(x.ID); return len(pending) == 1 })
	if y, _ := st.Get(x.ID); y.Status != "waiting" {
		t.Fatalf("status during idle approval: %s", y.Status)
	}
	request(t, ts, "POST", "/api/requests/"+pending[0].ID, map[string]string{"decision": "allow"}, testToken)
	if code := <-got; code != 200 {
		t.Fatalf("bridge answered %d", code)
	}
	await(t, func() bool { y, _ := st.Get(x.ID); return y.Status == "completed" })
}

// A background agent's output after its turn ended belongs to the Agent call:
// it is recorded but does not make the session busy again.
func TestSubagentOutputDoesNotStartATurn(t *testing.T) {
	_, ts, st, procs := withFakeProc(t)
	x := createSession(t, ts)
	request(t, ts, "POST", "/api/sessions/"+x.ID+"/messages", map[string]string{"text": "start agent"}, testToken)
	p := <-procs
	await(t, func() bool { return len(p.sentCopy()) == 1 })
	p.replay("start agent")
	p.result(nil)
	await(t, func() bool { y, _ := st.Get(x.ID); return y.Status == "completed" })
	if err := p.hooks.Event(claude.Event{Kind: "tool", Payload: []byte(`{"parent_tool_use_id":"toolu_A","id":"t1","name":"Glob"}`), Parent: "toolu_A"}); err != nil {
		t.Fatal(err)
	}
	events, _ := st.Events(x.ID, 0)
	if last := events[len(events)-1]; last.Kind != "tool" {
		t.Fatalf("subagent event not recorded: %+v", last)
	}
	if y, _ := st.Get(x.ID); y.Status != "completed" {
		t.Fatalf("subagent output made the session %s", y.Status)
	}
}

// A running task counts as running only while the session's current process
// tracks it; one left by an earlier process reports as interrupted.
func TestTasksRunOnlyInTheirProcess(t *testing.T) {
	_, ts, st, procs := withFakeProc(t)
	x := createSession(t, ts)
	request(t, ts, "POST", "/api/sessions/"+x.ID+"/messages", map[string]string{"text": "go"}, testToken)
	p := <-procs
	await(t, func() bool { return len(p.sentCopy()) == 1 })
	for _, id := range []string{"old", "live"} {
		_, _ = st.Append(x.ID, "status", "task_started", []byte(`{"type":"system","subtype":"task_started","task_id":"`+id+`","description":"`+id+`"}`))
	}
	p.mu.Lock()
	p.tasks = map[string]bool{"live": true}
	p.mu.Unlock()
	code, b := request(t, ts, "GET", "/api/sessions/"+x.ID+"/tasks", nil, testToken)
	var tasks []taskInfo
	if code != 200 || json.Unmarshal(b, &tasks) != nil || len(tasks) != 2 {
		t.Fatalf("%d %s", code, b)
	}
	if tasks[0].Status != "interrupted" || tasks[1].Status != "running" {
		t.Fatalf("old %s, live %s", tasks[0].Status, tasks[1].Status)
	}
}
