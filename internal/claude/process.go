package claude

import (
	"bufio"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"os"
	"os/exec"
	"strings"
	"sync"
	"time"

	"cc-remote/internal/engine"
	"cc-remote/internal/i18n"
)

type ProcessHooks = engine.ProcessHooks

// Process is a Claude Code session kept running between turns
// ("claude -p --input-format stream-json"). Messages written while a turn runs
// queue inside Claude and start the next turn; Claude merges them.
type Process struct {
	cmd     *exec.Cmd
	stdin   io.WriteCloser
	writeMu sync.Mutex
	done    chan struct{}

	mu     sync.Mutex
	tasks  map[string]bool
	closed bool
	// The message SendNow is waiting for Claude to read; nowDone is closed when
	// its echo arrives, which ends the background requests.
	nowText string
	nowDone chan struct{}
	// How often SendNow repeats the background request; zero is nowRetryEvery.
	// A field, not a variable: tests shorten it on their own process.
	nowEvery time.Duration
}

func processArgs(o Options, settings, mcp string) []string {
	return append(commandArgs(o, settings, mcp), "--input-format", "stream-json", "--replay-user-messages")
}

// StartProcess launches Claude for o.SessionID; o.Message is ignored.
func StartProcess(o Options, hooks ProcessHooks) (*Process, error) {
	if !uuidPattern.MatchString(o.SessionID) {
		return nil, errors.New(i18n.T("invalid Claude session UUID", "无效的 Claude 会话 UUID"))
	}
	if o.Executable == "" {
		o.Executable = "claude"
	}
	if o.HostExecutable == "" {
		var err error
		if o.HostExecutable, err = os.Executable(); err != nil {
			return nil, err
		}
	}
	if o.BridgeURL == "" || o.BridgeToken == "" {
		return nil, errors.New("permission bridge is required")
	}
	dir, err := os.MkdirTemp("", "cc-remote-claude-")
	if err != nil {
		return nil, err
	}
	settings, mcp, err := writeConfigs(dir, o)
	if err != nil {
		os.RemoveAll(dir)
		return nil, err
	}
	cmd := exec.Command(o.Executable, processArgs(o, settings, mcp)...)
	cmd.Dir = o.Cwd
	cmd.Env = runEnvironment(os.Environ(), o)
	configureProcess(cmd)
	stdin, err := cmd.StdinPipe()
	if err != nil {
		os.RemoveAll(dir)
		return nil, err
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		os.RemoveAll(dir)
		return nil, err
	}
	var stderr limitedBuffer
	cmd.Stderr = &stderr
	if err = cmd.Start(); err != nil {
		os.RemoveAll(dir)
		return nil, i18n.Errorf("start Claude Code: %w", "启动 Claude Code 失败：%w", err)
	}
	p := &Process{cmd: cmd, stdin: stdin, done: make(chan struct{}), tasks: map[string]bool{}}
	go func() {
		defer os.RemoveAll(dir)
		readErr := p.read(stdout, hooks)
		if readErr != nil {
			killProcessTree(cmd)
		}
		waitErr := cmd.Wait()
		p.mu.Lock()
		closed := p.closed
		p.mu.Unlock()
		err := readErr
		if err == nil && waitErr != nil && !closed {
			err = i18n.Errorf("Claude Code exited: %w: %s", "Claude Code 已退出：%w：%s", waitErr, strings.TrimSpace(stderr.String()))
		}
		if err == nil && !closed {
			err = errors.New(i18n.T("Claude Code exited unexpectedly", "Claude Code 意外退出"))
		}
		close(p.done)
		if hooks.Exit != nil {
			hooks.Exit(err)
		}
	}()
	return p, nil
}

// streamMeta holds the fields Process needs beyond parseEvent.
type streamMeta struct {
	Type     string          `json:"type"`
	Subtype  string          `json:"subtype"`
	IsReplay bool            `json:"isReplay"`
	Origin   json.RawMessage `json:"origin"`
	TaskID   string          `json:"task_id"`
	Patch    struct {
		Status string `json:"status"`
	} `json:"patch"`
	Message struct {
		Content json.RawMessage `json:"content"`
	} `json:"message"`
}

func (p *Process) read(stdout io.Reader, hooks ProcessHooks) error {
	scanner := bufio.NewScanner(stdout)
	scanner.Buffer(make([]byte, 64*1024), 16*1024*1024)
	for scanner.Scan() {
		line := append([]byte(nil), scanner.Bytes()...)
		var meta streamMeta
		if json.Unmarshal(line, &meta) != nil {
			continue // stray non-JSON output does not end a long-lived session
		}
		events, terminal, turnErr := parseEvent(line)
		p.trackTasks(meta)
		if meta.Type == "user" && meta.IsReplay {
			var content string
			if json.Unmarshal(meta.Message.Content, &content) != nil {
				// Merged messages (including prompts with attachments) may be
				// replayed as content blocks. Their text acknowledges the queue
				// just as a string does; ignoring it strands later messages.
				var blocks []struct {
					Type string `json:"type"`
					Text string `json:"text"`
				}
				if json.Unmarshal(meta.Message.Content, &blocks) != nil {
					continue
				}
				var texts []string
				for _, block := range blocks {
					if block.Type == "text" {
						texts = append(texts, block.Text)
					}
				}
				content = strings.Join(texts, "\n")
			}
			if content != "" {
				p.nowRead(content)
			}
			if content != "" && hooks.Replay != nil {
				hooks.Replay(content)
			}
			continue // already shown as the user's message
		}
		for _, e := range events {
			if hooks.Event != nil {
				if err := hooks.Event(e); err != nil {
					return err
				}
			}
		}
		if terminal && hooks.Result != nil {
			hooks.Result(turnErr, len(meta.Origin) > 0 && string(meta.Origin) != "null")
		}
	}
	return scanner.Err()
}

