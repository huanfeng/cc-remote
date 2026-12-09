// Package agy runs Google's Antigravity CLI (agy) through its Agent Client
// Protocol server (`agy acp`): newline-delimited JSON-RPC 2.0 over stdio.
package agy

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

const startupTimeout = 30 * time.Second

type message struct {
	ID     json.RawMessage `json:"id,omitempty"`
	Method string          `json:"method,omitempty"`
	Params json.RawMessage `json:"params,omitempty"`
	Result json.RawMessage `json:"result,omitempty"`
	Error  *rpcError       `json:"error,omitempty"`
}

type rpcError struct {
	Code    int    `json:"code"`
	Message string `json:"message"`
}

func (e *rpcError) Error() string { return fmt.Sprintf("agy RPC %d: %s", e.Code, e.Message) }

// tail keeps the end of a stream for error messages.
type tail struct {
	mu   sync.Mutex
	data []byte
}

func (t *tail) Write(p []byte) (int, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.data = append(t.data, p...)
	if len(t.data) > 32*1024 {
		t.data = append([]byte(nil), t.data[len(t.data)-32*1024:]...)
	}
	return len(p), nil
}

func (t *tail) String() string { t.mu.Lock(); defer t.mu.Unlock(); return string(t.data) }

type client struct {
	cmd       *exec.Cmd
	stdin     io.WriteCloser
	ctx       context.Context
	cancel    context.CancelFunc
	done      chan struct{}
	wmu       sync.Mutex
	mu        sync.Mutex
	next      int64
	pending   map[string]chan message
	err       error
	closing   bool
	stderr    tail
	onMessage func(message)
	onExit    func(error)
}

// ResolveExecutable finds agy on PATH without invoking a shell.
func ResolveExecutable(executable string) (string, error) {
	if executable == "" {
		executable = "agy"
	}
	p, err := exec.LookPath(executable)
	if err != nil {
		return "", err
	}
	return filepath.Abs(p)
}

// Command prepares an agy invocation with the host's environment rules.
func Command(executable string, args ...string) (*exec.Cmd, error) {
	p, err := ResolveExecutable(executable)
	if err != nil {
		return nil, err
	}
	cmd := exec.Command(p, args...)
	cmd.Env = Environment()
	configureProcess(cmd)
	return cmd, nil
}

// Environment is the child environment: the host's own, minus variables that
// would leak this program's or Claude Code's state into agy.
func Environment() []string {
	var env []string
	for _, entry := range os.Environ() {
		key, _, _ := strings.Cut(entry, "=")
		key = strings.ToUpper(key)
		if strings.HasPrefix(key, "CC_REMOTE_") || key == "CLAUDECODE" {
			continue
		}
		env = append(env, entry)
	}
	return env
}

// startClient launches `agy acp`. onMessage receives server requests and
// notifications on the reader goroutine, one at a time and in order; it must
// not block on a server request's answer (answer those from a goroutine).
func startClient(executable, cwd string, onMessage func(message), onExit func(error)) (*client, error) {
	cmd, err := Command(executable, "acp")
	if err != nil {
		return nil, err
	}
	cmd.Dir = cwd
	stdin, err := cmd.StdinPipe()
	if err != nil {
		return nil, err
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		stdin.Close()
		return nil, err
	}
	ctx, cancel := context.WithCancel(context.Background())
	c := &client{cmd: cmd, stdin: stdin, ctx: ctx, cancel: cancel, done: make(chan struct{}), pending: map[string]chan message{}, onMessage: onMessage, onExit: onExit}
	cmd.Stderr = &c.stderr
	if err = cmd.Start(); err != nil {
		cancel()
		stdin.Close()
		stdout.Close()
		return nil, fmt.Errorf("start agy: %w", err)
	}
	go c.read(stdout)
	return c, nil
}

