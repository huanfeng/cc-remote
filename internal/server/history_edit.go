package server

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net/http"
	"strings"
	"time"

	"cc-remote/internal/claude"
	"cc-remote/internal/codex"
	"cc-remote/internal/i18n"
	"cc-remote/internal/store"
)

type historyEditAnchor struct {
	AnchorSeq   int64  `json:"anchorSeq"`
	AnchorToken string `json:"anchorToken"`
}

func (a historyEditAnchor) valid() bool { return a.AnchorSeq > 0 && len(a.AnchorToken) == 64 }

type historyEditRequest struct {
	historyEditAnchor
	Token         string   `json:"token"`
	Text          string   `json:"text"`
	AttachmentIDs []string `json:"attachmentIds"`
	RequestID     string   `json:"requestId"`
}

type historyEditMessage struct {
	Kind        string   `json:"kind"`
	Text        string   `json:"text"`
	Attachments []string `json:"attachments,omitempty"`
}

type historyEditPreview struct {
	Token        string               `json:"token"`
	Messages     []historyEditMessage `json:"messages"`
	MessageCount int                  `json:"messageCount"`
	Pending      *historyEditRequest  `json:"pending,omitempty"`
}

func canEditHistory(x store.Session) bool {
	return x.Mode == "managed" && canForkSession(x)
}

func (s *Server) historyEditHead(ctx context.Context, x store.Session, native claude.NativeSession) string {
	if !canEditHistory(x) || native.Truncated {
		return ""
	}
	if x.Provider == "codex" {
		sameHome := native.ProfileID == x.ProfileID || native.ProfileID == "" && !isCodexAccountID(x.ProfileID)
		if native.CodexLatestTurnID != "" && sameHome &&
			(s.cfg.revertNativeSession != nil || codex.SupportsNativeRevert(ctx, s.cfg.CodexExecutable, native)) {
			return native.CodexLatestTurnID
		}
	} else if native.ClaudeLatestUserID != "" &&
		(s.cfg.revertNativeSession != nil || claude.SupportsNativeRevertVersion(s.claudeVersion().Version)) {
		return native.ClaudeLatestUserID
	}
	return ""
}

func historyEditStart(provider string, history []claude.Event) int {
	// Claude resumes from its latest compaction boundary. Older prompts can
	// still be used for a branch, but are outside the loaded rewind context.
	if provider == "claude" {
		for i := len(history) - 1; i >= 0; i-- {
			if history[i].Kind == "compact" {
				return i + 1
			}
		}
	}
	return 0
}

func historyEditConflict(l i18n.Lang) string {
	return l.T("This conversation point changed or is unavailable. Reload the history before editing.", "此会话位置已变化或不可用，请重新加载历史后再编辑。")
}

func historyEditPending(l i18n.Lang) string {
	return l.T("This conversation has an unfinished edit. Reopen the edited message and confirm the resend to finish it.", "此会话有一项尚未完成的编辑，请重新打开该消息并确认重发。")
}

// A pending edit may already have removed the native suffix. Keep ordinary
// sends and context changes out until this edit's transcript is reconciled.
func (s *Server) historyEditReady(w http.ResponseWriter, r *http.Request, id string) bool {
	_, err := s.store.PendingHistoryEdit(id)
	switch {
	case errors.Is(err, sql.ErrNoRows):
		return true
	case err == nil:
		fail(w, 409, historyEditPending(s.lang(r)))
	default:
		fail(w, 500, s.lang(r).T("Could not read the edit state", "无法读取编辑状态"))
	}
	return false
}

// The caller holds s.mu. Native history is checked separately because it may
// need to be read from disk.
func (s *Server) editSourceLocked(w http.ResponseWriter, r *http.Request, id string) (store.Session, bool) {
	l := s.lang(r)
	x, err := s.store.Get(id)
	switch {
	case errors.Is(err, sql.ErrNoRows):
		fail(w, 404, l.T("Session not found", "会话不存在"))
	case err != nil:
		fail(w, 500, l.T("Could not read the session", "无法读取会话"))
	case s.closing:
		fail(w, 503, l.T("The host is shutting down", "宿主正在关闭"))
	case !canEditHistory(x):
		fail(w, 409, l.T("This session supports sending edits in a new branch", "此会话支持在新分支发送编辑后的消息"))
	case s.updatingProvider == x.Provider:
		fail(w, 409, l.T("This provider is updating. Try again in a moment.", "该组件正在更新，请稍后重试。"))
	case s.forkSourceBusyLocked(x):
		fail(w, 409, l.T("Wait for the current turn to finish before editing this conversation", "请等当前轮次结束后再编辑此会话"))
	default:
		return x, true
	}
	return x, false
}

