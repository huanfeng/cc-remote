package agy

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"

	"cc-remote/internal/engine"
)

// handle receives everything agy sends unprompted. Notifications are applied
// in order; permission requests and questions wait for the user, so they run on
// their own.
func (p *Process) handle(m message) {
	if len(m.ID) > 0 {
		switch m.Method {
		case "session/request_permission":
			go p.handlePermission(m)
		case "elicitation/create":
			go p.handleElicitation(m)
		default:
			_ = p.rpc.reject(m.ID)
		}
		return
	}
	if m.Method != "session/update" {
		return
	}
	if err := p.update(m.Params); err != nil {
		p.rpc.close() // an event that cannot be stored must not be silently dropped
	}
}

type block struct {
	Type string `json:"type"`
	Text string `json:"text"`
}

func (p *Process) update(params json.RawMessage) error {
	var env struct {
		SessionID string          `json:"sessionId"`
		Update    json.RawMessage `json:"update"`
	}
	if json.Unmarshal(params, &env) != nil {
		return nil
	}
	p.mu.Lock()
	skip := p.loading || (p.sessionID != "" && env.SessionID != "" && env.SessionID != p.sessionID)
	p.mu.Unlock()
	if skip {
		return nil
	}
	var u struct {
		Kind    string          `json:"sessionUpdate"`
		Content json.RawMessage `json:"content"`
		Used    int             `json:"used"`
		Size    int             `json:"size"`
		Title   string          `json:"title"`
	}
	if json.Unmarshal(env.Update, &u) != nil {
		return nil
	}
	if p.history && u.Kind != "user_message_chunk" {
		if err := p.flushUser(); err != nil {
			return err
		}
	}
	switch u.Kind {
	case "user_message_chunk":
		if !p.history {
			return nil // live turns record the user's message themselves
		}
		if err := p.flushText(); err != nil {
			return err
		}
		p.mu.Lock()
		p.user.WriteString(userChunkText(u.Content))
		p.mu.Unlock()
		return nil
	case "agent_message_chunk":
		var b block
		if json.Unmarshal(u.Content, &b) != nil || b.Text == "" {
			return nil
		}
		if err := p.flushThought(); err != nil {
			return err
		}
		p.mu.Lock()
		p.text.WriteString(b.Text)
		p.mu.Unlock()
		if p.history {
			return nil // a transcript has no stream to animate
		}
		return p.emit("assistant_delta", b.Text, nil)
	case "agent_thought_chunk":
		var b block
		if json.Unmarshal(u.Content, &b) != nil || b.Text == "" {
			return nil
		}
		p.mu.Lock()
		speaking := p.text.Len() > 0
		p.mu.Unlock()
		if speaking { // the message before this thought is complete
			if err := p.flushText(); err != nil {
				return err
			}
		}
		p.mu.Lock()
		p.thought.WriteString(b.Text)
		p.mu.Unlock()
		return nil
	case "tool_call", "tool_call_update":
		return p.tool(u.Kind, env.Update)
	case "usage_update":
		if p.history {
			return nil
		}
		return p.emit("status", "usage", map[string]any{"subtype": "usage", "tokenUsage": map[string]any{"last": map[string]any{"totalTokens": u.Used}, "modelContextWindow": u.Size}})
	case "session_info_update":
		if p.history {
			return nil
		}
		if title := strings.TrimSpace(u.Title); title != "" {
			return p.emit("title", title, nil)
		}
	}
	return nil // plans and command lists are not shown yet
}

// flushThought records the reasoning collected so far.
func (p *Process) flushThought() error {
	p.mu.Lock()
	text := strings.TrimSpace(p.thought.String())
	p.thought.Reset()
	p.mu.Unlock()
	if text == "" {
		return nil
	}
	return p.emit("thinking", text, nil)
}

// flushText ends the current assistant message with its complete text, which
// the page uses to finalize the streamed bubble.
func (p *Process) flushText() error {
	if err := p.flushThought(); err != nil {
		return err
	}
	p.mu.Lock()
	text := p.text.String()
	p.text.Reset()
	if text != "" {
		p.messages++
	}
	id := fmt.Sprintf("agy-msg-%d", p.messages)
	p.mu.Unlock()
	if text == "" {
		return nil
	}
	return p.emit("assistant", text, map[string]any{"id": id, "type": "agentMessage", "text": text})
}

// userChunkText is the text of one replayed user message part. Files the user
// referenced come back as links; they are shown by name, like an @ mention.
func userChunkText(raw json.RawMessage) string {
	var c struct {
		Type string `json:"type"`
		Text string `json:"text"`
		Name string `json:"name"`
		URI  string `json:"uri"`
	}
	if json.Unmarshal(raw, &c) != nil {
		return ""
	}
	switch {
	case c.Text != "":
		return c.Text
	case c.Type == "resource_link" && c.Name != "":
		return "@" + c.Name + " "
	case c.Type == "resource_link" && c.URI != "":
		return "@" + c.URI + " "
	}
	return ""
}

// flushUser ends the replayed user message being collected.
func (p *Process) flushUser() error {
	p.mu.Lock()
	text := strings.TrimSpace(p.user.String())
	p.user.Reset()
	p.mu.Unlock()
	if text == "" {
		return nil
	}
	return p.emit("user", text, nil)
}

type toolUpdate struct {
	ToolCallID string         `json:"toolCallId"`
	Name       string         `json:"name"`
	Status     string         `json:"status"`
	Kind       string         `json:"kind"`
	Title      string         `json:"title"`
	Args       map[string]any `json:"args"`
	RawOutput  any            `json:"rawOutput"` // an object live, a string when replayed
	Content    []struct {
		Content struct {
			Text string `json:"text"`
		} `json:"content"`
	} `json:"content"`
}

