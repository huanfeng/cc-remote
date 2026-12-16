package server

import (
	"cc-remote/internal/engine"
	"cc-remote/internal/i18n"
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"time"

	"cc-remote/internal/claude"
	"cc-remote/internal/codex"
	"cc-remote/internal/store"
	"cc-remote/internal/terminal"
)

func queueMessage(text string, payload json.RawMessage, sendID string, deferred bool) store.QueuedMessage {
	m := store.QueuedMessage{Text: text, Payload: payload}
	if deferred {
		m.ID = sendID
		if m.ID == "" {
			m.ID = store.ID()
		}
	}
	return m
}

// queuedItemLocked only returns messages still owned by the host. An item
// handed to the CLI cannot be recalled atomically and must never be edited.
func (s *Server) queuedItemLocked(id, messageID string) (*outgoing, *terminalQueued) {
	if rt := s.procs[id]; rt != nil {
		for i := len(rt.sent) - rt.unwritten; i < len(rt.sent); i++ {
			m := &rt.sent[i]
			if m.ID == messageID && m.deferred && m.Delivery == "" {
				return m, nil
			}
		}
	}
	if ts := s.terminals[id]; ts != nil {
		for i := range ts.queued {
			q := &ts.queued[i]
			if q.message.ID == messageID && q.held {
				return nil, q
			}
		}
	}
	return nil, nil
}

func (s *Server) removeQueuedItemLocked(id, messageID string) {
	if rt := s.procs[id]; rt != nil {
		for i := len(rt.sent) - rt.unwritten; i < len(rt.sent); i++ {
			if rt.sent[i].ID == messageID {
				rt.sent = append(rt.sent[:i:i], rt.sent[i+1:]...)
				rt.unwritten--
				s.settleLocked(rt)
				return
			}
		}
	}
	if ts := s.terminals[id]; ts != nil {
		for i, q := range ts.queued {
			if q.message.ID == messageID {
				ts.queued = append(ts.queued[:i:i], ts.queued[i+1:]...)
				return
			}
		}
	}
}

func queueConflict(w http.ResponseWriter, r *http.Request, s *Server) {
	fail(w, 409, s.lang(r).T("This message is already being delivered or consumed; refresh the queue", "此消息已开始投递或处理，请刷新待发送区"))
}

func (s *Server) withdrawQueueMessage(w http.ResponseWriter, r *http.Request) {
	s.mu.Lock()
	defer s.mu.Unlock()
	id, mid := r.PathValue("id"), r.PathValue("messageId")
	m, q := s.queuedItemLocked(id, mid)
	// Unknown delivery is a dismissible warning, separate from work queued
	// for scheduling. It must never block later normal messages.
	if m == nil && q == nil && r.Method == http.MethodDelete {
		if rt := s.procs[id]; rt != nil {
			for i, warning := range rt.uncertain {
				if warning.ID == mid {
					rt.uncertain = append(rt.uncertain[:i:i], rt.uncertain[i+1:]...)
					respond(w, 200, map[string]any{"message": warning})
					return
				}
			}
		}
	}
	if m == nil && q == nil {
		queueConflict(w, r, s)
		return
	}
	var message store.QueuedMessage
	if m != nil {
		message = m.QueuedMessage
	} else {
		message = q.message
	}
	s.removeQueuedItemLocked(id, mid)
	if rt := s.procs[id]; rt != nil {
		s.writeLocked(rt)
	}
	respond(w, 200, map[string]any{"message": message})
}

