package server

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"cc-remote/internal/store"

	"github.com/coder/websocket"
	"golang.org/x/term"
)

// The server test binary doubles as a fake interactive Claude Code for
// terminal sessions (CC_REMOTE_FAKE_TERMINAL=1): in raw mode it answers each
// pasted message by writing a transcript turn and calling the hooks, logs
// Esc / Ctrl+C, and echoes other keys to the screen.
func TestMain(m *testing.M) {
	if os.Getenv("CC_REMOTE_FAKE_REPLAY") == "1" {
		fakeReplayProcess()
		return
	}
	if os.Getenv("CC_REMOTE_FAKE_TERMINAL") == "1" {
		if len(os.Args) == 2 && os.Args[1] == "--version" {
			fmt.Println("2.1.336 (Claude Code)")
			return
		}
		fakeTerminal()
		return
	}
	if os.Getenv("FAKE_CODEX_TERMINAL") == "1" {
		fakeCodexTerminal()
		return
	}
	if os.Getenv("FAKE_CODEX_ACCOUNT") != "" {
		fakeCodexAccount()
		return
	}
	if os.Getenv("FAKE_CODEX_MODEL_HOST") != "" {
		fakeCodexModelCatalog()
		return
	}
	os.Exit(m.Run())
}

func fakeTerminal() {
	if old, err := term.MakeRaw(int(os.Stdin.Fd())); err == nil {
		defer term.Restore(int(os.Stdin.Fd()), old)
	}
	id := ""
	for i, a := range os.Args {
		if (a == "--session-id" || a == "--resume") && i+1 < len(os.Args) {
			id = os.Args[i+1]
		}
	}
	dir := filepath.Join(os.Getenv("CLAUDE_CONFIG_DIR"), "projects", "fake")
	_ = os.MkdirAll(dir, 0o700)
	_ = os.WriteFile(filepath.Join(os.Getenv("CLAUDE_CONFIG_DIR"), "args.log"), []byte(strings.Join(os.Args[1:], " ")), 0o600)
	for _, a := range os.Args {
		if _, err := os.Stat(filepath.Join(dir, id+".jsonl")); a == "--resume" && err != nil {
			os.Stdout.WriteString("No conversation found\r\n") // as Claude Code does
			return
		}
	}
	logKey := func(k string) {
		f, _ := os.OpenFile(filepath.Join(os.Getenv("CLAUDE_CONFIG_DIR"), "keys.log"), os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o600)
		fmt.Fprintln(f, k)
		f.Close()
	}
	hook := func(event string, extra map[string]string) {
		raw, err := os.ReadFile(os.Getenv("CC_REMOTE_TERMINAL_FILE"))
		if err != nil {
			return
		}
		var cfg struct{ Host, Token, Session string }
		_ = json.Unmarshal(raw, &cfg)
		body := map[string]string{"hook_event_name": event, "session_id": id}
		for k, v := range extra {
			body[k] = v
		}
		b, _ := json.Marshal(body)
		req, _ := http.NewRequest("POST", cfg.Host+"/api/terminals/"+cfg.Session+"/hook", bytes.NewReader(b))
		req.Header.Set("Authorization", "Bearer "+cfg.Token)
		if resp, err := (&http.Client{Timeout: 5 * time.Second}).Do(req); err == nil {
			resp.Body.Close()
		}
	}
	// Claude Code records a long paste wrapped in tags (CC_REMOTE_FAKE_WRAP_PASTE=1).
	wrap := func(text string) string {
		if os.Getenv("CC_REMOTE_FAKE_WRAP_PASTE") != "1" {
			return text
		}
		return "\n\n<pasted_content id=\"3dad\">\n" + text + "\n</pasted_content id=\"3dad\">\n"
	}
	turn := func(text string) {
		f, _ := os.OpenFile(filepath.Join(dir, id+".jsonl"), os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o600)
		user, _ := json.Marshal(map[string]any{"type": "user", "message": map[string]any{"content": wrap(text)}})
		reply, _ := json.Marshal(map[string]any{"type": "assistant", "message": map[string]any{"content": []any{map[string]any{"type": "text", "text": "echo: " + text}}}})
		f.Write(append(append(user, '\n'), append(reply, '\n')...))
		f.Close()
	}
	modelRecord := func(record map[string]any) {
		record["timestamp"] = time.Now().UTC().Format(time.RFC3339Nano)
		line, _ := json.Marshal(record)
		f, _ := os.OpenFile(filepath.Join(dir, id+".jsonl"), os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o600)
		if f != nil {
			_, _ = f.Write(append(line, '\n'))
			_ = f.Close()
		}
	}
	modelErrorRecord := func() {
		modelRecord(map[string]any{"type": "assistant", "isApiErrorMessage": true, "error": "invalid_request", "message": map[string]any{"content": []any{map[string]any{"type": "text", "text": terminalModelErrorMessage}}}})
	}
	// The input box as Claude Code draws it: a "❯" row between two rules.
	rule := strings.Repeat("─", 40)
	box := func(text string) {
		os.Stdout.WriteString("\x1b[3;1H\x1b[K❯ " + strings.ReplaceAll(text, "\n", " "))
	}
	os.Stdout.WriteString("\x1b[H\x1b[2Jfake claude ready\r\n" + rule + "\r\n❯ \r\n" + rule + "\r\n")
	hook("SessionStart", map[string]string{"source": "startup"}) // as Claude Code does on start
	buf := make([]byte, 8192)
	var pending []byte
	var pasted string
	ctrlC := 0
	dropped := false
	ignored := false
	usageShown, usageSelected := false, 1
	resumeShown, resumeSelected := false, 1
	resumeDraw := func() {
		menu := resumeTestScreen
		menu = strings.Replace(menu, "❯ 1.", "  1.", 1)
		menu = strings.Replace(menu, fmt.Sprintf("  %d.", resumeSelected), fmt.Sprintf("❯ %d.", resumeSelected), 1)
		os.Stdout.WriteString("\x1b[H\x1b[2J" + strings.ReplaceAll(menu, "\n", "\r\n"))
	}
	retryShown := false
	compactTrigger := ""
	modelErrorShown, modelRecovering := false, false
	for {
		n, err := os.Stdin.Read(buf)
		if err != nil {
			return
		}
		pending = append(pending, buf[:n]...)
		for len(pending) > 0 {
			switch {
			case resumeShown && len(pending) >= 3 && (bytes.HasPrefix(pending, []byte("\x1b[A")) || bytes.HasPrefix(pending, []byte("\x1b[B"))):
				if pending[2] == 'A' {
					resumeSelected = max(1, resumeSelected-1)
				} else {
					resumeSelected = min(3, resumeSelected+1)
				}
				pending = pending[3:]
				resumeDraw()
			case resumeShown && pending[0] == '\r':
				pending = pending[1:]
				resumeShown = false
				logKey(fmt.Sprintf("RESUME:%d", resumeSelected))
				os.Stdout.WriteString("\x1b[H\x1b[2J" + rule + "\r\n❯ \r\n" + rule + "\r\n")
				hook("Stop", nil)
			case modelErrorShown && pending[0] == 's':
				pending = pending[1:]
				hook("Stop", nil)
				logKey("MODEL-LATE-STOP")
			case modelErrorShown && pending[0] == 't':
				pending = pending[1:]
				modelErrorRecord()
				logKey("MODEL-TRANSCRIPT-ERROR")
			case modelRecovering && pending[0] == 'f':
				pending = pending[1:]
				modelRecovering = false
				modelRecord(map[string]any{"type": "assistant", "message": map[string]any{"content": []any{map[string]any{"type": "text", "text": "recovered response"}}}})
				os.Stdout.WriteString("\x1b[H\x1b[2J" + rule + "\r\n❯ \r\n" + rule + "\r\n")
				hook("Stop", nil)
			case retryShown && pending[0] == 'u':
				pending = pending[1:]
				os.Stdout.WriteString("\x1b[H\x1b[2J✻ Connection dropped (ECONNRESET) · retrying… · attempt 7/10")
			case retryShown && pending[0] == 'r':
				pending = pending[1:]
				os.Stdout.WriteString("\x1b[H\x1b[2J✽ Thinking…")
			case retryShown && pending[0] == 'f':
				pending = pending[1:]
				retryShown = false
				os.Stdout.WriteString("\x1b[H\x1b[2J✻ Brewed for 5s")
				hook("Stop", nil)
			case compactTrigger != "" && pending[0] == 'f':
				pending = pending[1:]
				modelRecord(map[string]any{"type": "system", "subtype": "compact_boundary", "compactMetadata": map[string]any{"trigger": compactTrigger, "preTokens": 42000}})
				hook("PostCompact", map[string]string{"trigger": compactTrigger})
				compactTrigger = ""
			case compactTrigger != "" && pending[0] == 'e':
				pending = pending[1:]
				compactTrigger = ""
				os.Stdout.WriteString("\x1b[H\x1b[2J● Error during compaction: request failed\r\n" + rule + "\r\n❯ \r\n" + rule + "\r\n")
			case compactTrigger != "" && pending[0] == 0x1b && len(pending) == 1:
				pending = pending[1:]
				// A late finish notification must leave an interrupted turn interrupted.
				time.Sleep(150 * time.Millisecond)
				hook("PostCompact", map[string]string{"trigger": compactTrigger})
				logKey("COMPACT-LATE-POST")
				compactTrigger = ""
			case usageShown && len(pending) >= 3 && (bytes.HasPrefix(pending, []byte("\x1b[A")) || bytes.HasPrefix(pending, []byte("\x1b[B"))):
				if pending[2] == 'A' {
					usageSelected--
				} else {
					usageSelected++
				}
				pending = pending[3:]
			case usageShown && pending[0] == '\r':
				pending = pending[1:]
				logKey(fmt.Sprintf("USAGE:%d", usageSelected))
				usageShown = false
				os.Stdout.WriteString("\x1b[H\x1b[2J" + rule + "\r\n❯ \r\n" + rule + "\r\n")
				hook("Stop", nil)
			case len(pending) == 1 && pending[0] == 0x18:
				goto more
			case bytes.HasPrefix(pending, []byte("\x18\x13")):
				logKey("SEND-NOW:" + pasted)
				pending = append([]byte{'\r'}, pending[2:]...)
			case bytes.HasPrefix(pending, []byte("\x1b[200~")):
				end := bytes.Index(pending, []byte("\x1b[201~"))
				if end < 0 {
					goto more
				}
				pasted = string(pending[6:end])
				pending = pending[end+6:]
				if os.Getenv("CC_REMOTE_FAKE_DROP_FIRST") == "1" && !dropped {
					dropped = true // input typed while Claude Code starts is lost
					pasted = ""
					continue
				}
				if drop := os.Getenv("CC_REMOTE_FAKE_DROP_TEXT"); drop != "" && pasted == drop {
					pasted = "" // a paste Claude Code never took, e.g. right after /compact
					continue
				}
				box(pasted)
			case pending[0] == '\r':
				pending = pending[1:]
				// The text stays in the box: the first Enter, or every one, is not taken.
				if pasted != "" && (os.Getenv("CC_REMOTE_FAKE_DEAF") == "1" || os.Getenv("CC_REMOTE_FAKE_IGNORE_ENTER") == "1" && !ignored) {
					ignored = true
					logKey("ENTER-IGNORED")
					continue
				}
				text := pasted
				pasted = ""
				if text == "" {
					continue // an empty box submits nothing
				}
				box("")
				if text == "/compact" || strings.HasPrefix(text, "/compact ") {
					compactTrigger = "manual"
					hook("PreCompact", map[string]string{"trigger": compactTrigger})
					continue
				}
				hook("UserPromptSubmit", map[string]string{"prompt": wrap(text)})
				if text == "/compact-auto-test" {
					compactTrigger = "auto"
					hook("PreCompact", map[string]string{"trigger": compactTrigger})
					continue
				}
				if text == "/model-error-test" || text == "/transcript-error-test" || text == "/model-error-recover-test" {
					modelRecord(map[string]any{"type": "user", "message": map[string]any{"content": text}})
					modelErrorShown = text != "/model-error-recover-test"
					modelRecovering = !modelErrorShown
					switch text {
					case "/model-error-test":
						os.Stdout.WriteString("\x1b[H\x1b[2J● " + terminalModelErrorMessage + "\r\n" + rule + "\r\n❯ \r\n" + rule + "\r\n")
					case "/transcript-error-test":
						modelErrorRecord()
						os.Stdout.WriteString("\x1b[H\x1b[2J" + rule + "\r\n❯ \r\n" + rule + "\r\n")
					case "/model-error-recover-test":
						os.Stdout.WriteString("\x1b[H\x1b[2J✽ Thinking…")
					}
					continue // model errors may return to the prompt without a Stop hook
				}
				if text == "/usage-limit-test" {
					turn(text)
					usageShown, usageSelected = true, 1
					os.Stdout.WriteString("\x1b[H\x1b[2J" + strings.ReplaceAll(usageTestScreen, "\n", "\r\n"))
					continue
				}
				if text == "/resume-menu-test" {
					turn(text)
					resumeShown, resumeSelected = true, 1
					resumeDraw()
					continue
				}
				if text == "/retry-status-test" {
					turn(text)
					retryShown = true
					os.Stdout.WriteString("\x1b[H\x1b[2J✻ Connection dropped (ECONNRESET) · retrying… · attempt 6/10")
					continue
				}
				if text == "/clear" {
					id = "00000000-0000-4000-8000-00000000c1ea"
					hook("SessionStart", map[string]string{"source": "clear"})
				} else if text == "/resume" {
					// As /resume does: attach to the chosen conversation, whose
					// transcript then receives the turns.
					id = os.Getenv("CC_REMOTE_FAKE_RESUME_ID")
					hook("SessionStart", map[string]string{"source": "resume"})
				} else {
					turn(text)
				}
				hook("Stop", nil)
			case pending[0] == 0x1b && (len(pending) == 1 || pending[1] != '['):
				logKey("ESC")
				pending = pending[1:]
			case pending[0] == 0x03:
				logKey("CTRL-C")
				pending = pending[1:]
				if ctrlC++; ctrlC >= 2 {
					return
				}
			case pending[0] == 0x15: // Ctrl+U clears the box
				pending = pending[1:]
				if pasted != "" {
					logKey("CLEAR")
				}
				pasted = ""
				box("")
			case pending[0] == 0x1b:
				goto more
			default:
				os.Stdout.WriteString(fmt.Sprintf("\x1b[6;1HKEY %c\r\n", pending[0]))
				pending = pending[1:]
			}
		}
	more:
	}
}

