package agy

import (
	"bufio"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"cc-remote/internal/engine"
)

// The test binary doubles as a fake `agy acp` server.
func TestMain(m *testing.M) {
	if os.Getenv("AGY_FAKE") == "1" && len(os.Args) > 1 && os.Args[1] == "acp" {
		fakeServer()
		return
	}
	os.Exit(m.Run())
}

func fakeServer() {
	out := json.NewEncoder(os.Stdout)
	var mu sync.Mutex
	send := func(v any) { mu.Lock(); defer mu.Unlock(); _ = out.Encode(v) }
	reply := func(id json.RawMessage, result any) {
		send(map[string]any{"jsonrpc": "2.0", "id": id, "result": result})
	}
	sid := "fake-session"
	update := func(u map[string]any) {
		send(map[string]any{"jsonrpc": "2.0", "method": "session/update", "params": map[string]any{"sessionId": sid, "update": u}})
	}
	set := map[string]string{"model": "gemini-4-neon", "thought_level": "high", "mode": "default"}
	options := func() []any {
		var o []any
		for _, id := range []string{"model", "thought_level", "mode"} {
			o = append(o, map[string]any{"id": id, "currentValue": set[id]})
		}
		return o
	}
	cancelled := make(chan struct{}, 1)
	permReply := make(chan json.RawMessage, 1)
	s := bufio.NewScanner(os.Stdin)
	s.Buffer(make([]byte, 1<<20), 1<<24)
	for s.Scan() {
		var m struct {
			ID     json.RawMessage `json:"id"`
			Method string          `json:"method"`
			Params json.RawMessage `json:"params"`
			Result json.RawMessage `json:"result"`
		}
		_ = json.Unmarshal(s.Bytes(), &m)
		switch {
		case m.Method == "" && len(m.ID) > 0: // answer to our permission request
			permReply <- m.Result
		case m.Method == "initialize":
			reply(m.ID, map[string]any{"protocolVersion": 1})
		case m.Method == "session/new":
			reply(m.ID, map[string]any{"sessionId": "fake-session", "configOptions": options()})
		case m.Method == "session/list":
			reply(m.ID, map[string]any{"sessions": []any{
				map[string]any{"sessionId": "old", "cwd": "/C:/work/old", "title": "Old", "updatedAt": "2026-01-01T00:00:00Z"},
				map[string]any{"sessionId": "new", "cwd": "/home/me/new", "title": "New", "updatedAt": "2026-02-01T00:00:00Z"},
			}})
		case m.Method == "session/load" && strings.Contains(string(m.Params), `"past"`):
			sid = "past"
			chunk := func(kind, text string) {
				update(map[string]any{"sessionUpdate": kind, "content": map[string]any{"type": "text", "text": text}})
			}
			chunk("user_message_chunk", "first ")
			chunk("user_message_chunk", "question")
			chunk("agent_thought_chunk", "thinking")
			chunk("agent_message_chunk", "let me ")
			chunk("agent_message_chunk", "look")
			update(map[string]any{"sessionUpdate": "tool_call", "toolCallId": "t9", "name": "run_command", "status": "completed",
				"args": map[string]any{"CommandLine": "ls"}, "rawOutput": "plain string output",
				"content": []any{map[string]any{"type": "content", "content": map[string]any{"type": "text", "text": "a.txt"}}}})
			chunk("agent_message_chunk", "done")
			update(map[string]any{"sessionUpdate": "user_message_chunk", "content": map[string]any{"type": "resource_link", "name": "notes.md", "uri": "file:///notes.md"}})
			chunk("user_message_chunk", "second")
			reply(m.ID, map[string]any{})
		case m.Method == "session/load":
			update(map[string]any{"sessionUpdate": "agent_message_chunk", "content": map[string]any{"type": "text", "text": "REPLAYED"}})
			reply(m.ID, map[string]any{"configOptions": options()})
		case m.Method == "session/set_config_option":
			var p struct{ ConfigID, Value string }
			_ = json.Unmarshal(m.Params, &p)
			var raw map[string]string
			_ = json.Unmarshal(m.Params, &raw)
			if raw["configId"] == "model" && raw["value"] == "bogus" {
				send(map[string]any{"jsonrpc": "2.0", "id": m.ID, "error": map[string]any{"code": -32602, "message": "Unknown model"}})
				continue
			}
			set[raw["configId"]] = raw["value"]
			reply(m.ID, map[string]any{"configOptions": options()})
		case m.Method == "session/cancel":
			cancelled <- struct{}{}
		case m.Method == "session/prompt":
			var p struct {
				Prompt []struct{ Text string } `json:"prompt"`
			}
			_ = json.Unmarshal(m.Params, &p)
			go func(id json.RawMessage, text string) {
				switch text {
				case "tool":
					update(map[string]any{"sessionUpdate": "agent_message_chunk", "content": map[string]any{"type": "text", "text": "before"}})
					call := map[string]any{"toolCallId": "t1", "name": "run_command", "args": map[string]any{"CommandLine": "echo hi"}, "status": "in_progress"}
					update(merge(call, map[string]any{"sessionUpdate": "tool_call"}))
					send(map[string]any{"jsonrpc": "2.0", "id": "perm-1", "method": "session/request_permission", "params": map[string]any{"sessionId": "fake-session", "toolCall": call, "options": []any{
						map[string]any{"optionId": "allow", "kind": "allow_once"}, map[string]any{"optionId": "deny", "kind": "reject_once"}}}})
					res := <-permReply
					status, body := "completed", "hi"
					if !strings.Contains(string(res), `"allow"`) {
						status, body = "failed", "denied"
					}
					update(merge(call, map[string]any{"sessionUpdate": "tool_call_update", "status": status, "content": []any{map[string]any{"type": "content", "content": map[string]any{"type": "text", "text": body}}}}))
					update(map[string]any{"sessionUpdate": "agent_message_chunk", "content": map[string]any{"type": "text", "text": "after " + body}})
				case "ask":
					// As agy 1.6.7 sends it: the call, then the form, then the completed call.
					call := map[string]any{"toolCallId": "q-call", "name": "ask_question", "status": "in_progress", "args": map[string]any{"questions": []any{
						map[string]any{"question": `Which "color"?`, "options": []any{"red", "blue"}, "is_multi_select": false},
						map[string]any{"question": "Toppings?", "options": []any{"cheese, extra", "ham"}, "is_multi_select": true}}}}
					update(merge(call, map[string]any{"sessionUpdate": "tool_call"}))
					send(map[string]any{"jsonrpc": "2.0", "id": "ask-1", "method": "elicitation/create", "params": map[string]any{"sessionId": "fake-session", "toolCallId": "q-call", "mode": "form", "requestedSchema": map[string]any{"type": "object", "properties": map[string]any{
						"q1":       map[string]any{"type": "string", "title": `Which "color"?`, "oneOf": []any{map[string]any{"const": "1", "title": "red"}, map[string]any{"const": "2", "title": "blue"}}},
						"q1_other": map[string]any{"type": "string", "title": "Other"},
						"q2":       map[string]any{"type": "array", "title": "Toppings?", "items": map[string]any{"anyOf": []any{map[string]any{"const": "1", "title": "cheese, extra"}, map[string]any{"const": "2", "title": "ham"}}}},
						"q2_other": map[string]any{"type": "string", "title": "Other"}}}}})
					res := <-permReply
					update(merge(call, map[string]any{"sessionUpdate": "tool_call_update", "status": "completed"}))
					update(map[string]any{"sessionUpdate": "agent_message_chunk", "content": map[string]any{"type": "text", "text": string(res)}})
				case "slow":
					select {
					case <-cancelled:
						reply(id, map[string]any{"stopReason": "cancelled"})
						return
					case <-time.After(20 * time.Second):
					}
				case "title":
					update(map[string]any{"sessionUpdate": "session_info_update", "title": "  Fix the login bug "})
				case "config":
					b, _ := json.Marshal(set)
					update(map[string]any{"sessionUpdate": "agent_message_chunk", "content": map[string]any{"type": "text", "text": string(b)}})
				default:
					update(map[string]any{"sessionUpdate": "usage_update", "used": 100, "size": 1000})
					update(map[string]any{"sessionUpdate": "agent_message_chunk", "content": map[string]any{"type": "text", "text": "Hel"}})
					update(map[string]any{"sessionUpdate": "agent_message_chunk", "content": map[string]any{"type": "text", "text": "lo"}})
				}
				reply(id, map[string]any{"stopReason": "end_turn", "usage": map[string]any{"totalTokens": 7}})
			}(m.ID, p.Prompt[0].Text)
		}
	}
}