// planHistoryEdit binds the confirmation to the original thread, the selected
// turn and both the local and native tails. A fuzzy branch anchor is insufficient
// for deleting history in place.
func (s *Server) planHistoryEdit(ctx context.Context, x store.Session, anchor historyEditAnchor) (store.HistoryEditPlan, []store.Event, bool, error) {
	local, older, err := s.store.EventsPage(x.ID, 0, 10000, 0)
	if err != nil {
		return store.HistoryEditPlan{}, nil, false, err
	}
	if older || len(local) == 0 {
		return store.HistoryEditPlan{}, nil, false, store.ErrHistoryEditChanged
	}
	latest := local[len(local)-1].Seq
	pending, err := s.store.PendingHistoryEdit(x.ID)
	if err == nil {
		if pending.NativeID != x.ClaudeSessionID || pending.LatestSeq != latest || pending.AnchorSeq != anchor.AnchorSeq || pending.AnchorToken != anchor.AnchorToken {
			return store.HistoryEditPlan{}, nil, true, store.ErrHistoryEditChanged
		}
		return pending, local, true, nil
	}
	if !errors.Is(err, sql.ErrNoRows) {
		return store.HistoryEditPlan{}, nil, false, err
	}
	native, history, err := s.forkHistory(ctx, x.Provider, x.ClaudeSessionID)
	if err != nil {
		return store.HistoryEditPlan{}, nil, false, store.ErrHistoryEditChanged
	}
	head := s.historyEditHead(ctx, x, native)
	if head == "" {
		return store.HistoryEditPlan{}, nil, false, store.ErrHistoryEditChanged
	}
	projected := nativeEvents(native, history)
	anchors, exact := matchTrackedForkAnchors(local, projected)
	index := anchors[anchor.AnchorSeq] - 1
	if !exact || index < historyEditStart(x.Provider, history) || !projected[index].EditableInBranch || projected[index].BranchAnchor != anchor.AnchorToken {
		return store.HistoryEditPlan{}, nil, false, store.ErrHistoryEditChanged
	}
	plan := store.HistoryEditPlan{
		AnchorSeq: anchor.AnchorSeq, LatestSeq: latest, AnchorToken: anchor.AnchorToken, NativeID: x.ClaudeSessionID,
		BeforeTurnID: history[index].NativeAnchor, LatestTurnID: head, PredecessorTurnID: history[index].NativeParentAnchor,
	}
	plan.Token = historyEditFingerprint(plan)
	return plan, local, false, nil
}

func historyEditFingerprint(v any) string {
	data, _ := json.Marshal(v)
	return fmt.Sprintf("%x", sha256.Sum256(data))
}

func (s *Server) previewHistoryEdit(w http.ResponseWriter, r *http.Request) {
	var req historyEditAnchor
	if !decode(w, r, &req) {
		return
	}
	l := s.lang(r)
	if !req.valid() {
		fail(w, 400, l.T("Invalid history edit request", "无效的历史编辑请求"))
		return
	}
	s.mu.Lock()
	x, ok := s.editSourceLocked(w, r, r.PathValue("id"))
	s.mu.Unlock()
	if !ok {
		return
	}
	plan, events, pending, err := s.planHistoryEdit(r.Context(), x, req)
	if err != nil {
		s.failHistoryEditPlan(w, l, pending, err)
		return
	}
	preview := historyEditPreview{Token: plan.Token}
	if plan.Resend != nil {
		preview.Pending = &historyEditRequest{
			historyEditAnchor: req, Token: plan.Token, RequestID: plan.Resend.RequestID,
			Text: plan.Resend.Text, AttachmentIDs: plan.Resend.AttachmentIDs,
		}
	}
	for _, event := range events {
		if event.Seq < plan.AnchorSeq || !forkMessage(event.Kind) {
			continue
		}
		text := []rune(strings.Join(strings.Fields(event.Text), " "))
		if len(text) > 150 {
			text = append(text[:150], '…')
		}
		message := historyEditMessage{Kind: event.Kind, Text: string(text)}
		if event.Kind == "user" {
			var payload struct{ Attachments []attachment }
			if json.Unmarshal(event.Payload, &payload) == nil {
				for _, item := range payload.Attachments {
					message.Attachments = append(message.Attachments, item.Name)
				}
			}
		}
		preview.Messages = append(preview.Messages, message)
	}
	preview.MessageCount = len(preview.Messages)
	respond(w, 200, preview)
}