func setupTerminal(t *testing.T) (*Server, string, *store.Store, func(string) string) {
	t.Helper()
	s, ts, st := setup(t, noRun)
	exe, _ := os.Executable()
	s.cfg.ClaudeExecutable = exe
	s.cfg.HostExecutable = exe
	s.cfg.DataDir = t.TempDir()
	t.Setenv("CC_REMOTE_FAKE_TERMINAL", "1")
	keys := func(string) string {
		b, _ := os.ReadFile(filepath.Join(s.cfg.ClaudeConfigDir, "keys.log"))
		return string(b)
	}
	return s, ts.URL, st, keys
}

func createTerminal(t *testing.T, base string) store.Session {
	t.Helper()
	body, _ := json.Marshal(map[string]any{"title": "term", "cwd": t.TempDir(), "mode": "terminal", "trustFolder": true})
	req, _ := http.NewRequest("POST", base+"/api/sessions", bytes.NewReader(body))
	req.Header.Set("Authorization", "Bearer "+testToken)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	var x store.Session
	if resp.StatusCode != 201 || json.NewDecoder(resp.Body).Decode(&x) != nil || x.Mode != "terminal" {
		t.Fatalf("create terminal session: %d %+v", resp.StatusCode, x)
	}
	return x
}

func call(t *testing.T, base, method, path string, body any) (int, []byte) {
	t.Helper()
	var data []byte
	if body != nil {
		data, _ = json.Marshal(body)
	}
	req, _ := http.NewRequest(method, base+path, bytes.NewReader(data))
	req.Header.Set("Authorization", "Bearer "+testToken)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	var buf bytes.Buffer
	_, _ = buf.ReadFrom(resp.Body)
	return resp.StatusCode, buf.Bytes()
}