// Edit in place so attachments and the ordering among other clients survive.
func (s *Server) updateQueueMessage(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Text string `json:"text"`
	}
	if !decode(w, r, &req) {
		return
	}
	req.Text = strings.TrimSpace(req.Text)
	if len(req.Text) > 1<<20 || strings.HasPrefix(req.Text, "/") {
		fail(w, 400, s.lang(r).T("Edit requires ordinary text, at most 1 MiB", "编辑内容需要是普通文本，最多 1 MiB"))
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	id, mid := r.PathValue("id"), r.PathValue("messageId")
	m, q := s.queuedItemLocked(id, mid)
	if m == nil && q == nil {
		queueConflict(w, r, s)
		return
	}
	var message *store.QueuedMessage
	if m != nil {
		message = &m.QueuedMessage
	} else {
		message = &q.message
	}
	// Commands and skills need their original conversion path, not a text edit.
	if strings.HasPrefix(message.Text, "/") {
		fail(w, 409, "Commands cannot be edited in the queue")
		return
	}
	var payload struct {
		Attachments []attachment `json:"attachments"`
	}
	if len(message.Payload) > 0 && json.Unmarshal(message.Payload, &payload) != nil {
		fail(w, 409, "Invalid queued attachment metadata")
		return
	}
	if req.Text == "" && len(payload.Attachments) == 0 {
		fail(w, 400, "Message is empty")
		return
	}
	ids := make([]string, len(payload.Attachments))
	for i, a := range payload.Attachments {
		ids[i] = a.ID
	}
	prompt, nextPayload, err := s.messageAttachments(s.lang(r), id, req.Text, ids)
	if err != nil {
		fail(w, 400, err.Error())
		return
	}
	message.Text, message.Payload = req.Text, nextPayload
	if m != nil {
		m.prompt = prompt
	} else {
		q.text = terminal.CleanText(prompt)
	}
	respond(w, 200, map[string]any{"message": message})
}

// Deliver one held terminal item. The terminal writer serializes the actual
// paste; once queued to it, that item is no longer editable.
func (s *Server) drainTerminalQueueLocked(ts *terminalSession) {
	for i := range ts.queued {
		q := &ts.queued[i]
		if !q.held {
			return
		} // a preceding paste is still awaiting consumption
		dispatchedAt := time.Now()
		select {
		case ts.send <- terminalSubmission{text: q.text}:
			q.held = false
			q.dispatchedAt = dispatchedAt
			q.message.Editable, q.message.CanSendNow = false, false
		default:
		}
		return
	}
}

