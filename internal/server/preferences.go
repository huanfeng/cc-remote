package server

import (
	"cc-remote/internal/engine"
	"encoding/json"
	"errors"
	"log"
	"net/http"
	"slices"
	"strings"

	"cc-remote/internal/claude"
	"cc-remote/internal/i18n"
	"cc-remote/internal/prefs"
	"cc-remote/internal/store"
)

type preferencesBody struct {
	prefs.Preferences
	Revision         string `json:"revision"`
	ConfirmDangerous bool   `json:"confirmDangerous,omitempty"`
}

// Called under s.configMu.
func (s *Server) savePreferences(l i18n.Lang, next prefs.Preferences, revision string, confirm bool) (preferencesBody, error) {
	old, _, err := prefs.LoadProvider(s.cfg.DataDir, next.Provider)
	if err != nil {
		return preferencesBody{}, err
	}
	if next.PermissionMode != old.PermissionMode && prefs.Dangerous(next.PermissionMode) && !confirm {
		return preferencesBody{}, errConfirmDangerous(l)
	}
	saved, rev, err := prefs.SaveProvider(s.cfg.DataDir, next.Provider, next, revision)
	return preferencesBody{Preferences: saved, Revision: rev}, err
}

func (s *Server) preferences(w http.ResponseWriter, r *http.Request) {
	provider, ok := requestProvider(w, r)
	if !ok {
		return
	}
	if r.Method == http.MethodGet {
		s.configMu.Lock()
		p, rev, err := prefs.LoadProvider(s.cfg.DataDir, provider)
		s.configMu.Unlock()
		if err != nil {
			fail(w, 500, i18n.Text(s.lang(r), err))
			return
		}
		respond(w, 200, preferencesBody{Preferences: p, Revision: rev})
		return
	}
	var req preferencesBody
	if !decode(w, r, &req) {
		return
	}
	req.Provider = provider
	s.configMu.Lock()
	result, err := s.savePreferences(s.lang(r), req.Preferences, req.Revision, req.ConfirmDangerous)
	s.configMu.Unlock()
	if err != nil {
		status := 400
		if errors.Is(err, prefs.ErrConflict) {
			status = 409
		}
		fail(w, status, i18n.Text(s.lang(r), err))
		return
	}
	respond(w, 200, result)
}

type overrideRequest struct {
	PermissionMode   *string `json:"permissionMode"`
	Model            *string `json:"model"`
	Effort           *string `json:"effort"`
	ConfirmDangerous bool    `json:"confirmDangerous"`
	// Archived archives the session (true) or brings it back (false).
	Archived *bool `json:"archived"`
}

// apply merges the requested fields into x and validates the result.
func (o overrideRequest) apply(l i18n.Lang, x *store.Session) error {
	before := x.PermissionMode
	if o.PermissionMode != nil {
		x.PermissionMode = *o.PermissionMode
	}
	if o.Model != nil {
		x.Model = strings.TrimSpace(*o.Model)
	}
	if o.Effort != nil {
		x.Effort = *o.Effort
	}
	if err := sessionOverrides(*x).Validate(); err != nil {
		return err
	}
	if x.PermissionMode != before && prefs.Dangerous(x.PermissionMode) && !o.ConfirmDangerous {
		return errConfirmDangerous(l)
	}
	return nil
}

func sessionOverrides(x store.Session) prefs.Preferences {
	return prefs.Preferences{Provider: x.Provider, PermissionMode: x.PermissionMode, Model: x.Model, Effort: x.Effort}
}

// noteSettings records in the transcript each of the session's model, effort
// and permission mode that changed, as effective values ("" is the engine's
// default), so the web shows "model: sonnet → opus" where it happened.
func (s *Server) noteSettings(base prefs.Preferences, before, after store.Session) {
	b, a := base.Over(sessionOverrides(before)), base.Over(sessionOverrides(after))
	for _, f := range [][3]string{{"model", b.Model, a.Model}, {"effort", b.Effort, a.Effort}, {"permission-mode", b.PermissionMode, a.PermissionMode}} {
		if f[1] == f[2] {
			continue
		}
		payload, _ := json.Marshal(map[string]any{"setting": map[string]string{"name": f[0], "from": f[1], "to": f[2]}})
		if _, err := s.store.Append(after.ID, "setting", "", payload); err != nil {
			log.Printf("note setting: %v", err)
		}
	}
}