// awaitLong is await with room for a process to start and paste.
func awaitLong(t *testing.T, what func() string, fn func() bool) {
	t.Helper()
	for end := time.Now().Add(15 * time.Second); time.Now().Before(end); time.Sleep(50 * time.Millisecond) {
		if fn() {
			return
		}
	}
	t.Fatalf("condition timed out: %s", what())
}

func errorTexts(st *store.Store, id string) []string {
	events, _ := st.Events(id, 0)
	var out []string
	for _, e := range events {
		if e.Kind == "error" {
			out = append(out, e.Text)
		}
	}
	return out
}

func eventTexts(st *store.Store, id string) []string {
	events, _ := st.Events(id, 0)
	var out []string
	for _, e := range events {
		if e.Kind == "user" || e.Kind == "assistant" {
			out = append(out, e.Kind+":"+e.Text)
		}
	}
	return out
}

// A message sent to an idle terminal session is a plain send: the host marks it
// "sending" so the web shows it in the conversation instead of the queue.
func TestTerminalLoneMessageIsMarkedSending(t *testing.T) {
	s, base, _, _ := setupTerminal(t)
	x := createTerminal(t, base)
	if code, b := call(t, base, "POST", "/api/sessions/"+x.ID+"/messages", map[string]any{"text": "solo", "defer": true, "sendId": "queued-0001"}); code != 202 {
		t.Fatalf("send: %d %s", code, b)
	}
	s.mu.Lock()
	var got []store.QueuedMessage
	for _, q := range s.terminals[x.ID].queued {
		got = append(got, q.message)
	}
	s.mu.Unlock()
	// The echo may already have removed it; only a still-queued one is checked.
	for _, m := range got {
		if !m.Sending || m.Editable {
			t.Fatalf("lone message not marked sending: %+v", m)
		}
	}
}

// A terminal session needs the trust confirmation; web messages reach Claude
// Code as one paste, enter the history from the transcript, and drive the
// status through the hooks; stop presses Esc, then Ctrl+C.
func TestTerminalSessionMessagesStatusAndStop(t *testing.T) {
	s, base, st, keys := setupTerminal(t)
	env := s.cfg.ClaudeConfigEnv
	s.cfg.ClaudeConfigEnv = t.TempDir() // no folder is trusted yet
	if code, _ := call(t, base, "POST", "/api/sessions", map[string]any{"title": "x", "cwd": t.TempDir(), "mode": "terminal"}); code != http.StatusPreconditionRequired {
		t.Fatalf("terminal session without trust: %d", code)
	}
	s.cfg.ClaudeConfigEnv = env
	x := createTerminal(t, base)
	if code, b := call(t, base, "POST", "/api/sessions/"+x.ID+"/messages", map[string]string{"text": "hello\nworld"}); code != 202 {
		t.Fatalf("send: %d %s", code, b)
	}
	awaitLong(t, func() string { return fmt.Sprintf("%q keys=%q", eventTexts(st, x.ID), keys("")) }, func() bool {
		return strings.Join(eventTexts(st, x.ID), "|") == "user:hello\nworld|assistant:echo: hello\nworld"
	})
	awaitLong(t, func() string { y, _ := st.Get(x.ID); return y.Status }, func() bool { y, _ := st.Get(x.ID); return y.Status == "completed" })
	completed, err := st.Get(x.ID)
	if err != nil || completed.CompletedAt == "" {
		t.Fatalf("completion identity: %+v %v", completed, err)
	}
	events, err := st.Events(x.ID, 0)
	if err != nil {
		t.Fatal(err)
	}
	for _, event := range events {
		if event.Kind == "assistant" && event.Seq > completed.CompletionEventSeq {
			t.Fatalf("final output is outside completion watermark: event=%d watermark=%d", event.Seq, completed.CompletionEventSeq)
		}
	}
	s.mu.Lock()
	queued := len(s.terminals[x.ID].queued)
	s.mu.Unlock()
	if queued != 0 {
		t.Fatalf("message still queued after the transcript showed it")
	}
	code, b := call(t, base, "GET", "/api/sessions", nil)
	if code != 200 || !strings.Contains(string(b), `"online":true`) {
		t.Fatalf("list: %s", b)
	}
	if code, _ := call(t, base, "POST", "/api/sessions/"+x.ID+"/stop", nil); code != 200 {
		t.Fatalf("stop: %d", code)
	}
	await(t, func() bool { return strings.Contains(keys(""), "ESC") })
	// An interrupted turn runs no Stop hook: stopping a running turn marks it interrupted.
	_ = st.SetStatus(x.ID, "running")
	s.mu.Lock() // a fresh stop (Esc), not a second one
	s.terminals[x.ID].lastStop = time.Time{}
	s.mu.Unlock()
	if code, _ := call(t, base, "POST", "/api/sessions/"+x.ID+"/stop", nil); code != 200 {
		t.Fatalf("stop running turn: %d", code)
	}
	if y, _ := st.Get(x.ID); y.Status != "interrupted" {
		t.Fatalf("status after stop: %s", y.Status)
	}
	_, _ = call(t, base, "POST", "/api/sessions/"+x.ID+"/stop", nil)
	await(t, func() bool { return strings.Contains(keys(""), "CTRL-C") })
}