func merge(a, b map[string]any) map[string]any {
	out := map[string]any{}
	for k, v := range a {
		out[k] = v
	}
	for k, v := range b {
		out[k] = v
	}
	return out
}

type recorder struct {
	mu       sync.Mutex
	events   []engine.Event
	results  chan error
	replays  []string
	exited   chan error
	approver func(w http.ResponseWriter, body map[string]any)
}

func (r *recorder) kinds() string {
	r.mu.Lock()
	defer r.mu.Unlock()
	var k []string
	for _, e := range r.events {
		k = append(k, e.Kind)
	}
	return strings.Join(k, ",")
}

func (r *recorder) find(kind string) []engine.Event {
	r.mu.Lock()
	defer r.mu.Unlock()
	var out []engine.Event
	for _, e := range r.events {
		if e.Kind == kind {
			out = append(out, e)
		}
	}
	return out
}

func start(t *testing.T, mutate func(*engine.Options)) (*Process, *recorder, *httptest.Server) {
	t.Helper()
	t.Setenv("AGY_FAKE", "1")
	r := &recorder{results: make(chan error, 8), exited: make(chan error, 1)}
	r.approver = func(w http.ResponseWriter, _ map[string]any) {
		_ = json.NewEncoder(w).Encode(map[string]string{"decision": "allow"})
	}
	bridge := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		var body map[string]any
		_ = json.NewDecoder(req.Body).Decode(&body)
		r.approver(w, body)
	}))
	t.Cleanup(bridge.Close)
	exe, _ := os.Executable()
	o := engine.Options{Executable: exe, Cwd: t.TempDir(), BridgeURL: bridge.URL, BridgeToken: "fixture-key-not-real"}
	if mutate != nil {
		mutate(&o)
	}
	p, err := StartProcess(o, engine.ProcessHooks{
		Event:  func(e engine.Event) error { r.mu.Lock(); r.events = append(r.events, e); r.mu.Unlock(); return nil },
		Replay: func(s string) { r.mu.Lock(); r.replays = append(r.replays, s); r.mu.Unlock() },
		Result: func(err error, _ bool) { r.results <- err },
		Exit:   func(err error) { r.exited <- err },
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(p.Close)
	return p, r, bridge
}

func (r *recorder) turn(t *testing.T, p *Process, text string) error {
	t.Helper()
	if err := p.Send(text); err != nil {
		t.Fatal(err)
	}
	select {
	case err := <-r.results:
		return err
	case <-time.After(15 * time.Second):
		t.Fatal("turn did not finish")
	}
	return nil
}

func TestStreamsAssistantTextAndReportsSession(t *testing.T) {
	p, r, _ := start(t, nil)
	if err := r.turn(t, p, "hi"); err != nil {
		t.Fatal(err)
	}
	if got := r.kinds(); got != "session,status,status,assistant_delta,assistant_delta,assistant,result" {
		t.Fatalf("kinds %s", got)
	}
	session := r.find("session")[0]
	if !strings.Contains(string(session.Payload), `"session_id":"fake-session"`) || !strings.Contains(string(session.Payload), `"provider":"agy"`) {
		t.Fatalf("session %s", session.Payload)
	}
	if a := r.find("assistant")[0]; a.Text != "Hello" {
		t.Fatalf("assistant %q", a.Text)
	}
	if u := r.find("status")[0]; !strings.Contains(string(u.Payload), `"totalTokens":100`) && !strings.Contains(string(r.find("status")[1].Payload), `"totalTokens":100`) {
		t.Fatalf("usage not reported: %s", u.Payload)
	}
	if len(r.replays) != 1 || r.replays[0] != "hi" {
		t.Fatalf("replays %v", r.replays)
	}
}

func TestToolCallApprovedThroughBridge(t *testing.T) {
	p, r, _ := start(t, nil)
	var asked map[string]any
	r.approver = func(w http.ResponseWriter, body map[string]any) {
		asked = body
		_ = json.NewEncoder(w).Encode(map[string]string{"decision": "allow"})
	}
	if err := r.turn(t, p, "tool"); err != nil {
		t.Fatal(err)
	}
	if asked["toolName"] != "Bash" || asked["kind"] != "approval" || fmt.Sprint(asked["input"]) != "map[command:echo hi]" {
		t.Fatalf("bridge saw %v", asked)
	}
	// Text before the tool is its own message, and the tool is announced once.
	if got := r.kinds(); !strings.Contains(got, "assistant_delta,assistant,tool,tool_result,assistant_delta,assistant,result") {
		t.Fatalf("kinds %s", got)
	}
	if res := r.find("tool_result")[0]; res.Text != "hi" || !strings.Contains(string(res.Payload), `"is_error":false`) {
		t.Fatalf("result %s", res.Payload)
	}
	if tool := r.find("tool")[0]; !strings.Contains(string(tool.Payload), `"name":"Bash"`) {
		t.Fatalf("tool %s", tool.Payload)
	}
}

func TestDeniedAndFailedBridgeBothRefuse(t *testing.T) {
	for name, approve := range map[string]func(http.ResponseWriter, map[string]any){
		"deny": func(w http.ResponseWriter, _ map[string]any) {
			_ = json.NewEncoder(w).Encode(map[string]string{"decision": "deny"})
		},
		"broken": func(w http.ResponseWriter, _ map[string]any) { http.Error(w, "boom", 500) },
	} {
		t.Run(name, func(t *testing.T) {
			p, r, _ := start(t, nil)
			r.approver = approve
			if err := r.turn(t, p, "tool"); err != nil {
				t.Fatal(err)
			}
			if res := r.find("tool_result")[0]; res.Text != "denied" || !strings.Contains(string(res.Payload), `"is_error":true`) {
				t.Fatalf("expected a refusal, got %s", res.Payload)
			}
		})
	}
}

func TestInterruptCancelsRunningTurn(t *testing.T) {
	p, r, _ := start(t, nil)
	if err := p.Send("slow"); err != nil {
		t.Fatal(err)
	}
	time.Sleep(500 * time.Millisecond)
	if err := p.Interrupt(); err != nil {
		t.Fatal(err)
	}
	select {
	case err := <-r.results:
		if err == nil || !strings.Contains(err.Error(), "cancelled") {
			t.Fatalf("err %v", err)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("interrupt did not end the turn")
	}
	// The process stays usable.
	if err := r.turn(t, p, "hi"); err != nil {
		t.Fatal(err)
	}
}

func TestInterruptRightAfterSendStillCancels(t *testing.T) {
	p, r, _ := start(t, nil)
	if err := p.Send("slow"); err != nil {
		t.Fatal(err)
	}
	if err := p.Interrupt(); err != nil { // may run before the prompt is on the wire
		t.Fatal(err)
	}
	select {
	case err := <-r.results:
		if err == nil {
			t.Fatal("turn finished normally despite the interrupt")
		}
	case <-time.After(10 * time.Second):
		t.Fatal("interrupt before the prompt was lost")
	}
}

func TestSettingsAppliedAtStartAndRestoredWhenCleared(t *testing.T) {
	p, r, _ := start(t, func(o *engine.Options) { o.Model, o.PermissionMode = "gemini-4-carbon-low", "plan" })
	if err := r.turn(t, p, "config"); err != nil {
		t.Fatal(err)
	}
	if got := r.find("assistant")[0].Text; got != `{"mode":"plan","model":"gemini-4-carbon","thought_level":"low"}` {
		t.Fatalf("settings %s", got)
	}
	p.Configure("", "") // inherit: back to what agy started with
	if err := r.turn(t, p, "config"); err != nil {
		t.Fatal(err)
	}
	if got := r.find("assistant")[1].Text; !strings.Contains(got, `"model":"gemini-4-neon"`) || !strings.Contains(got, `"thought_level":"high"`) {
		t.Fatalf("not restored: %s", got)
	}
}

func TestUnknownModelFailsTheTurnNotTheProcess(t *testing.T) {
	p, r, _ := start(t, nil)
	p.Configure("bogus", "")
	if err := r.turn(t, p, "hi"); err == nil || !strings.Contains(err.Error(), "Unknown model") {
		t.Fatalf("err %v", err)
	}
	p.Configure("", "")
	if err := r.turn(t, p, "hi"); err != nil {
		t.Fatalf("process should recover: %v", err)
	}
}

func TestResumeLoadsWithoutReplayingHistory(t *testing.T) {
	p, r, _ := start(t, func(o *engine.Options) { o.Resume, o.SessionID = true, "fake-session" })
	if err := r.turn(t, p, "hi"); err != nil {
		t.Fatal(err)
	}
	for _, e := range r.find("assistant_delta") {
		if e.Text == "REPLAYED" {
			t.Fatal("history replayed by session/load was stored as new output")
		}
	}
}

func TestRejectsBadOptions(t *testing.T) {
	if _, err := StartProcess(engine.Options{PermissionMode: "bypassPermissions"}, engine.ProcessHooks{}); err == nil {
		t.Fatal("unknown permission mode accepted")
	}
	if _, err := StartProcess(engine.Options{Resume: true}, engine.ProcessHooks{}); err == nil {
		t.Fatal("resume without id accepted")
	}
	if _, err := StartProcess(engine.Options{}, engine.ProcessHooks{}); err == nil {
		t.Fatal("missing bridge accepted")
	}
}

func TestExitIsReported(t *testing.T) {
	p, r, _ := start(t, nil)
	p.rpc.close()
	select {
	case <-p.Done():
	case <-time.After(10 * time.Second):
		t.Fatal("Done not closed")
	}
	if err := p.Send("hi"); err == nil {
		t.Fatal("Send on a closed process succeeded")
	}
	_ = r
}

func TestSplitModel(t *testing.T) {
	for _, c := range []struct{ in, effort, model, out string }{
		{"gemini-4-neon-high", "", "gemini-4-neon", "high"},
		{"gemini-4-neon-xhigh", "", "gemini-4-neon", "xhigh"},
		{"gemini-4-neon-high", "low", "gemini-4-neon", "low"},
		{"claude-opus-5-5", "", "claude-opus-5-5", ""},
		{"", "", "", ""},
	} {
		if m, e := splitModel(c.in, c.effort); m != c.model || e != c.out {
			t.Errorf("splitModel(%q,%q) = %q,%q", c.in, c.effort, m, e)
		}
	}
}

func TestApprovalShowsEveryArgumentTheToolWillUse(t *testing.T) {
	name, in, ok := toolInput("run_command", map[string]any{"CommandLine": "ls", "Cwd": "/work"})
	if !ok || name != "Bash" || in["command"] != "ls" || in["cwd"] != "/work" {
		t.Fatalf("mapped: %s %v %v", name, in, ok)
	}
	// An argument the adapter does not know must not be hidden behind a
	// friendly command line: show the call unmapped, with all of it.
	name, in, ok = toolInput("run_command", map[string]any{"CommandLine": "ls", "RunAs": "root"})
	if !ok || name != "run_command" || in["RunAs"] != "root" || in["CommandLine"] != "ls" {
		t.Fatalf("unknown arg: %s %v %v", name, in, ok)
	}
	name, in, ok = toolInput("write_file", map[string]any{"Path": "a.txt", "Content": "x", "Overwrite": true, "Mode": "0777"})
	if !ok || name != "write_file" || in["Mode"] != "0777" {
		t.Fatalf("unknown write arg: %s %v %v", name, in, ok)
	}
	for _, bad := range []map[string]any{nil, {}, {"CommandLine": 5}, {"CommandLine": ""}} {
		if _, _, ok := toolInput("run_command", bad); ok {
			t.Fatalf("approvable without a command line: %v", bad)
		}
	}
	if _, _, ok := toolInput("write_file", map[string]any{"Path": "a.txt", "Content": ""}); !ok {
		t.Fatal("writing an empty file is a valid call")
	}
	if name, _, ok := toolInput("browser_click_element", map[string]any{"x": 1}); !ok || name != "browser_click_element" {
		t.Fatal("unmapped tools keep their name")
	}
}

func TestSessionInfoUpdateReportsTitle(t *testing.T) {
	p, r, _ := start(t, nil)
	if err := r.turn(t, p, "title"); err != nil {
		t.Fatal(err)
	}
	titles := r.find("title")
	if len(titles) != 1 || titles[0].Text != "Fix the login bug" {
		t.Fatalf("titles %+v", titles)
	}
}

func TestQuestionsAreAskedThroughTheBridge(t *testing.T) {
	for name, c := range map[string]struct {
		answer      map[string]any
		reply, text string
		declined    bool
	}{
		"options": {map[string]any{"decision": "allow", "answers": map[string]string{`Which "color"?`: "blue", "Toppings?": "cheese, extra, ham"}},
			`{"action":"accept","content":{"q1":"2","q2":["1","2"]}}`, `"Which \"color\"?"="blue", "Toppings?"="cheese, extra, ham"`, false},
		"typed": {map[string]any{"decision": "allow", "answers": map[string]string{`Which "color"?`: "green"}},
			`{"action":"accept","content":{"q1_other":"green"}}`, `"Which \"color\"?"="green"`, false},
		"chat":    {map[string]any{"decision": "deny", "message": "why?"}, `{"action":"accept","content":{"q1_other":"why?"}}`, "why?", true},
		"decline": {map[string]any{"decision": "deny"}, `{"action":"decline"}`, "", true},
	} {
		t.Run(name, func(t *testing.T) {
			p, r, _ := start(t, nil)
			var asked []byte
			r.approver = func(w http.ResponseWriter, body map[string]any) {
				asked, _ = json.Marshal(body)
				_ = json.NewEncoder(w).Encode(c.answer)
			}
			if err := r.turn(t, p, "ask"); err != nil {
				t.Fatal(err)
			}
			const input = `{"questions":[{"multiSelect":false,"options":[{"label":"red"},{"label":"blue"}],"question":"Which \"color\"?"},{"multiSelect":true,"options":[{"label":"cheese, extra"},{"label":"ham"}],"question":"Toppings?"}]}`
			if want := `{"input":` + input + `,"kind":"question","toolName":"AskUserQuestion"}`; string(asked) != want {
				t.Fatalf("bridge saw %s", asked)
			}
			var tool struct {
				Name  string          `json:"name"`
				Input json.RawMessage `json:"input"`
			}
			if err := json.Unmarshal(r.find("tool")[0].Payload, &tool); err != nil || tool.Name != "AskUserQuestion" || string(tool.Input) != input {
				t.Fatalf("tool %s", r.find("tool")[0].Payload)
			}
			if got := r.find("assistant")[0].Text; got != c.reply {
				t.Fatalf("agy got %s", got)
			}
			res := r.find("tool_result")[0]
			if res.Text != c.text || strings.Contains(string(res.Payload), `"is_error":true`) != c.declined {
				t.Fatalf("result %q %s", res.Text, res.Payload)
			}
		})
	}
}