func (c *client) read(stdout io.Reader) {
	s := bufio.NewScanner(stdout)
	s.Buffer(make([]byte, 64*1024), 16*1024*1024)
	var readErr error
	for s.Scan() {
		line := s.Bytes()
		if len(strings.TrimSpace(string(line))) == 0 {
			continue
		}
		var m message
		if err := json.Unmarshal(line, &m); err != nil {
			readErr = fmt.Errorf("invalid agy protocol message: %w", err)
			break
		}
		if m.Method == "" && len(m.ID) > 0 {
			c.mu.Lock()
			ch := c.pending[string(m.ID)]
			delete(c.pending, string(m.ID))
			c.mu.Unlock()
			if ch != nil {
				ch <- m
			}
			continue
		}
		if c.onMessage != nil {
			c.onMessage(m)
		} else if len(m.ID) > 0 {
			_ = c.reject(m.ID)
		}
	}
	if readErr == nil {
		readErr = s.Err()
	}
	// Terminate the tree before Wait so a lingering descendant holding the
	// pipes cannot hang shutdown.
	c.cancel()
	killProcessTree(c.cmd)
	waitErr := c.cmd.Wait()
	c.mu.Lock()
	if !c.closing {
		switch {
		case readErr != nil:
			c.err = readErr
		case waitErr != nil:
			c.err = fmt.Errorf("agy exited: %w", waitErr)
		default:
			c.err = errors.New("agy exited unexpectedly")
		}
		if detail := strings.TrimSpace(c.stderr.String()); detail != "" {
			c.err = fmt.Errorf("%w: %s", c.err, lastLines(detail, 8))
		}
	}
	err := c.err
	c.mu.Unlock()
	close(c.done)
	if c.onExit != nil {
		c.onExit(err)
	}
}

func lastLines(s string, n int) string {
	lines := strings.Split(strings.ReplaceAll(s, "\r\n", "\n"), "\n")
	if len(lines) > n {
		lines = lines[len(lines)-n:]
	}
	return strings.Join(lines, "\n")
}

func (c *client) write(v any) error {
	b, err := json.Marshal(v)
	if err != nil {
		return err
	}
	c.wmu.Lock()
	defer c.wmu.Unlock()
	select {
	case <-c.ctx.Done():
		return errors.New("agy is not running")
	default:
	}
	_, err = c.stdin.Write(append(b, '\n'))
	return err
}

// begin writes a request and returns a function that waits for its response.
// Splitting the two lets a caller know when the request has been sent, which
// session/cancel needs: a cancel sent before its prompt is ignored.
func (c *client) begin(method string, params any) (wait func(ctx context.Context, out any) error, err error) {
	c.mu.Lock()
	c.next++
	id := c.next
	key := fmt.Sprint(id)
	ch := make(chan message, 1)
	c.pending[key] = ch
	c.mu.Unlock()
	drop := func() { c.mu.Lock(); delete(c.pending, key); c.mu.Unlock() }
	if err := c.write(map[string]any{"jsonrpc": "2.0", "id": id, "method": method, "params": params}); err != nil {
		drop()
		return nil, err
	}
	return func(ctx context.Context, out any) error {
		select {
		case m := <-ch:
			if m.Error != nil {
				return m.Error
			}
			if out != nil && len(m.Result) > 0 {
				return json.Unmarshal(m.Result, out)
			}
			return nil
		case <-ctx.Done():
			drop()
			return ctx.Err()
		case <-c.done:
			drop()
			c.mu.Lock()
			defer c.mu.Unlock()
			if c.err != nil {
				return c.err
			}
			return errors.New("agy is not running")
		}
	}, nil
}

// call sends a request and waits for its response. A cancelled ctx stops the
// wait only; it does not abort the request on the server (use session/cancel).
func (c *client) call(ctx context.Context, method string, params, out any) error {
	wait, err := c.begin(method, params)
	if err != nil {
		return err
	}
	return wait(ctx, out)
}

func (c *client) notify(method string, params any) error {
	return c.write(map[string]any{"jsonrpc": "2.0", "method": method, "params": params})
}

func (c *client) respond(id json.RawMessage, result any) error {
	return c.write(map[string]any{"jsonrpc": "2.0", "id": id, "result": result})
}

func (c *client) reject(id json.RawMessage) error {
	return c.write(map[string]any{"jsonrpc": "2.0", "id": id, "error": map[string]any{"code": -32601, "message": "Method not supported"}})
}

func (c *client) close() {
	c.mu.Lock()
	c.closing = true
	c.mu.Unlock()
	c.cancel()
	_ = c.stdin.Close()
	killProcessTree(c.cmd)
}