// Commands go to Claude Code's terminal; /clear moves the session to Claude's
// new session ID and the new transcript is recorded too.
func TestTerminalSessionFollowsClear(t *testing.T) {
	s, base, st, _ := setupTerminal(t)
	x := createTerminal(t, base)
	code, b := call(t, base, "POST", "/api/sessions/"+x.ID+"/commands", map[string]string{"command": "/clear"})
	if code != 200 || !strings.Contains(string(b), `"sendMessage":true`) {
		t.Fatalf("command: %d %s", code, b)
	}
	call(t, base, "POST", "/api/sessions/"+x.ID+"/messages", map[string]string{"text": "first"})
	await(t, func() bool { return len(eventTexts(st, x.ID)) == 2 })
	call(t, base, "POST", "/api/sessions/"+x.ID+"/messages", map[string]string{"text": "/clear"})
	await(t, func() bool { y, _ := st.Get(x.ID); return y.ClaudeSessionID == "00000000-0000-4000-8000-00000000c1ea" })
	call(t, base, "POST", "/api/sessions/"+x.ID+"/messages", map[string]string{"text": "first"})
	await(t, func() bool { return len(eventTexts(st, x.ID)) == 4 })
	s.mu.Lock()
	_, rebound := s.channels["00000000-0000-4000-8000-00000000c1ea"]
	s.mu.Unlock()
	if !rebound {
		t.Fatal("connection not moved to the new Claude session")
	}
	s.mu.Lock()
	queued := len(s.terminals[x.ID].queued)
	s.mu.Unlock()
	if queued != 0 {
		t.Fatalf("%d messages left queued after /clear", queued)
	}
}

// While Claude Code shows a dialog, web messages wait: pasted, their Enter
// would answer it. Control characters never reach the terminal.
func TestTerminalHoldsMessagesDuringDialog(t *testing.T) {
	_, base, st, _ := setupTerminal(t)
	x := createTerminal(t, base)
	call(t, base, "POST", "/api/sessions/"+x.ID+"/messages", map[string]string{"text": "one"})
	awaitLong(t, func() string { return fmt.Sprintf("%q", eventTexts(st, x.ID)) }, func() bool { return len(eventTexts(st, x.ID)) == 2 })
	awaitLong(t, func() string { y, _ := st.Get(x.ID); return y.Status }, func() bool { y, _ := st.Get(x.ID); return y.Status == "completed" })
	_ = st.SetStatus(x.ID, "waiting")
	call(t, base, "POST", "/api/sessions/"+x.ID+"/messages", map[string]string{"text": "two\x1b[201~\r\x1b[Bend"})
	time.Sleep(1500 * time.Millisecond)
	if n := len(eventTexts(st, x.ID)); n != 2 {
		t.Fatalf("message pasted while a dialog was open: %q", eventTexts(st, x.ID))
	}
	_ = st.SetStatus(x.ID, "running")
	awaitLong(t, func() string { return fmt.Sprintf("%q", eventTexts(st, x.ID)) }, func() bool {
		texts := eventTexts(st, x.ID)
		return len(texts) == 4 && texts[2] == "user:two[201~[Bend"
	})
}

// A session that never got a message has no transcript: after Claude Code
// exits it starts fresh again instead of failing to resume.
func TestTerminalRestartsWithoutTranscript(t *testing.T) {
	s, base, st, _ := setupTerminal(t)
	x := createTerminal(t, base)
	s.mu.Lock()
	y, _ := st.Get(x.ID)
	ts, err := s.terminalLocked(y)
	s.mu.Unlock()
	if err != nil {
		t.Fatal(err)
	}
	ts.runner.Close(2 * time.Second)
	await(t, func() bool { s.mu.Lock(); defer s.mu.Unlock(); return s.terminals[x.ID] == nil })
	call(t, base, "POST", "/api/sessions/"+x.ID+"/messages", map[string]string{"text": "again"})
	awaitLong(t, func() string { return fmt.Sprintf("%q", eventTexts(st, x.ID)) }, func() bool {
		return strings.Join(eventTexts(st, x.ID), "|") == "user:again|assistant:echo: again"
	})
}

// /resume inside the terminal follows the chosen conversation. An idle session
// holding it yields it: this session continues it, and the one that held it
// gets a fresh Claude conversation the next time it continues.
func TestTerminalSessionTakesOverResumedSession(t *testing.T) {
	_, base, st, _ := setupTerminal(t)
	target := "00000000-0000-4000-8000-00000000c2ea"
	idle := createTerminal(t, base)
	if err := st.SetClaudeID(idle.ID, target); err != nil {
		t.Fatal(err)
	}
	t.Setenv("CC_REMOTE_FAKE_RESUME_ID", target)
	x := createTerminal(t, base)
	call(t, base, "POST", "/api/sessions/"+x.ID+"/messages", map[string]string{"text": "hi"})
	awaitLong(t, func() string { return fmt.Sprintf("%q", eventTexts(st, x.ID)) }, func() bool { return len(eventTexts(st, x.ID)) == 2 })
	call(t, base, "POST", "/api/sessions/"+x.ID+"/messages", map[string]string{"text": "/resume"})
	await(t, func() bool { y, _ := st.Get(x.ID); return y.ClaudeSessionID == target })
	y, _ := st.Get(idle.ID)
	if y.ClaudeSessionID == target || y.ClaudeSessionID == "" {
		t.Fatalf("idle session kept or lost its id: %q", y.ClaudeSessionID)
	}
	call(t, base, "POST", "/api/sessions/"+x.ID+"/messages", map[string]string{"text": "next"})
	awaitLong(t, func() string { return fmt.Sprintf("%q", eventTexts(st, x.ID)) }, func() bool {
		return strings.Join(eventTexts(st, x.ID), "|") == "user:hi|assistant:echo: hi|user:next|assistant:echo: next"
	})
	// The displaced session keeps its history, marked where the conversation moved on.
	note, divider := false, false
	if events, err := st.Events(idle.ID, 0); err == nil {
		for _, e := range events {
			if e.Kind == "error" && (strings.Contains(e.Text, "接管") || strings.Contains(e.Text, "took over")) {
				note = true
			}
			if e.Kind == "compact" && strings.Contains(string(e.Payload), "clear") {
				divider = true
			}
		}
	}
	if !note || !divider {
		t.Fatalf("idle session not told about the takeover (note=%v divider=%v)", note, divider)
	}
}