func (s *Server) failHistoryEditPlan(w http.ResponseWriter, l i18n.Lang, pending bool, err error) {
	if errors.Is(err, store.ErrHistoryEditChanged) {
		if pending {
			fail(w, 409, historyEditPending(l))
		} else {
			fail(w, 409, historyEditConflict(l))
		}
		return
	}
	fail(w, 500, l.T("Could not read the conversation history", "无法读取会话历史"))
}

func (s *Server) resendHistoryEdit(w http.ResponseWriter, r *http.Request) {
	var req historyEditRequest
	if !decode(w, r, &req) {
		return
	}
	l := s.lang(r)
	req.Text = strings.TrimSpace(req.Text)
	if req.AttachmentIDs == nil {
		req.AttachmentIDs = []string{}
	}
	if !req.valid() || len(req.Token) != 64 || !validSendID.MatchString(req.RequestID) ||
		(req.Text == "" && len(req.AttachmentIDs) == 0) || len(req.Text) > 1<<20 || len(req.AttachmentIDs) > maxAttachments {
		fail(w, 400, l.T("Invalid history edit request", "无效的历史编辑请求"))
		return
	}
	if fields := strings.Fields(req.Text); len(fields) > 0 {
		switch fields[0] {
		case "/compact", "/clear", "/new", "/reset", "/resume", "/rewind", "/undo", "/branch", "/fork":
			fail(w, 400, l.T("Enter a message to resend after editing", "请输入要重发的消息"))
			return
		}
	}
	id := r.PathValue("id")
	fingerprint := historyEditFingerprint(req)
	s.forkMu.Lock()
	defer s.forkMu.Unlock()
	if r.Context().Err() != nil {
		return
	}
	if receipt, err := s.store.HistoryEditReceipt(id, req.RequestID); err == nil {
		if receipt.Fingerprint != fingerprint {
			fail(w, 409, l.T("This edit request was already used with different input", "此编辑请求已用于其他输入"))
			return
		}
		respond(w, 202, map[string]any{"status": receipt.Status, "duplicate": true})
		return
	} else if !errors.Is(err, sql.ErrNoRows) {
		fail(w, 500, l.T("Could not read the edit state", "无法读取编辑状态"))
		return
	}
	s.mu.Lock()
	x, ok := s.editSourceLocked(w, r, id)
	if !ok {
		s.mu.Unlock()
		return
	}
	s.switching[id] = true
	s.closers.Add(1)
	defer s.closers.Done()
	var release func()
	if isCodexAccountID(x.ProfileID) {
		release = s.holdCodexAccountLocked(x.ProfileID)
		defer release()
	}
	s.mu.Unlock()
	defer func() {
		s.mu.Lock()
		delete(s.switching, id)
		s.mu.Unlock()
	}()

	plan, _, retry, err := s.planHistoryEdit(r.Context(), x, req.historyEditAnchor)
	if err != nil {
		s.failHistoryEditPlan(w, l, retry, err)
		return
	}
	if plan.Token != req.Token {
		fail(w, 409, historyEditConflict(l))
		return
	}
	if plan.Resend != nil && plan.Resend.Fingerprint != fingerprint {
		fail(w, 409, l.T("This edit already has a confirmed replacement. Reopen the confirmation to continue it.", "这次编辑已有确认过的替换内容，请重新打开确认框继续。"))
		return
	}
	prompt, payload, err := s.messageAttachments(l, id, req.Text, req.AttachmentIDs)
	if err != nil {
		fail(w, 400, err.Error())
		return
	}
	cwd, err := validateCwd(l, x.Cwd)
	if err != nil {
		fail(w, 400, err.Error())
		return
	}
	opts := claude.Options{Provider: x.Provider, Executable: s.cfg.ClaudeExecutable, ConfigDir: s.cfg.ClaudeConfigDir, SessionID: x.ClaudeSessionID, Cwd: cwd, Resume: true}
	if x.Provider == "codex" {
		opts.Executable, opts.ConfigDir = s.cfg.CodexExecutable, s.cfg.CodexConfigDir
	}
	prefs := s.effectivePreferences(x)
	opts.Model, opts.Effort, opts.PermissionMode = prefs.Model, prefs.Effort, prefs.PermissionMode
	if err := s.profileOptions(x, &opts); err != nil {
		fail(w, 409, i18n.Text(l, err))
		return
	}
	if r.Context().Err() != nil {
		return
	}
	s.mu.Lock()
	runtime := s.detachLocked(id)
	s.mu.Unlock()
	closeRuntime(runtime)
	if !retry {
		plan.Resend = &store.HistoryEditIntent{RequestID: req.RequestID, Fingerprint: fingerprint, Text: req.Text, AttachmentIDs: req.AttachmentIDs}
		if err := s.store.BeginHistoryEdit(id, plan); err != nil {
			s.failHistoryEditPlan(w, l, false, err)
			return
		}
	}
	// Finish the confirmed operation even when the browser disconnects.
	ctx, cancel := context.WithTimeout(context.WithoutCancel(r.Context()), 35*time.Second)
	defer cancel()
	revert := s.cfg.revertNativeSession
	if revert == nil {
		revert = claude.RevertNativeSession
		if x.Provider == "codex" {
			revert = codex.RevertNativeSession
		}
	}
	if err = revert(ctx, opts, plan.BeforeTurnID, plan.LatestTurnID, plan.PredecessorTurnID, retry); err != nil {
		if !retry && !errors.Is(err, codex.ErrNativeRevertUncertain) && !errors.Is(err, claude.ErrNativeRevertUncertain) {
			if clearErr := s.store.CancelHistoryEdit(id); clearErr != nil {
				log.Printf("cancel history edit %s: %v", id, clearErr)
			}
		}
		if !retry && errors.Is(err, claude.ErrNativeRevertUnsupported) {
			fail(w, 409, l.T("Claude could not rewind to this message. Choose Send in new branch.", "Claude 无法回退到这条消息，请选择「在新分支发送」。"))
			return
		}
		if errors.Is(err, codex.ErrNativeRevertStale) || errors.Is(err, codex.ErrNativeRevertUnsupported) ||
			errors.Is(err, claude.ErrNativeRevertStale) || errors.Is(err, claude.ErrNativeRevertUnsupported) {
			s.failHistoryEditPlan(w, l, retry, store.ErrHistoryEditChanged)
			return
		}
		log.Printf("revert %s history %s: %v", x.Provider, id, err)
		fail(w, 502, l.T("Could not confirm the conversation edit. Retry the resend.", "无法确认历史编辑是否完成，请重试发送。"))
		return
	}
	s.mu.Lock()
	if s.closing {
		s.mu.Unlock()
		fail(w, 503, historyEditPending(l))
		return
	}
	if err = s.store.CommitHistoryEdit(id, req.RequestID, fingerprint, req.Text, payload); err != nil {
		s.mu.Unlock()
		log.Printf("save history edit %s: %v", id, err)
		fail(w, 500, historyEditPending(l))
		return
	}
	rt := s.runtimeLocked(x)
	s.enqueueLocked(rt, outgoing{QueuedMessage: queueMessage(req.Text, payload, req.RequestID, false), prompt: prompt, recorded: true})
	s.sent.remember(id, req.RequestID, "running")
	s.mu.Unlock()
	respond(w, 202, map[string]string{"status": "running"})
}
