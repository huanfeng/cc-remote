package agy

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"sync"

	"cc-remote/internal/engine"
)

// Provider is the engine ID agy sessions are stored under.
const Provider = engine.Agy

// Permission modes agy accepts for a session.
var permissionModes = map[string]bool{"default": true, "accept-edits": true, "auto": true, "plan": true}

// Process is an `agy acp` server kept running between turns, driving one
// ACP session. It implements engine.Process, engine.Configurer.
type Process struct {
	options engine.Options
	hooks   engine.ProcessHooks
	rpc     *client

	callbackMu sync.Mutex // serializes hook callbacks, in stream order

	mu               sync.Mutex
	sessionID        string
	loading          bool // session/load replays history; drop it
	history          bool // session/load replays history; keep it as events
	user             strings.Builder // replayed user message being collected
	thought          strings.Builder // reasoning since the last flush
	queue            chan string
	queued           int
	turn             bool // a prompt is being run or about to be sent
	promptSent       bool
	interruptPending bool
	text             strings.Builder // assistant text since the last flush
	messages         int
	started          map[string]bool // tool calls announced
	finished         map[string]bool // tool calls with a result
	requests         map[string]context.CancelFunc
	answers          map[string]outcome // what the user did with a question, by tool call

	want, base, current settings
}

// settings are the session config options agy exposes: model, thought level
// (effort) and mode (permission mode).
type settings struct{ model, effort, mode string }

// StartProcess starts agy and opens (or, with Resume, loads) the session. A
// new session's ID is chosen by agy and reported in a "session" event.
func StartProcess(o engine.Options, h engine.ProcessHooks) (*Process, error) {
	if o.PermissionMode != "" && !permissionModes[o.PermissionMode] {
		return nil, fmt.Errorf("unsupported agy permission mode %q", o.PermissionMode)
	}
	if o.Resume && o.SessionID == "" {
		return nil, errors.New("agy resume requires a session ID")
	}
	if err := engine.ValidateBridge(o.BridgeURL, o.BridgeToken); err != nil {
		return nil, err
	}
	p := &Process{options: o, hooks: h, queue: make(chan string, 256), started: map[string]bool{}, finished: map[string]bool{}, requests: map[string]context.CancelFunc{}, answers: map[string]outcome{}}
	p.want = settings{model: o.Model, effort: o.Effort, mode: o.PermissionMode}
	p.want.model, p.want.effort = splitModel(p.want.model, p.want.effort)
	startupFinished := make(chan struct{})
	ready := false
	defer close(startupFinished)
	c, err := startClient(o.Executable, o.Cwd, p.handle, func(err error) {
		<-startupFinished
		if !ready {
			return
		}
		p.cancelRequests()
		p.callbackMu.Lock()
		defer p.callbackMu.Unlock()
		if h.Exit != nil {
			h.Exit(err)
		}
	})
	if err != nil {
		return nil, err
	}
	p.rpc = c
	fail := func(err error) (*Process, error) { c.close(); return nil, err }
	ctx, cancel := context.WithTimeout(c.ctx, startupTimeout)
	defer cancel()
	// Form elicitation is how agy asks questions; without it they arrive as plain text.
	capabilities := map[string]any{"elicitation": map[string]any{"form": map[string]any{}}}
	if err = c.call(ctx, "initialize", map[string]any{"protocolVersion": 1, "clientCapabilities": capabilities}, nil); err != nil {
		return fail(fmt.Errorf("initialize agy: %w", err))
	}
	var opened struct {
		SessionID     string         `json:"sessionId"`
		ConfigOptions []configOption `json:"configOptions"`
	}
	if o.Resume {
		p.mu.Lock()
		p.sessionID, p.loading = o.SessionID, true
		p.mu.Unlock()
		err = c.call(ctx, "session/load", map[string]any{"sessionId": o.SessionID, "cwd": o.Cwd, "mcpServers": []any{}}, &opened)
		p.mu.Lock()
		p.loading = false
		p.mu.Unlock()
	} else {
		err = c.call(ctx, "session/new", map[string]any{"cwd": o.Cwd, "mcpServers": []any{}}, &opened)
	}
	if err != nil {
		return fail(err)
	}
	if opened.SessionID == "" {
		opened.SessionID = o.SessionID
	}
	if opened.SessionID == "" {
		return fail(errors.New("agy returned an empty session ID"))
	}
	p.mu.Lock()
	p.sessionID = opened.SessionID
	p.current = currentSettings(opened.ConfigOptions)
	p.base = p.current
	p.mu.Unlock()
	if err = p.applySettings(ctx); err != nil {
		return fail(err)
	}
	p.mu.Lock()
	cur := p.current
	p.mu.Unlock()
	if err = p.emit("session", "", map[string]any{"session_id": opened.SessionID, "provider": string(Provider), "model": cur.model, "modelId": cur.model, "effort": cur.effort, "permissionMode": cur.mode}); err != nil {
		return fail(err)
	}
	go p.runQueue()
	ready = true
	return p, nil
}