// A session whose Claude Code still runs keeps its conversation: /resume from
// another terminal does not follow it, and the web says so.
func TestTerminalSessionRefusesBusyResume(t *testing.T) {
	_, base, st, _ := setupTerminal(t)
	busy := createTerminal(t, base)
	call(t, base, "POST", "/api/sessions/"+busy.ID+"/messages", map[string]string{"text": "busy"})
	awaitLong(t, func() string { return fmt.Sprintf("%q", eventTexts(st, busy.ID)) }, func() bool { return len(eventTexts(st, busy.ID)) == 2 })
	target, _ := st.Get(busy.ID)
	t.Setenv("CC_REMOTE_FAKE_RESUME_ID", target.ClaudeSessionID)
	x := createTerminal(t, base)
	call(t, base, "POST", "/api/sessions/"+x.ID+"/messages", map[string]string{"text": "hi"})
	awaitLong(t, func() string { return fmt.Sprintf("%q", eventTexts(st, x.ID)) }, func() bool { return len(eventTexts(st, x.ID)) == 2 })
	before, _ := st.Get(x.ID)
	call(t, base, "POST", "/api/sessions/"+x.ID+"/messages", map[string]string{"text": "/resume"})
	// The refusal is an event in the web conversation; wait for it, then the
	// ids must be unchanged.
	awaitLong(t, func() string { return "refusal note in " + x.ID }, func() bool {
		if events, err := st.Events(x.ID, 0); err == nil {
			for _, e := range events {
				if e.Kind == "error" && (strings.Contains(e.Text, "不会跟随") || strings.Contains(e.Text, "does not follow")) {
					return true
				}
			}
		}
		return false
	})
	after, _ := st.Get(x.ID)
	if after.ClaudeSessionID != before.ClaudeSessionID {
		t.Fatalf("followed a busy conversation: %q", after.ClaudeSessionID)
	}
	if y, _ := st.Get(busy.ID); y.ClaudeSessionID != target.ClaudeSessionID {
		t.Fatalf("busy session lost its conversation: %q", y.ClaudeSessionID)
	}
	said := false
	if events, err := st.Events(x.ID, 0); err == nil {
		for _, e := range events {
			if e.Kind == "error" && (strings.Contains(e.Text, "不会跟随") || strings.Contains(e.Text, "does not follow")) {
				said = true
			}
		}
	}
	if !said {
		t.Fatal("the web was not told the switch was refused")
	}
}

// A managed session holding the conversation yields it too: the terminal takes
// it over, and the managed session continues with a fresh Claude conversation.
func TestTerminalSessionTakesOverManagedSession(t *testing.T) {
	_, base, st, _ := setupTerminal(t)
	target := "00000000-0000-4000-8000-00000000c3ea"
	managed, err := st.Create("managed-holder", t.TempDir(), target, true)
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv("CC_REMOTE_FAKE_RESUME_ID", target)
	x := createTerminal(t, base)
	call(t, base, "POST", "/api/sessions/"+x.ID+"/messages", map[string]string{"text": "hi"})
	awaitLong(t, func() string { return fmt.Sprintf("%q", eventTexts(st, x.ID)) }, func() bool { return len(eventTexts(st, x.ID)) == 2 })
	call(t, base, "POST", "/api/sessions/"+x.ID+"/messages", map[string]string{"text": "/resume"})
	await(t, func() bool { y, _ := st.Get(x.ID); return y.ClaudeSessionID == target })
	y, _ := st.Get(managed.ID)
	if y.ClaudeSessionID == target || y.Resume || y.Status != "idle" {
		t.Fatalf("managed session not reset for a fresh conversation: %+v", y)
	}
	note, divider := false, false
	if events, err := st.Events(managed.ID, 0); err == nil {
		for _, e := range events {
			if e.Kind == "error" && (strings.Contains(e.Text, "接管") || strings.Contains(e.Text, "took over")) {
				note = true
			}
			if e.Kind == "compact" && strings.Contains(string(e.Payload), "clear") {
				divider = true
			}
		}
	}
	if !note || !divider {
		t.Fatalf("managed session not told about the takeover (note=%v divider=%v)", note, divider)
	}
}

// A terminal front end streams the screen and sends keys; leaving does not
// end Claude Code; deleting the session does.
func TestTerminalStreamAttachDetachAndDelete(t *testing.T) {
	s, base, _, _ := setupTerminal(t)
	x := createTerminal(t, base)
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	ws := "ws" + strings.TrimPrefix(base, "http") + "/api/terminals/" + x.ID + "/stream"
	conn, _, err := websocket.Dial(ctx, ws, &websocket.DialOptions{HTTPHeader: http.Header{"Authorization": {"Bearer " + testToken}}})
	if err != nil {
		t.Fatal(err)
	}
	_ = conn.Write(ctx, websocket.MessageText, []byte(`{"type":"resize","cols":90,"rows":30}`))
	_ = conn.Write(ctx, websocket.MessageBinary, []byte("q"))
	var screen strings.Builder
	for !strings.Contains(screen.String(), "KEY q") {
		_, data, err := conn.Read(ctx)
		if err != nil {
			t.Fatalf("stream: %v (%q)", err, screen.String())
		}
		screen.Write(data)
	}
	conn.Close(websocket.StatusNormalClosure, "detach")
	time.Sleep(300 * time.Millisecond)
	s.mu.Lock()
	ts := s.terminals[x.ID]
	s.mu.Unlock()
	if ts == nil {
		t.Fatal("Claude Code ended when the front end left")
	}
	select {
	case <-ts.runner.Done():
		t.Fatal("process exited on detach")
	default:
	}
	if code, b := call(t, base, "DELETE", "/api/sessions/"+x.ID, nil); code != 204 && code != 200 {
		t.Fatalf("delete: %d %s", code, b)
	}
	select {
	case <-ts.runner.Done():
	case <-time.After(10 * time.Second):
		t.Fatal("delete did not end Claude Code")
	}
	// Unauthenticated front ends are refused.
	if _, _, err := websocket.Dial(ctx, ws, nil); err == nil {
		t.Fatal("stream without token accepted")
	}
}

// The first message after Claude Code started is sent again when it was lost.
func TestTerminalResendsLostFirstMessage(t *testing.T) {
	old := firstPromptWait
	firstPromptWait = 2 * time.Second
	t.Cleanup(func() { firstPromptWait = old })
	t.Setenv("CC_REMOTE_FAKE_DROP_FIRST", "1")
	_, base, st, _ := setupTerminal(t)
	x := createTerminal(t, base)
	call(t, base, "POST", "/api/sessions/"+x.ID+"/messages", map[string]string{"text": "are you there"})
	awaitLong(t, func() string { return fmt.Sprintf("%q", eventTexts(st, x.ID)) }, func() bool {
		return strings.Join(eventTexts(st, x.ID), "|") == "user:are you there|assistant:echo: are you there"
	})
}

// A first message left in the input box (its Enter not taken) is submitted.
func TestTerminalSubmitsFirstMessageLeftInBox(t *testing.T) {
	old := firstPromptWait
	firstPromptWait = 2 * time.Second
	t.Cleanup(func() { firstPromptWait = old })
	t.Setenv("CC_REMOTE_FAKE_IGNORE_ENTER", "1")
	_, base, st, keys := setupTerminal(t)
	x := createTerminal(t, base)
	call(t, base, "POST", "/api/sessions/"+x.ID+"/messages", map[string]string{"text": "are you there"})
	awaitLong(t, func() string { return fmt.Sprintf("%q keys=%q", eventTexts(st, x.ID), keys("")) }, func() bool {
		return strings.Join(eventTexts(st, x.ID), "|") == "user:are you there|assistant:echo: are you there"
	})
	if k := keys(""); strings.Count(k, "ENTER-IGNORED") != 1 || strings.Contains(k, "CLEAR") {
		t.Fatalf("keys = %q", k)
	}
}

