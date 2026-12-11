package server

import (
	"database/sql"
	"errors"
	"net/http"
	"strings"
	"time"

	"cc-remote/internal/claude"
	"cc-remote/internal/store"
)

// switchMode converts an idle Claude session between managed and terminal.
// Both modes read and write the same native JSONL, so only the process that
// serves the next message changes. The next send starts it with --resume.
func (s *Server) switchMode(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Mode string `json:"mode"`
	}
	if !decode(w, r, &req) {
		return
	}
	l := s.lang(r)
	if req.Mode != "managed" && req.Mode != "terminal" {
		fail(w, 400, l.T("Mode must be managed or terminal", "模式必须是 managed 或 terminal"))
		return
	}
	id := r.PathValue("id")
	s.configMu.Lock()
	defer s.configMu.Unlock()
	s.mu.Lock()
	x, err := s.store.Get(id)
	if err != nil {
		s.mu.Unlock()
		fail(w, 404, l.T("Session not found", "会话不存在"))
		return
	}
	codexToManaged := x.Provider == "codex" && x.Mode == "terminal" && req.Mode == "managed"
	if x.Provider != "claude" && !codexToManaged {
		s.mu.Unlock()
		fail(w, 409, l.T("Only Claude Code sessions can switch mode, and Codex terminals can switch to managed", "只有 Claude Code 会话支持切换模式；Codex 终端可以切换为托管"))
		return
	}
	if codexToManaged && (!x.Resume || !channelUUID.MatchString(x.ClaudeSessionID)) {
		s.mu.Unlock()
		fail(w, 409, l.T("This Codex terminal has no conversation yet; send the first message before switching", "这个 Codex 终端还没有对话，请先发出第一条消息再切换"))
		return
	}
	if x.Mode == req.Mode {
		s.decorate(&x)
		s.mu.Unlock()
		respond(w, 200, x)
		return
	}
	if s.switching[id] {
		s.mu.Unlock()
		fail(w, 409, "正在切换配置")
		return
	}
	if ts := s.terminals[id]; codexToManaged && ts != nil && ts.codexLive != nil && ts.codexLive.Running {
		s.mu.Unlock()
		fail(w, 409, l.T("Stop the running work before switching mode: ", "请先停止运行中的任务再切换模式：")+"Codex 正在运行")
		return
	}
	if reason := s.modeSwitchBusyLocked(x); reason != "" {
		s.mu.Unlock()
		fail(w, 409, l.T("Stop the running work before switching mode: ", "请先停止运行中的任务再切换模式：")+reason)
		return
	}
	if _, err := s.store.PendingHistoryEdit(id); !errors.Is(err, sql.ErrNoRows) {
		s.mu.Unlock()
		if err == nil {
			fail(w, http.StatusLocked, historyEditPending(l))
		} else {
			fail(w, http.StatusInternalServerError, l.T("Could not read the edit state", "无法读取编辑状态"))
		}
		return
	}
	rt, ts := s.procs[id], s.terminals[id]
	s.switching[id] = true
	if rt != nil {
		s.detachLocked(id)
	}
	if ts != nil {
		ts.closing = true // stays registered until terminalExited finishes cleanup
	}
	s.mu.Unlock()

	stopped := make(chan struct{})
	s.closers.Add(1)
	go func() {
		defer s.closers.Done()
		defer close(stopped)
		closeRuntime(rt)
		if rt != nil && rt.proc != nil {
			<-rt.proc.Done()
		}
		if ts != nil {
			ts.runner.Close(terminalCloseWait)
			<-ts.cleaned
		}
	}()
	timer := time.NewTimer(15 * time.Second)
	defer timer.Stop()
	select {
	case <-stopped:
	case <-timer.C:
		go func() { <-stopped; s.mu.Lock(); delete(s.switching, id); s.mu.Unlock() }()
		fail(w, 504, l.T("The old process has not stopped yet; the mode was not changed", "旧进程尚未停止，未切换模式；清理完成后可重试"))
		return
	}

	// Entering terminal mode: events a managed session already stored must not
	// be imported again when the terminal syncs the same JSONL.
	var keys []string
	if req.Mode == "terminal" {
		if _, events, err := claude.NativeHistory(s.cfg.ClaudeConfigDir, strings.ToLower(x.ClaudeSessionID)); err == nil {
			keys = transcriptKeys(strings.ToLower(x.ClaudeSessionID)+":", events)
		}
	}

	// A Codex terminal keeps no events of its own: its conversation lives in the
	// rollout. Bring it into the session so the managed view shows it.
	var imported []claude.Event
	if codexToManaged {
		_, events, err := s.codexNativeHistory(r.Context(), strings.ToLower(x.ClaudeSessionID))
		if err != nil {
			s.mu.Lock()
			delete(s.switching, id)
			s.mu.Unlock()
			fail(w, 502, l.T("Could not read the Codex conversation: ", "无法读取 Codex 对话：")+err.Error())
			return
		}
		imported = events
	}

	s.mu.Lock()
	defer s.mu.Unlock()
	delete(s.switching, id)
	if len(imported) > 0 {
		if have, err := s.store.Events(id, 0); err == nil {
			for _, e := range have {
				if e.Kind == "user" || e.Kind == "assistant" {
					imported = nil
					break
				}
			}
		}
		for _, v := range imported {
			if _, err := s.store.AppendAt(id, v.Kind, v.Text, v.Payload, v.CreatedAt); err != nil {
				fail(w, 500, l.T("Could not save the history", "无法保存历史"))
				return
			}
		}
	}
	if err := s.store.SwitchMode(id, req.Mode, keys); err != nil {
		fail(w, 500, l.T("Could not save the mode", "无法保存会话模式"))
		return
	}
	_, _ = s.store.Append(id, "status", modeSwitchNotice(req.Mode), nil)
	x, _ = s.store.Get(id)
	s.decorate(&x)
	respond(w, 200, x)
}

// modeSwitchBusyLocked names what keeps an idle-only switch from happening.
func (s *Server) modeSwitchBusyLocked(x store.Session) string {
	if x.Status == "running" || x.Status == "waiting" || s.runs[x.ID] != nil {
		return "会话正在运行"
	}
	for _, p := range s.requests {
		if p.sessionID == x.ID {
			return "有待处理的审批或提问"
		}
	}
	if rt := s.procs[x.ID]; rt != nil && (len(rt.sent) > 0 || rt.approvals > 0 || rt.proc != nil && rt.proc.BackgroundTasks() > 0) {
		return "有排队消息或后台任务"
	}
	if ts := s.terminals[x.ID]; ts != nil && len(ts.queued) > 0 {
		return "终端有排队消息"
	}
	return ""
}

func modeSwitchNotice(mode string) string {
	if mode == "terminal" {
		return "已切换为终端模式。下次发送时用 claude --resume 在终端中继续同一段对话。"
	}
	return "已切换为托管模式。下次发送时恢复同一段对话。"
}

// transcriptKeys returns the sync keys the terminal would record for events.
func transcriptKeys(prefix string, events []claude.Event) []string {
	occur := map[string]int{}
	keys := make([]string, 0, len(events)+1)
	keys = append(keys, store.TranscriptV2Key)
	for _, ev := range events {
		keys = append(keys, transcriptEventKey(prefix, ev, occur))
	}
	return keys
}