func (s *Server) sendQueueMessage(w http.ResponseWriter, r *http.Request) {
	id, mid := r.PathValue("id"), r.PathValue("messageId")
	// A cold version query can spawn the CLI. Keep it outside the session lock.
	var checkedTerminal *terminalSession
	var terminalSendNow, bindingSafe bool
	if x, err := s.store.Get(id); err == nil && x.Mode == "terminal" && x.Provider == "claude" {
		terminalSendNow = claude.SupportsSendNowVersion(s.claudeVersion().Version)
		if terminalSendNow {
			s.mu.Lock()
			checkedTerminal = s.terminals[id]
			s.mu.Unlock()
			if checkedTerminal != nil {
				bindingSafe = claude.AllowsDefaultSendNow(checkedTerminal.claudeConfigDir)
			}
		}
	}
	s.mu.Lock()
	// Queue ID is the operation ID: a lost reply may be queried by repeating
	// this endpoint, without sending into a new turn.
	operation := "queue:" + mid
	if status, ok := s.sent.seen(id, operation); ok {
		s.mu.Unlock()
		if status == "queue-delivered" {
			respond(w, 202, map[string]any{"status": status, "duplicate": true})
			return
		}
		steerFailure(w, 409, "unknown", s.lang(r).T("Delivery is pending or unknown; it will not be repeated", "投递尚未确认，不会重复发送"))
		return
	}
	m, q := s.queuedItemLocked(id, mid)
	if m == nil && q == nil {
		s.mu.Unlock()
		queueConflict(w, r, s)
		return
	}
	if q != nil {
		if !terminalSendNow {
			s.mu.Unlock()
			fail(w, 409, s.lang(r).T("Send now requires Claude Code 2.1.275 or later", "立即发送需要 Claude Code 2.1.275 或更高版本"))
			return
		}
		ts := s.terminals[id]
		if ts != checkedTerminal {
			s.mu.Unlock()
			queueConflict(w, r, s)
			return
		}
		if !bindingSafe {
			s.mu.Unlock()
			fail(w, 409, s.lang(r).T("Cannot safely use Ctrl+X Ctrl+S with the current Claude Code keybindings.json. The message remains queued.", "当前 Claude Code 的 keybindings.json 无法确认 Ctrl+X Ctrl+S 可用于立即发送，消息仍在队列中"))
			return
		}
		if x, err := s.store.Get(id); err != nil || x.Status == "waiting" {
			s.mu.Unlock()
			fail(w, 409, "Answer the open dialog first")
			return
		}
		for _, pending := range s.requests {
			if pending.connection == ts.conn {
				s.mu.Unlock()
				fail(w, 409, "Answer the open question first")
				return
			}
		}
		dispatchedAt := time.Now()
		select {
		case ts.send <- terminalSubmission{text: q.text, now: true}:
			q.held = false
			q.dispatchedAt = dispatchedAt
			q.message.Editable, q.message.CanSendNow = false, false
			s.sent.remember(id, operation, "queue-delivered")
			s.mu.Unlock()
			respond(w, 202, map[string]string{"status": "queue-delivered"})
		default:
			s.mu.Unlock()
			fail(w, 409, "The terminal writer is busy")
		}
		return
	}
	rt := s.procs[id]
	if rt.proc == nil || rt.steering || rt.stopping || rt.approvals > 0 || !rt.turn {
		s.mu.Unlock()
		queueConflict(w, r, s)
		return
	}
	if rt.provider == engine.Claude {
		// Claude's input stream is its native delivery path. Keep the entry
		// until the replay confirms consumption, just as with native typing.
		// Move only the selected item ahead of the host-held tail. The
		// remaining deferred messages retain their relative order.
		promoteLocked(rt, mid, "now")
		s.sent.remember(id, operation, "queue-delivered")
		s.writeLocked(rt)
		s.mu.Unlock()
		respond(w, 202, map[string]string{"status": "queue-delivered"})
		return
	}
	proc, ok := rt.proc.(engine.Steerer)
	if !ok || len(m.Payload) > 0 || strings.HasPrefix(m.Text, "/") {
		s.mu.Unlock()
		fail(w, 409, "This message cannot be added to the current task")
		return
	}
	text := m.Text
	m.Delivery = "pending"
	rt.steering = true
	s.sent.remember(id, operation, "queue-pending")
	s.mu.Unlock()
	err := proc.Steer(text)
	s.mu.Lock()
	defer s.mu.Unlock()
	rt.steering = false
	if s.procs[id] != rt || rt.stopping {
		// processExit already preserved the input and owns its settlement.
		// An acknowledgement must not record it again or mutate a replacement.
		status := "queue-unknown"
		if err == nil {
			status = "queue-delivered"
		}
		s.sent.remember(id, operation, status)
		s.settleLocked(rt)
		if err == nil {
			respond(w, 202, map[string]string{"status": status})
		} else {
			steerFailure(w, 409, "unknown", s.lang(r).T("The process exited before delivery could be confirmed", "进程已退出，无法确认投递结果"))
		}
		return
	}
	if errors.Is(err, codex.ErrSteerRejected) {
		delete(s.sent, sendKey(id, operation))
		for i := range rt.sent {
			if rt.sent[i].ID == mid {
				rt.sent[i].Delivery = ""
			}
		}
		s.writeLocked(rt)
		steerFailure(w, 409, "rejected", s.lang(r).T("The current task did not accept this instruction", "当前任务未接受此指令"))
		return
	}
	if err != nil {
		for i := range rt.sent {
			if rt.sent[i].ID == mid {
				warning := rt.sent[i].QueuedMessage
				warning.Delivery = "unknown"
				warning.Editable, warning.CanSendNow = false, false
				rt.uncertain = append(rt.uncertain, warning)
				break
			}
		}
		s.removeQueuedItemLocked(id, mid)
		s.sent.remember(id, operation, "queue-unknown")
		_, _ = s.store.Append(id, "error", s.lang(r).T("An additional instruction's delivery was not confirmed; it will not be resent automatically.", "一条追加指令的送达未确认，不会自动重发。"), nil)
		s.writeLocked(rt)
		s.settleLocked(rt)
		steerFailure(w, 409, "unknown", s.lang(r).T("Delivery is unknown; this item will not be resent automatically", "送达状态未知，此消息不会自动重复发送"))
		return
	}
	s.removeQueuedItemLocked(id, mid)
	payload, _ := json.Marshal(map[string]string{"delivery": "steered"})
	_, saveErr := s.store.Append(id, "user", text, payload)
	s.sent.remember(id, operation, "queue-delivered")
	s.writeLocked(rt)
	s.settleLocked(rt)
	if saveErr != nil {
		fail(w, 500, "Instruction delivered but could not be saved; retry the same queue ID")
		return
	}
	respond(w, 202, map[string]string{"status": "queue-delivered"})
}

