package server

import (
	"fmt"
	"net/http"
	"strings"

	"cc-remote/internal/store"
)

// convertProviders are the engines a session can be converted to. Add new
// engines here and in buildHandoff's engineName.
var convertProviders = map[string]bool{"claude": true, "codex": true}

// convertSession starts a new managed session on another engine whose first
// message hands over the latest context of this one. The source is kept as is.
func (s *Server) convertSession(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Provider  string  `json:"provider"`
		ProfileID *string `json:"profileId"`
		Rounds    int     `json:"rounds"`
	}
	if !decode(w, r, &req) {
		return
	}
	l := s.lang(r)
	if !convertProviders[req.Provider] {
		fail(w, 400, l.T("Unsupported target engine", "不支持的目标引擎"))
		return
	}
	if req.Rounds < 0 || req.Rounds > handoffMaxRounds {
		fail(w, 400, l.F("Rounds must be between 1 and %d", "轮数必须在 1 到 %d 之间", handoffMaxRounds))
		return
	}
	src, err := s.store.Get(r.PathValue("id"))
	if err != nil {
		fail(w, 404, l.T("Session not found", "会话不存在"))
		return
	}
	if src.Provider == req.Provider {
		fail(w, 400, l.T("The session already uses this engine", "会话已经是该引擎"))
		return
	}
	cwd, err := validateCwd(l, src.Cwd)
	if err != nil {
		fail(w, 400, err.Error())
		return
	}
	profile, err := s.selectProfile(req.Provider, profileValue(req.ProfileID))
	if err != nil {
		fail(w, 400, err.Error())
		return
	}
	events, err := s.store.Events(src.ID, 0)
	if err != nil {
		fail(w, 500, l.T("Could not read the session history", "无法读取会话历史"))
		return
	}
	text := buildHandoff(src.Title, src.Provider, cwd, events, req.Rounds)

	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closing {
		fail(w, 503, l.T("The host is shutting down", "宿主正在关闭"))
		return
	}
	title := strings.TrimSpace(src.Title) + "（转自 " + engineName(src.Provider) + "）"
	x, err := s.store.CreateProvider(title, cwd, store.ID(), false, req.Provider)
	if err == nil {
		x.ProfileID, x.ProfileJSON, x.ProfileName = profile.ID, profile.snapshot(), profile.Name
		err = s.store.SetProfile(x.ID, x.ProfileID, x.ProfileJSON)
	}
	if err != nil {
		fail(w, 500, l.T("Could not create the session", "无法创建会话"))
		return
	}
	// The summary rides along with the first message: no turn runs until the
	// user writes, so nothing is spent or waited on now.
	if err = s.store.SetHandoff(x.ID, text); err != nil {
		_ = s.store.Delete(x.ID)
		fail(w, 500, l.T("Could not create the session", "无法创建会话"))
		return
	}
	_, _ = s.store.Append(x.ID, "status", fmt.Sprintf("已带入来自 %s 会话「%s」的上下文摘要，将随你的第一条消息一起发送。", engineName(src.Provider), src.Title), nil)
	s.decorate(&x)
	respond(w, 201, x)
}