type configOption struct {
	ID           string `json:"id"`
	CurrentValue string `json:"currentValue"`
}

func currentSettings(opts []configOption) settings {
	var s settings
	for _, o := range opts {
		switch o.ID {
		case "model":
			s.model = o.CurrentValue
		case "thought_level":
			s.effort = o.CurrentValue
		case "mode":
			s.mode = o.CurrentValue
		}
	}
	return s
}

// efforts are agy's thought levels; `agy models` lists them as a suffix of the
// model ID (gemini-4-neon-high), the protocol keeps them apart.
var efforts = []string{"xhigh", "medium", "high", "low"}

// splitModel separates a combined model ID into base model and effort. An
// explicit effort wins over the suffix.
func splitModel(model, effort string) (string, string) {
	for _, e := range efforts {
		if base, ok := strings.CutSuffix(model, "-"+e); ok && base != "" {
			if effort == "" {
				effort = e
			}
			return base, effort
		}
	}
	return model, effort
}

// applySettings pushes wanted settings the session does not have yet. An empty
// wanted value restores what the session started with.
func (p *Process) applySettings(ctx context.Context) error {
	p.mu.Lock()
	sid, want, base, cur := p.sessionID, p.want, p.base, p.current
	p.mu.Unlock()
	for _, x := range []struct {
		id, want, base string
		cur            *string
	}{
		{"model", want.model, base.model, &cur.model},
		{"thought_level", want.effort, base.effort, &cur.effort},
		{"mode", want.mode, base.mode, &cur.mode},
	} {
		target := x.want
		if target == "" {
			target = x.base
		}
		if target == "" || target == *x.cur {
			continue
		}
		if err := p.rpc.call(ctx, "session/set_config_option", map[string]any{"sessionId": sid, "configId": x.id, "value": target}, nil); err != nil {
			return fmt.Errorf("set agy %s to %q: %w", x.id, target, err)
		}
		*x.cur = target
	}
	p.mu.Lock()
	p.current = cur
	p.mu.Unlock()
	return nil
}

// Configure changes the next turn's model and effort without a restart.
func (p *Process) Configure(model, effort string) {
	model, effort = splitModel(model, effort)
	p.mu.Lock()
	defer p.mu.Unlock()
	p.want.model, p.want.effort = model, effort
}

func (p *Process) emit(kind, text string, payload any) error {
	b, err := json.Marshal(payload)
	if err != nil {
		return err
	}
	p.callbackMu.Lock()
	defer p.callbackMu.Unlock()
	if p.hooks.Event != nil {
		return p.hooks.Event(engine.Event{Kind: kind, Text: text, Payload: b})
	}
	return nil
}

func (p *Process) result(err error) {
	p.callbackMu.Lock()
	defer p.callbackMu.Unlock()
	if p.hooks.Result != nil {
		p.hooks.Result(err, false)
	}
}