// promoteLocked moves one message the host still holds ahead of the others and
// releases it for writing; the rest keep their order. dispatch is "now" (read at
// the next tool boundary, brought forward) or "interrupt" (the caller stops the
// running turn).
func promoteLocked(rt *sessionRuntime, mid, dispatch string) {
	start := len(rt.sent) - rt.unwritten
	for i := start; i < len(rt.sent); i++ {
		if rt.sent[i].ID != mid {
			continue
		}
		next := rt.sent[i]
		next.deferred = false
		next.Dispatch = dispatch
		// A command (/compact, a skill) has its own handling; only plain
		// messages are pushed in ahead of the running tool.
		next.now = dispatch == "now" && !strings.HasPrefix(next.Text, "/")
		copy(rt.sent[start+1:i+1], rt.sent[start:i])
		rt.sent[start] = next
		return
	}
}

// interruptQueueMessage stops the running turn and sends the chosen queued
// message right after it (Claude Code, managed). Unlike send now, the running
// command is ended, which is also the only way to get ahead of a reply that is
// being written. The other held messages stay behind it, as after a stop.
func (s *Server) interruptQueueMessage(w http.ResponseWriter, r *http.Request) {
	id, mid := r.PathValue("id"), r.PathValue("messageId")
	s.mu.Lock()
	operation := "queue-interrupt:" + mid
	if status, ok := s.sent.seen(id, operation); ok {
		s.mu.Unlock()
		if status == "queue-delivered" {
			respond(w, 202, map[string]any{"status": status, "duplicate": true})
			return
		}
		steerFailure(w, 409, "unknown", s.lang(r).T("Delivery is pending or unknown; it will not be repeated", "投递尚未确认，不会重复发送"))
		return
	}
	m, _ := s.queuedItemLocked(id, mid)
	rt := s.procs[id]
	if m == nil || rt == nil || rt.provider != engine.Claude || rt.proc == nil || rt.steering || rt.stopping || rt.interrupting || !rt.turn {
		s.mu.Unlock()
		queueConflict(w, r, s)
		return
	}
	promoteLocked(rt, mid, "interrupt")
	s.sent.remember(id, operation, "queue-delivered")
	s.interruptLocked(rt)
	s.writeLocked(rt)
	s.mu.Unlock()
	respond(w, 202, map[string]string{"status": "queue-delivered"})
}

// Keep attachment metadata when recording an uncertain instruction.
func queueDeliveryPayload(raw json.RawMessage, delivery string) json.RawMessage {
	payload := map[string]any{}
	_ = json.Unmarshal(raw, &payload)
	if payload == nil {
		payload = map[string]any{}
	}
	payload["delivery"] = delivery
	out, _ := json.Marshal(payload)
	return out
}

func (s *Server) preserveQueueWarningsLocked(rt *sessionRuntime) {
	if len(rt.uncertain) == 0 {
		return
	}
	for _, m := range rt.uncertain {
		_, _ = s.store.Append(rt.id, "user", m.Text, queueDeliveryPayload(m.Payload, "unknown"))
	}
	rt.uncertain = nil
	_, _ = s.store.Append(rt.id, "error", i18n.T("An additional instruction's delivery was not confirmed; it will not be resent automatically.", "一条追加指令的送达未确认，不会自动重发。"), nil)
}
