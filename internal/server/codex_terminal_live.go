package server

import (
	"context"
	"log"
	"net/http"
	"strings"
	"time"

	"cc-remote/internal/codex"
	"cc-remote/internal/store"
	"cc-remote/internal/terminal"
)

// codexLiveEvery is how often a Codex terminal's rollout is read for status.
var codexLiveEvery = time.Second

// codexTitleEvery is how many status reads pass between title lookups.
const codexTitleEvery = 5

// watchCodexLive keeps ts.codexLive current. A Codex terminal has no hooks, so
// the rollout the TUI appends to is the only structured source of its state.
func (s *Server) watchCodexLive(ts *terminalSession) {
	tick := time.NewTicker(codexLiveEvery)
	defer tick.Stop()
	var thread, dir string
	var ticks int
	for {
		select {
		case <-ts.runner.Done():
			return
		case <-tick.C:
		}
		s.mu.Lock()
		x, err := s.store.Get(ts.id)
		s.mu.Unlock()
		if err != nil || !channelUUID.MatchString(x.ClaudeSessionID) {
			continue // not bound to a thread yet
		}
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		if x.ClaudeSessionID != thread || dir == "" {
			home, err := s.codexNativeHomeForThread(ctx, x.ClaudeSessionID)
			if err != nil {
				cancel()
				continue
			}
			thread, dir = x.ClaudeSessionID, home.dir
		}
		live, err := codex.NativeLiveStatus(ctx, dir, thread)
		cancel()
		if err != nil {
			dir = "" // the thread may have moved; look again next time
			continue
		}
		// Codex names the thread itself after the first message; follow it the
		// way a Claude terminal follows its hook title. Renames are rare.
		if ticks%codexTitleEvery == 0 {
			if title := codex.NativeTitle(dir, thread); title != "" {
				s.mu.Lock()
				if x.Title != title {
					if err := s.store.SetTitle(ts.id, title); err != nil {
						log.Printf("Codex terminal %s title: %v", ts.id, err)
					}
				}
				s.mu.Unlock()
			}
		}
		ticks++
		s.mu.Lock()
		ts.codexLive = &live
		ts.pruneCodexSendingLocked()
		s.mu.Unlock()
	}
}

// decorateCodexTerminal shows what the rollout says about a running terminal.
func decorateCodexTerminal(x *store.Session, live *codex.NativeLive) {
	if live == nil {
		return
	}
	if live.Running {
		x.Status = "running"
	} else if x.Status == "running" || x.Status == "" {
		x.Status = "completed"
	}
	percent := 0.0
	if live.ContextSize > 0 {
		percent = float64(live.ContextTokens) * 100 / float64(live.ContextSize)
	}
	x.Live = &store.LiveStatus{
		Model: live.Model, ModelID: live.Model, Effort: live.Effort,
		ContextTokens: live.ContextTokens, ContextSize: live.ContextSize, ContextPercent: percent,
	}
}

// codexSendingGrace is how long a message sent to an idle Codex terminal is
// shown as sent before the rollout is trusted to contain it.
const codexSendingGrace = 3 * time.Second

// codexTerminalMessageLocked pastes a web message into the Codex TUI. Codex
// queues messages sent during a turn itself, so the host keeps no queue; a
// message sent to an idle terminal is shown at once until the rollout has it.
func (s *Server) codexTerminalMessageLocked(w http.ResponseWriter, r *http.Request, x store.Session, prompt string, message store.QueuedMessage) (string, bool) {
	ts := s.terminals[x.ID]
	if ts == nil || ts.closing || ts.runner.Exited() {
		fail(w, 409, s.lang(r).T("The Codex terminal is offline; reconnect it first", "Codex 终端已离线，请先重新连接"))
		return "", false
	}
	prompt = terminal.CleanText(prompt)
	if strings.TrimSpace(prompt) == "" {
		fail(w, 400, s.lang(r).T("Message is empty", "消息为空"))
		return "", false
	}
	select {
	case ts.send <- terminalSubmission{text: prompt}:
	default:
		fail(w, 429, s.lang(r).T("Too many messages are waiting; try again in a moment", "待发送的消息过多，请稍后再试"))
		return "", false
	}
	status := "running"
	if ts.codexLive != nil && ts.codexLive.Running {
		status = "queued" // Codex holds it until the turn ends
	} else if !strings.HasPrefix(prompt, "/") {
		turn := ""
		if ts.codexLive != nil {
			turn = ts.codexLive.TurnID
		}
		message.Sending = true
		ts.queued = append(ts.queued, terminalQueued{text: prompt, message: message, dispatchedAt: time.Now(), turnAtSend: turn})
	}
	respond(w, 202, map[string]string{"status": status})
	return status, true
}

// codexTerminalWriter pastes web messages one after another.
func (s *Server) codexTerminalWriter(ts *terminalSession) {
	for {
		select {
		case submission := <-ts.send:
			if err := ts.runner.Paste(submission.text); err != nil {
				log.Printf("Codex terminal %s: %v", ts.id, err)
			}
		case <-ts.runner.Done():
			return
		}
	}
}

// pruneCodexSendingLocked drops shown-as-sent messages once the TUI started a
// new turn for them (the rollout has the message by then) or they went stale.
func (ts *terminalSession) pruneCodexSendingLocked() {
	kept := ts.queued[:0]
	for _, q := range ts.queued {
		age := time.Since(q.dispatchedAt)
		turned := ts.codexLive != nil && ts.codexLive.TurnID != q.turnAtSend
		if age < 30*time.Second && !(turned && age > codexSendingGrace) {
			kept = append(kept, q)
		}
	}
	ts.queued = kept
}