// A first message that never gets submitted leaves the queue and the input
// box, and the web shows it in an error instead of queued forever.
func TestTerminalGivesUpOnUnsubmittedFirstMessage(t *testing.T) {
	old := firstPromptWait
	firstPromptWait = time.Second
	t.Cleanup(func() { firstPromptWait = old })
	t.Setenv("CC_REMOTE_FAKE_DEAF", "1")
	s, base, st, keys := setupTerminal(t)
	x := createTerminal(t, base)
	call(t, base, "POST", "/api/sessions/"+x.ID+"/messages", map[string]string{"text": "are you there\nhello"})
	errorText := func() string {
		events, _ := st.Events(x.ID, 0)
		for _, e := range events {
			if e.Kind == "error" {
				return e.Text
			}
		}
		return ""
	}
	awaitLong(t, func() string { return fmt.Sprintf("events=%q keys=%q", eventTexts(st, x.ID), keys("")) }, func() bool { return errorText() != "" })
	if text := errorText(); !strings.Contains(text, "> are you there\n> hello") {
		t.Fatalf("error = %q", text)
	}
	if k := keys(""); !strings.Contains(k, "CLEAR") {
		t.Fatalf("input box not cleared: %q", k)
	}
	s.mu.Lock()
	queued := len(s.terminals[x.ID].queued)
	s.mu.Unlock()
	if queued != 0 {
		t.Fatalf("message still queued: %d", queued)
	}
}

// A long paste comes back from Claude Code wrapped in <pasted_content> tags:
// the web shows the text as sent, and the queue empties (a message that does
// not match must not hold up the ones after it).
func TestTerminalWrappedPasteLeavesQueue(t *testing.T) {
	t.Setenv("CC_REMOTE_FAKE_WRAP_PASTE", "1")
	s, base, st, _ := setupTerminal(t)
	x := createTerminal(t, base)
	for _, text := range []string{"first line\nsecond line", "and another"} {
		call(t, base, "POST", "/api/sessions/"+x.ID+"/messages", map[string]string{"text": text})
	}
	awaitLong(t, func() string { return fmt.Sprintf("%q", eventTexts(st, x.ID)) }, func() bool {
		return strings.Join(eventTexts(st, x.ID), "|") == "user:first line\nsecond line|assistant:echo: first line\nsecond line|user:and another|assistant:echo: and another"
	})
	awaitLong(t, func() string { s.mu.Lock(); defer s.mu.Unlock(); return fmt.Sprint(len(s.terminals[x.ID].queued)) }, func() bool {
		s.mu.Lock()
		defer s.mu.Unlock()
		return len(s.terminals[x.ID].queued) == 0
	})
}

// The status line reports to the host and keeps running the user's own one;
// the session shows the reported model, context and cost.
func TestTerminalStatusLine(t *testing.T) {
	s, base, _, _ := setupTerminal(t)
	_ = os.MkdirAll(s.cfg.ClaudeConfigDir, 0o700)
	_ = os.WriteFile(filepath.Join(s.cfg.ClaudeConfigDir, "settings.json"), []byte(`{"statusLine":{"type":"command","command":"my-hud --x","padding":1}}`), 0o600)
	x := createTerminal(t, base)
	s.mu.Lock()
	y, _ := s.store.Get(x.ID)
	ts, err := s.terminalLocked(y)
	s.mu.Unlock()
	if err != nil {
		t.Fatal(err)
	}
	settings, _ := os.ReadFile(filepath.Join(ts.dir, "settings.json"))
	hook, _ := os.ReadFile(filepath.Join(ts.dir, "terminal.json"))
	if !strings.Contains(string(settings), `terminal-status`) || !strings.Contains(string(settings), `"padding":1`) || !strings.Contains(string(hook), `"statusCommand":"my-hud --x"`) {
		t.Fatalf("status line config: %s / %s", settings, hook)
	}
	status := `{"model":{"id":"claude-opus-5-5","display_name":"Opus 5.5"},"cost":{"total_cost_usd":1.5,"total_duration_ms":90000},"context_window":{"context_window_size":200000,"used_percentage":34,"current_usage":{"input_tokens":10,"cache_creation_input_tokens":2000,"cache_read_input_tokens":66000}}}`
	if code, b := call(t, base, "POST", "/api/terminals/"+x.ID+"/status", json.RawMessage(status)); code != 200 {
		t.Fatalf("status: %d %s", code, b)
	}
	_, b := call(t, base, "GET", "/api/sessions/"+x.ID, nil)
	if !strings.Contains(string(b), `"model":"Opus 5.5"`) || !strings.Contains(string(b), `"contextTokens":68010`) || !strings.Contains(string(b), `"contextPercent":34`) {
		t.Fatalf("live status not shown: %s", b)
	}
}

// ccr claude resume: a terminal session continues a Claude Code session in its own
// directory, and resuming it again finds that session instead of a second one.
func TestTerminalResumesNativeSession(t *testing.T) {
	s, ts, _ := setup(t, nil)
	cwd := t.TempDir()
	id := store.ID()
	dir := filepath.Join(s.cfg.ClaudeConfigDir, "projects", "resume-test")
	_ = os.MkdirAll(dir, 0700)
	user, _ := json.Marshal(map[string]any{"type": "user", "cwd": cwd, "message": map[string]string{"content": "fix the login page"}})
	if err := os.WriteFile(filepath.Join(dir, id+".jsonl"), append(user, '\n'), 0600); err != nil {
		t.Fatal(err)
	}
	body := map[string]any{"mode": "terminal", "trustFolder": true, "resume": strings.ToUpper(id), "cwd": t.TempDir()}
	code, b := request(t, ts, "POST", "/api/sessions", body, testToken)
	var x store.Session
	_ = json.Unmarshal(b, &x)
	if code != 201 || x.Mode != "terminal" || x.ClaudeSessionID != id || !samePathForTest(x.Cwd, cwd) {
		t.Fatalf("resume %d %s", code, b)
	}
	code, b = request(t, ts, "POST", "/api/sessions", body, testToken)
	var again store.Session
	_ = json.Unmarshal(b, &again)
	if code != 200 || again.ID != x.ID {
		t.Fatalf("second resume %d %s", code, b)
	}
	if code, b = request(t, ts, "POST", "/api/sessions", map[string]any{"mode": "terminal", "trustFolder": true, "resume": store.ID()}, testToken); code != 404 {
		t.Fatalf("unknown session %d %s", code, b)
	}
	if code, b = request(t, ts, "POST", "/api/sessions", map[string]any{"resume": id}, testToken); code != 400 {
		t.Fatalf("managed resume %d %s", code, b)
	}
}

func samePathForTest(a, b string) bool {
	return strings.EqualFold(filepath.Clean(a), filepath.Clean(b))
}

// ccr [claude options]: the session's Claude Code starts with them; host options are refused.
func TestTerminalClaudeArgs(t *testing.T) {
	s, base, _, _ := setupTerminal(t)
	body := map[string]any{"title": "args", "cwd": t.TempDir(), "mode": "terminal", "trustFolder": true}
	for _, bad := range [][]string{{"--print"}, {"--settings", "x.json"}, {"fix the bug"}} {
		body["claudeArgs"] = bad
		if code, b := call(t, base, "POST", "/api/sessions", body); code != 400 {
			t.Fatalf("%v accepted: %d %s", bad, code, b)
		}
	}
	body["claudeArgs"] = []string{"--add-dir", "../lib", "--dangerously-skip-permissions"}
	code, b := call(t, base, "POST", "/api/sessions", body)
	var x store.Session
	if code != 201 || json.Unmarshal(b, &x) != nil || len(x.ClaudeArgs) != 3 {
		t.Fatalf("create %d %s", code, b)
	}
	if code, b = call(t, base, "POST", "/api/sessions/"+x.ID+"/messages", map[string]string{"text": "hi"}); code != 202 {
		t.Fatalf("send %d %s", code, b)
	}
	args := func() string {
		b, _ := os.ReadFile(filepath.Join(s.cfg.ClaudeConfigDir, "args.log"))
		return string(b)
	}
	awaitLong(t, args, func() bool { return strings.HasSuffix(args(), "--add-dir ../lib --dangerously-skip-permissions") })
}