func (p *Process) tool(kind string, raw json.RawMessage) error {
	var t toolUpdate
	if json.Unmarshal(raw, &t) != nil || t.ToolCallID == "" {
		return nil
	}
	name, input := displayTool(t.Name, t.Args)
	p.mu.Lock()
	started, finished := p.started[t.ToolCallID], p.finished[t.ToolCallID]
	p.mu.Unlock()
	if !started && !finished {
		// Text before a tool call is its own message.
		if err := p.flushText(); err != nil {
			return err
		}
		p.mu.Lock()
		p.started[t.ToolCallID] = true
		p.mu.Unlock()
		if err := p.emit("tool", "", map[string]any{"id": t.ToolCallID, "name": name, "input": input}); err != nil {
			return err
		}
	}
	if (t.Status != "completed" && t.Status != "failed") || finished {
		return nil
	}
	p.mu.Lock()
	p.finished[t.ToolCallID] = true
	answered, asked := p.answers[t.ToolCallID]
	delete(p.answers, t.ToolCallID)
	p.mu.Unlock()
	var parts []string
	for _, c := range t.Content {
		if c.Content.Text != "" {
			parts = append(parts, c.Content.Text)
		}
	}
	text := strings.Join(parts, "\n")
	if text == "" {
		switch out := t.RawOutput.(type) {
		case string:
			text = out
		case map[string]any:
			text, _ = out["output"].(string)
		}
	}
	failed := t.Status == "failed"
	if asked { // agy's own result does not say what was answered
		text, failed = answered.text, failed || answered.declined
	}
	return p.emit("tool_result", text, map[string]any{"tool_use_id": t.ToolCallID, "content": text, "is_error": failed})
}

// knownArgs are the argument names this adapter understands per mapped tool;
// required ones must be present as strings. A call with anything else is shown
// unmapped, with every argument, so what the user approves is what agy runs.
var knownArgs = map[string]struct{ required, optional []string }{
	"run_command": {[]string{"CommandLine"}, []string{"Cwd", "WaitMsBeforeAsync", "toolSummary"}},
	"write_file":  {[]string{"Path", "Content"}, []string{"Overwrite", "toolSummary"}},
	"read_file":   {[]string{"Path"}, []string{"toolSummary"}},
}

// toolInput maps agy's tools onto the names and inputs the page already knows
// from the other engines. Tools it has no mapping for, and calls whose
// arguments it does not fully understand, keep their own name and arguments.
// ok is false when a mapped tool lacks a required string argument; such a call
// must not be approved.
func toolInput(name string, args map[string]any) (mapped string, input map[string]any, ok bool) {
	if args == nil {
		args = map[string]any{}
	}
	known, isMapped := knownArgs[name]
	if !isMapped {
		return name, args, true
	}
	for _, k := range known.required {
		if v, isString := args[k].(string); !isString || v == "" && k != "Content" {
			return name, args, false
		}
	}
	allowed := map[string]bool{}
	for _, k := range append(append([]string{}, known.required...), known.optional...) {
		allowed[k] = true
	}
	for k := range args {
		if !allowed[k] {
			return name, args, true
		}
	}
	switch name {
	case "run_command":
		in := map[string]any{"command": args["CommandLine"]}
		if cwd, has := args["Cwd"]; has {
			in["cwd"] = cwd
		}
		return "Bash", in, true
	case "write_file":
		return "Write", map[string]any{"file_path": args["Path"], "content": args["Content"]}, true
	}
	return "Read", map[string]any{"file_path": args["Path"]}, true
}

// handlePermission asks the web user and answers agy. Anything but an explicit
// allow, including a failed bridge or an interrupted turn, refuses.
func (p *Process) handlePermission(m message) {
	var req struct {
		ToolCall toolUpdate `json:"toolCall"`
		Options  []struct {
			ID   string `json:"optionId"`
			Kind string `json:"kind"`
		} `json:"options"`
	}
	if json.Unmarshal(m.Params, &req) != nil {
		_ = p.rpc.reject(m.ID)
		return
	}
	pick := func(kind string) string {
		for _, o := range req.Options {
			if o.Kind == kind {
				return o.ID
			}
		}
		return ""
	}
	ctx, cancel := context.WithCancel(p.rpc.ctx)
	defer cancel()
	key := string(m.ID)
	p.mu.Lock()
	p.requests[key] = cancel
	p.mu.Unlock()
	name, input, understood := toolInput(req.ToolCall.Name, req.ToolCall.Args)
	// The card goes by the name the transcript shows, which pairs them; an input
	// toolInput would not map still lists every argument.
	if shown, _ := displayTool(req.ToolCall.Name, req.ToolCall.Args); understood {
		name = shown
	}
	var answer engine.BridgeAnswer
	err := errors.New("tool call is malformed")
	if understood {
		answer, err = engine.AskBridge(ctx, p.options, "approval", name, input)
	}
	p.mu.Lock()
	_, pending := p.requests[key]
	delete(p.requests, key)
	p.mu.Unlock()
	outcome := map[string]any{"outcome": "cancelled"}
	if pending { // not cancelled by an interrupt or shutdown
		want := "reject_once"
		if err == nil && answer.Decision == "allow" {
			want = "allow_once"
		}
		if id := pick(want); id != "" {
			outcome = map[string]any{"outcome": "selected", "optionId": id}
		}
	}
	_ = p.rpc.respond(m.ID, map[string]any{"outcome": outcome})
}