// effectivePreferences resolves session override, then cc-remote preferences.
// Empty fields leave the choice to Claude's own configuration.
func (s *Server) effectivePreferences(x store.Session) prefs.Preferences {
	p, _, err := prefs.LoadProvider(s.cfg.DataDir, x.Provider)
	if err != nil {
		log.Printf("preferences: %v", err)
	}
	return p.Over(sessionOverrides(x))
}

func (s *Server) patchSession(w http.ResponseWriter, r *http.Request) {
	var req struct {
		overrideRequest
		Title  *string `json:"title"`
		Pinned *bool   `json:"pinned"`
	}
	if !decode(w, r, &req) {
		return
	}
	l := s.lang(r)
	if req.Title != nil {
		title := strings.TrimSpace(*req.Title)
		if title == "" || len(title) > 300 {
			fail(w, 400, l.T("Session name must contain between 1 and 300 UTF-8 bytes", "会话名称不能为空，且不能超过 300 个 UTF-8 字节"))
			return
		}
		req.Title = &title
	}
	id := r.PathValue("id")
	s.configMu.Lock()
	defer s.configMu.Unlock()
	s.mu.Lock()
	defer s.mu.Unlock()
	x, err := s.store.Get(id)
	if err != nil {
		fail(w, 404, s.lang(r).T("Session not found", "会话不存在"))
		return
	}
	hasOverrides := req.Model != nil || req.Effort != nil || req.PermissionMode != nil
	if x.Provider == "codex" && x.Mode == "terminal" && hasOverrides {
		fail(w, 409, s.lang(r).T("Use native options to configure a Codex terminal", "请通过 Codex 原生参数配置终端"))
		return
	}
	before := x
	if err = req.apply(s.lang(r), &x); err != nil {
		fail(w, 400, i18n.Text(s.lang(r), err))
		return
	}
	// Check the live state and save the archive under the lock used to start terminals.
	var terminalToClose *terminalSession
	if req.Archived != nil && *req.Archived {
		terminalToClose = s.terminals[id]
		if terminalToClose != nil && r.URL.Query().Get("skipRunningTerminal") == "1" {
			fail(w, 409, l.T("This session still has an open terminal", "此会话的终端仍在运行"))
			return
		}
		if s.switching[id] {
			fail(w, 409, l.T("The session is changing configuration; try again shortly", "正在切换配置，请稍后重试"))
			return
		}
		s.decorate(&x)
		busy := x.Status == "running" || x.Status == "waiting"
		if !busy && terminalToClose != nil && !terminalToClose.closing {
			tasks, err := s.sessionTasksForRuntime(id, nil, terminalToClose.started)
			if err != nil {
				fail(w, 500, l.T("Could not read tasks", "无法读取任务"))
				return
			}
			busy = slices.ContainsFunc(tasks, func(t taskInfo) bool { return t.Status == "running" }) ||
				slices.ContainsFunc(terminalToClose.queued, func(m terminalQueued) bool { return !m.held })
		}
		if busy {
			fail(w, 409, l.T("Wait for the session to finish before archiving it", "请等待会话完成后再归档"))
			return
		}
	}
	err = s.store.UpdateSessionSettings(x, req.Title, req.Archived, req.Pinned)
	if err != nil {
		if errors.Is(err, store.ErrPinnedSessionArchive) {
			fail(w, 409, l.T("Unpin this session before archiving it", "请先取消置顶，再归档此会话"))
			return
		}
		fail(w, 500, l.T("Could not save session settings", "无法保存会话设置"))
		return
	}
	if terminalToClose != nil {
		s.closeTerminalAsync(terminalToClose)
	}
	x, err = s.store.Get(id)
	if err != nil {
		fail(w, 404, l.T("Session not found", "会话不存在"))
		return
	}
	if hasOverrides {
		base, _, err := prefs.LoadProvider(s.cfg.DataDir, x.Provider)
		if err != nil {
			log.Printf("preferences: %v", err)
		}
		s.noteSettings(base, before, x)
	}
	if rt := s.procs[id]; hasOverrides && rt != nil && x.Provider == "codex" {
		if proc, ok := rt.proc.(engine.Configurer); ok {
			p := s.effectivePreferences(x)
			o := claude.Options{Model: p.Model, Effort: p.Effort}
			if s.profileOptions(x, &o) == nil {
				proc.Configure(o.Model, o.Effort)
			}
		}
	}
	s.decorate(&x)
	respond(w, 200, x)
}