// The terminal sessions running when the host stops start again with the next
// host (an update restarts it), once.
func TestTerminalSessionsRestoredAfterRestart(t *testing.T) {
	s, base, _, _ := setupTerminal(t)
	x := createTerminal(t, base)
	path := filepath.Join(s.cfg.DataDir, restoreFile)
	data, _ := json.Marshal([]string{x.ID, "missing"})
	if err := os.WriteFile(path, data, 0o600); err != nil {
		t.Fatal(err)
	}
	s.RestoreTerminals()
	s.mu.Lock()
	running := s.terminals[x.ID] != nil
	s.mu.Unlock()
	if _, err := os.Stat(path); !running || !os.IsNotExist(err) {
		t.Fatalf("restored %v, list left: %v", running, err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if err := s.Close(ctx); err != nil {
		t.Fatal(err)
	}
	var ids []string
	if b, err := os.ReadFile(path); err != nil || json.Unmarshal(b, &ids) != nil || len(ids) != 1 || ids[0] != x.ID {
		t.Fatalf("saved %q %v", ids, err)
	}
}

// The web opens a terminal stream with a ticket good once: it hears the size
// and is not counted as an attached terminal.
func TestTerminalStreamWebTicket(t *testing.T) {
	s, base, _, _ := setupTerminal(t)
	x := createTerminal(t, base)
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	code, b := call(t, base, "POST", "/api/terminals/"+x.ID+"/ticket", nil)
	if code != 200 {
		t.Fatalf("ticket: %d %s", code, b)
	}
	var v struct{ Ticket string }
	if err := json.Unmarshal(b, &v); err != nil || v.Ticket == "" {
		t.Fatalf("ticket %s: %v", b, err)
	}
	ws := "ws" + strings.TrimPrefix(base, "http") + "/api/terminals/" + x.ID + "/stream?ticket=" + v.Ticket
	conn, _, err := websocket.Dial(ctx, ws, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close(websocket.StatusNormalClosure, "")
	for {
		typ, data, err := conn.Read(ctx)
		if err != nil {
			t.Fatalf("stream: %v", err)
		}
		if typ == websocket.MessageText {
			if !strings.Contains(string(data), `"type":"size"`) {
				t.Fatalf("text frame %s", data)
			}
			break
		}
	}
	s.mu.Lock()
	ts := s.terminals[x.ID]
	s.mu.Unlock()
	if n := ts.runner.Attached(); n != 0 {
		t.Fatalf("web counted as %d attached terminal(s)", n)
	}
	if _, _, err := websocket.Dial(ctx, ws, nil); err == nil {
		t.Fatal("a ticket opened a second stream")
	}
	other := createTerminal(t, base)
	_, b = call(t, base, "POST", "/api/terminals/"+x.ID+"/ticket", nil)
	_ = json.Unmarshal(b, &v)
	if _, _, err := websocket.Dial(ctx, "ws"+strings.TrimPrefix(base, "http")+"/api/terminals/"+other.ID+"/stream?ticket="+v.Ticket, nil); err == nil {
		t.Fatal("a ticket opened another session's stream")
	}
}

// A web stream is held to the same Origin rules as the rest of the API: a
// reverse proxy's public host passes, a foreign site does not.
func TestTerminalStreamWebOrigin(t *testing.T) {
	_, base, _, _ := setupTerminal(t)
	x := createTerminal(t, base)
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	dial := func(header http.Header) error {
		_, b := call(t, base, "POST", "/api/terminals/"+x.ID+"/ticket", nil)
		var v struct{ Ticket string }
		_ = json.Unmarshal(b, &v)
		conn, _, err := websocket.Dial(ctx, "ws"+strings.TrimPrefix(base, "http")+"/api/terminals/"+x.ID+"/stream?ticket="+v.Ticket, &websocket.DialOptions{HTTPHeader: header})
		if err == nil {
			conn.Close(websocket.StatusNormalClosure, "")
		}
		return err
	}
	if err := dial(http.Header{"Origin": {"https://evil.example"}}); err == nil {
		t.Fatal("a foreign site opened the stream")
	}
	if err := dial(http.Header{"Origin": {"https://cc.example"}, "X-Forwarded-Host": {"cc.example"}}); err != nil {
		t.Fatalf("behind a proxy: %v", err)
	}
}

func TestArchiveClosesIdleTerminal(t *testing.T) {
	for _, provider := range []string{"claude", "codex"} {
		t.Run(provider, func(t *testing.T) {
			s, base, st, _ := setupTerminal(t)
			var x store.Session
			if provider == "claude" {
				x = createTerminal(t, base)
				ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
				defer cancel()
				ws := "ws" + strings.TrimPrefix(base, "http") + "/api/terminals/" + x.ID + "/stream"
				conn, _, err := websocket.Dial(ctx, ws, &websocket.DialOptions{HTTPHeader: http.Header{"Authorization": {"Bearer " + testToken}}})
				if err != nil {
					t.Fatal(err)
				}
				defer conn.CloseNow()
			} else {
				s.cfg.CodexExecutable = s.cfg.ClaudeExecutable
				s.cfg.CodexConfigDir = t.TempDir()
				t.Setenv("FAKE_CODEX_TERMINAL", "1")
				code, body := call(t, base, "POST", "/api/sessions", map[string]any{
					"cwd": t.TempDir(), "mode": "terminal", "provider": provider,
				})
				if code != 201 || json.Unmarshal(body, &x) != nil {
					t.Fatalf("create terminal: %d %s", code, body)
				}
			}
			s.mu.Lock()
			ts := s.terminals[x.ID]
			s.mu.Unlock()
			if ts == nil {
				t.Fatal("terminal did not start")
			}

			path := "/api/sessions/" + x.ID
			archive := map[string]bool{"archived": true}
			checkProtected := func(path string) {
				t.Helper()
				if code, body := call(t, base, "PATCH", path, archive); code != 409 {
					t.Fatalf("archive protection: %d %s", code, body)
				}
				s.mu.Lock()
				closing := ts.closing
				s.mu.Unlock()
				got, err := st.Get(x.ID)
				if closing || ts.runner.Exited() || err != nil || got.ArchivedAt != "" {
					t.Fatalf("blocked archive changed the terminal or session: %+v, %v", got, err)
				}
			}
			checkProtected(path + "?skipRunningTerminal=1")
			if err := st.SetStatus(x.ID, "running"); err != nil {
				t.Fatal(err)
			}
			checkProtected(path)
			if err := st.SetStatus(x.ID, "idle"); err != nil {
				t.Fatal(err)
			}
			if provider == "claude" {
				if _, err := st.Append(x.ID, "status", "task_started", json.RawMessage(`{"task_id":"archive-test"}`)); err != nil {
					t.Fatal(err)
				}
				checkProtected(path)
				if _, err := st.Append(x.ID, "status", "task_notification", json.RawMessage(`{"task_id":"archive-test","status":"completed"}`)); err != nil {
					t.Fatal(err)
				}
			}
			if code, body := call(t, base, "PATCH", path, map[string]bool{"pinned": true}); code != 200 {
				t.Fatalf("pin: %d %s", code, body)
			}
			checkProtected(path)
			if code, body := call(t, base, "PATCH", path, map[string]bool{"pinned": false}); code != 200 {
				t.Fatalf("unpin: %d %s", code, body)
			}

			code, body := call(t, base, "PATCH", path, archive)
			var got store.Session
			if code != 200 || json.Unmarshal(body, &got) != nil || !got.Archived || got.Online {
				t.Fatalf("archive idle terminal: %d %s", code, body)
			}
			select {
			case <-ts.cleaned:
			case <-time.After(15 * time.Second):
				t.Fatal("archived terminal did not exit")
			}
			s.mu.Lock()
			remaining := s.terminals[x.ID]
			s.mu.Unlock()
			if remaining != nil || !ts.runner.Exited() {
				t.Fatal("archived terminal is still running")
			}
			if code, body := call(t, base, "GET", "/api/terminals/"+x.ID+"/stream", nil); code != 409 {
				t.Fatalf("archived terminal reopened: %d %s", code, body)
			}

			code, body = call(t, base, "PATCH", path, map[string]bool{"archived": false})
			got = store.Session{}
			if code != 200 || json.Unmarshal(body, &got) != nil || got.Archived || got.Online {
				t.Fatalf("restore: %d %s", code, body)
			}
		})
	}
}

// When Claude Code exits, a web stream closes with statusExited so the web
// shows it instead of reconnecting (which would start Claude Code again).
func TestTerminalStreamWebExit(t *testing.T) {
	s, base, _, _ := setupTerminal(t)
	x := createTerminal(t, base)
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	_, b := call(t, base, "POST", "/api/terminals/"+x.ID+"/ticket", nil)
	var v struct{ Ticket string }
	_ = json.Unmarshal(b, &v)
	conn, _, err := websocket.Dial(ctx, "ws"+strings.TrimPrefix(base, "http")+"/api/terminals/"+x.ID+"/stream?ticket="+v.Ticket, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.CloseNow()
	if _, _, err := conn.Read(ctx); err != nil {
		t.Fatal(err)
	}
	s.mu.Lock()
	ts := s.terminals[x.ID]
	s.mu.Unlock()
	ts.runner.Close(2 * time.Second)
	for {
		if _, _, err = conn.Read(ctx); err != nil {
			break
		}
	}
	if status := websocket.CloseStatus(err); status != statusExited {
		t.Fatalf("closed with %v (%v), want %v", status, err, statusExited)
	}
}

// A quiet stream is pinged and stays open while the front end answers.
func TestTerminalStreamPing(t *testing.T) {
	s, base, _, _ := setupTerminal(t)
	s.streamPing = 100 * time.Millisecond
	x := createTerminal(t, base)
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	conn, _, err := websocket.Dial(ctx, "ws"+strings.TrimPrefix(base, "http")+"/api/terminals/"+x.ID+"/stream", &websocket.DialOptions{HTTPHeader: http.Header{"Authorization": {"Bearer " + testToken}}})
	if err != nil {
		t.Fatal(err)
	}
	defer conn.CloseNow()
	// Reading answers pings; read through several of them.
	quiet, stop := context.WithTimeout(ctx, time.Second)
	defer stop()
	for {
		if _, _, err := conn.Read(quiet); err != nil {
			if quiet.Err() == nil {
				t.Fatalf("stream ended: %v", err)
			}
			break
		}
	}
	// The read timeout closed this side; a new front end still connects.
	conn2, _, err := websocket.Dial(ctx, "ws"+strings.TrimPrefix(base, "http")+"/api/terminals/"+x.ID+"/stream", &websocket.DialOptions{HTTPHeader: http.Header{"Authorization": {"Bearer " + testToken}}})
	if err != nil {
		t.Fatal(err)
	}
	conn2.CloseNow()
}

// A plain message sent later (not the first) that Claude Code never takes is
// checked too: it is retried, then leaves the queue with an error.
func TestTerminalGivesUpOnLostLaterMessage(t *testing.T) {
	old := firstPromptWait
	firstPromptWait = time.Second
	t.Cleanup(func() { firstPromptWait = old })
	t.Setenv("CC_REMOTE_FAKE_DROP_TEXT", "lost message")
	s, base, st, _ := setupTerminal(t)
	x := createTerminal(t, base)
	call(t, base, "POST", "/api/sessions/"+x.ID+"/messages", map[string]string{"text": "hello"})
	awaitLong(t, func() string { return fmt.Sprintf("%q", eventTexts(st, x.ID)) }, func() bool {
		return strings.Join(eventTexts(st, x.ID), "|") == "user:hello|assistant:echo: hello"
	})
	awaitLong(t, func() string { s.mu.Lock(); defer s.mu.Unlock(); return fmt.Sprint(s.terminals[x.ID].confirmed) }, func() bool {
		s.mu.Lock()
		defer s.mu.Unlock()
		return s.terminals[x.ID].confirmed
	})
	call(t, base, "POST", "/api/sessions/"+x.ID+"/messages", map[string]string{"text": "lost message"})
	awaitLong(t, func() string { return fmt.Sprintf("%q", eventTexts(st, x.ID)) }, func() bool {
		for _, e := range errorTexts(st, x.ID) {
			if strings.Contains(e, "> lost message") {
				return true
			}
		}
		return false
	})
	s.mu.Lock()
	queued := len(s.terminals[x.ID].queued)
	s.mu.Unlock()
	if queued != 0 {
		t.Fatalf("message still queued: %d", queued)
	}
}

// The backstop clears a message that stays unconfirmed on an idle session even
// when the writer's own check never ran.
func TestTerminalReapsUndeliveredMessage(t *testing.T) {
	old := undeliveredGrace
	undeliveredGrace = time.Second
	t.Cleanup(func() { undeliveredGrace = old })
	s, base, st, _ := setupTerminal(t)
	x := createTerminal(t, base)
	call(t, base, "POST", "/api/sessions/"+x.ID+"/messages", map[string]string{"text": "hello"})
	awaitLong(t, func() string { return fmt.Sprintf("%q", eventTexts(st, x.ID)) }, func() bool {
		return strings.Join(eventTexts(st, x.ID), "|") == "user:hello|assistant:echo: hello"
	})
	awaitLong(t, func() string { return "not idle" }, func() bool {
		got, _ := st.Get(x.ID)
		return got.Status != "running" && got.Status != "waiting"
	})
	s.mu.Lock()
	ts := s.terminals[x.ID]
	ts.queued = append(ts.queued, terminalQueued{text: "ghost", message: store.QueuedMessage{ID: "g", Text: "ghost", Sending: true}, submittedAt: time.Now().Add(-time.Minute)})
	s.mu.Unlock()
	s.reapUndelivered(ts)
	s.mu.Lock()
	queued := len(ts.queued)
	s.mu.Unlock()
	if queued != 0 {
		t.Fatalf("ghost message still queued: %d", queued)
	}
	found := false
	for _, e := range errorTexts(st, x.ID) {
		found = found || strings.Contains(e, "> ghost")
	}
	if !found {
		t.Fatalf("no error event: %q", errorTexts(st, x.ID))
	}
}