// Send queues a user message; turns run one at a time.
func (p *Process) Send(text string) error {
	select {
	case <-p.rpc.ctx.Done():
		return errors.New("agy is not running")
	default:
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	select {
	case p.queue <- text:
		p.queued++
		return nil
	default:
		return errors.New("agy message queue is full")
	}
}

func (p *Process) runQueue() {
	for {
		var text string
		select {
		case <-p.rpc.ctx.Done():
			return
		case text = <-p.queue:
		}
		p.mu.Lock()
		p.queued--
		p.turn, p.promptSent = true, false
		sid := p.sessionID
		p.mu.Unlock()
		p.callbackMu.Lock()
		if p.hooks.Replay != nil {
			p.hooks.Replay(text)
		}
		p.callbackMu.Unlock()
		stop, err := p.runTurn(sid, text)
		p.mu.Lock()
		p.turn, p.promptSent, p.interruptPending = false, false, false
		p.mu.Unlock()
		p.cancelRequests()
		p.result(err)
		if stop {
			p.rpc.close()
			return
		}
	}
}

// runTurn runs one prompt. stop reports an ambiguous failure after which the
// connection must not be reused.
func (p *Process) runTurn(sid, text string) (stop bool, err error) {
	ctx, cancel := context.WithTimeout(p.rpc.ctx, startupTimeout)
	err = p.applySettings(ctx)
	cancel()
	if err != nil {
		return false, err
	}
	p.mu.Lock()
	cur := p.current
	p.mu.Unlock()
	if err = p.emit("status", "configuration", map[string]any{"subtype": "configuration", "provider": string(Provider), "model": cur.model, "modelId": cur.model, "effort": cur.effort, "permissionMode": cur.mode}); err != nil {
		return true, err
	}
	wait, err := p.rpc.begin("session/prompt", map[string]any{"sessionId": sid, "prompt": []any{map[string]any{"type": "text", "text": text}}})
	if err != nil {
		return true, err
	}
	p.mu.Lock()
	p.promptSent = true
	cancelNow := p.interruptPending
	p.interruptPending = false
	p.mu.Unlock()
	if cancelNow {
		_ = p.rpc.notify("session/cancel", map[string]any{"sessionId": sid})
	}
	var response struct {
		StopReason string         `json:"stopReason"`
		Usage      map[string]any `json:"usage"`
	}
	if err = wait(p.rpc.ctx, &response); err != nil {
		var rpcErr *rpcError
		return !errors.As(err, &rpcErr), err
	}
	if e := p.flushText(); e != nil {
		return true, e
	}
	var turnErr error
	if response.StopReason != "end_turn" {
		turnErr = fmt.Errorf("agy turn %s", response.StopReason)
	}
	if e := p.emit("result", "", map[string]any{"is_error": turnErr != nil, "status": response.StopReason, "usage": response.Usage}); e != nil {
		return true, e
	}
	return false, turnErr
}

// Interrupt cancels the running turn. Before the prompt is on the wire the
// request is remembered and sent right after it.
func (p *Process) Interrupt() error {
	p.mu.Lock()
	sid, sent, turn := p.sessionID, p.promptSent, p.turn
	if turn && !sent || !turn && p.queued > 0 {
		p.interruptPending = true
	}
	p.mu.Unlock()
	p.cancelRequests()
	if !sent || !turn {
		return nil
	}
	return p.rpc.notify("session/cancel", map[string]any{"sessionId": sid})
}

func (p *Process) BackgroundTasks() int  { return 0 }
func (p *Process) HasTask(string) bool   { return false }
func (p *Process) Done() <-chan struct{} { return p.rpc.done }
func (p *Process) Close()                { p.cancelRequests(); p.rpc.close() }

func (p *Process) cancelRequests() {
	p.mu.Lock()
	defer p.mu.Unlock()
	for k, cancel := range p.requests {
		cancel()
		delete(p.requests, k)
	}
}