// trackTasks follows background tasks (agents running after their turn).
func (p *Process) trackTasks(meta streamMeta) {
	if meta.Type != "system" {
		return
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	switch {
	case meta.Subtype == "task_started" && meta.TaskID != "":
		p.tasks[meta.TaskID] = true
	case meta.Subtype == "task_notification":
		delete(p.tasks, meta.TaskID)
	case meta.Subtype == "task_updated" && meta.Patch.Status != "" && meta.Patch.Status != "running" && meta.Patch.Status != "pending":
		delete(p.tasks, meta.TaskID) // ended (completed, failed, killed) even if no notification follows
	}
}

func (p *Process) write(v any) error {
	b, err := json.Marshal(v)
	if err != nil {
		return err
	}
	p.writeMu.Lock()
	defer p.writeMu.Unlock()
	select {
	case <-p.done:
		return errors.New(i18n.T("Claude Code is not running", "Claude Code 未在运行"))
	default:
	}
	_, err = p.stdin.Write(append(b, '\n'))
	return err
}

// Send writes one user message; Claude runs it now or queues it.
func (p *Process) Send(text string) error {
	return p.write(map[string]any{"type": "user", "message": map[string]any{"role": "user", "content": text}})
}

// How long SendNow keeps asking Claude to background its running tools.
// Claude ignores the request for a command that has only just started (it
// still answers success), so one request is not enough.
const (
	nowRetryEvery = time.Second
	nowAttempts   = 15
)

// SendNow writes a message Claude reads at its next tool boundary and makes
// that boundary come now: the foreground commands and subagents the turn is
// waiting on are moved to the background, as Ctrl+B does in the terminal. They
// keep running and report back when they finish; nothing is killed. A turn
// that is only generating text has no boundary, so the message waits for it.
func (p *Process) SendNow(text string) error {
	done := make(chan struct{})
	p.mu.Lock()
	if p.nowDone != nil {
		close(p.nowDone) // an earlier one is superseded
	}
	p.nowText, p.nowDone = text, done
	p.mu.Unlock()
	if err := p.write(map[string]any{"type": "user", "priority": "next", "message": map[string]any{"role": "user", "content": text}}); err != nil {
		p.nowRead(text)
		return err
	}
	every := p.nowEvery
	if every == 0 {
		every = nowRetryEvery
	}
	go p.backgroundUntil(done, every)
	return nil
}

// backgroundUntil repeats the request until Claude has read the message.
func (p *Process) backgroundUntil(done <-chan struct{}, every time.Duration) {
	for range nowAttempts {
		err := p.write(map[string]any{"type": "control_request", "request_id": "background-" + newRequestID(), "request": map[string]any{"subtype": "background_tasks"}})
		if err != nil {
			return
		}
		select {
		case <-done:
			return
		case <-p.done:
			return
		case <-time.After(every):
		}
	}
}

// nowRead ends the background requests once Claude echoes the SendNow message
// (a merged echo contains it).
func (p *Process) nowRead(content string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.nowDone != nil && strings.Contains(content, p.nowText) {
		close(p.nowDone)
		p.nowText, p.nowDone = "", nil
	}
}

// Interrupt stops the running turn; the process and its context stay.
func (p *Process) Interrupt() error {
	return p.write(map[string]any{"type": "control_request", "request_id": "interrupt-" + newRequestID(), "request": map[string]any{"subtype": "interrupt"}})
}

// BackgroundTasks counts started background tasks without a final notification.
func (p *Process) BackgroundTasks() int {
	p.mu.Lock()
	defer p.mu.Unlock()
	return len(p.tasks)
}

// HasTask reports whether this process started task id and it has not ended.
func (p *Process) HasTask(id string) bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.tasks[id]
}

// Done is closed after the process exited.
func (p *Process) Done() <-chan struct{} { return p.done }

// Close ends the session: stdin is closed so Claude exits after flushing,
// then the process tree is killed if it does not exit promptly.
func (p *Process) Close() {
	p.mu.Lock()
	p.closed = true
	p.mu.Unlock()
	_ = p.stdin.Close() // not under writeMu: this also fails a write stuck on a full pipe
	select {
	case <-p.done:
	case <-afterCloseGrace():
		killProcessTree(p.cmd)
		<-p.done
	}
}

func newRequestID() string {
	b := make([]byte, 8)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}

// closeGrace is how long Close waits for Claude to exit after stdin closes.
var closeGrace = 5 * time.Second

func afterCloseGrace() <-chan time.Time { return time.After(closeGrace) }
