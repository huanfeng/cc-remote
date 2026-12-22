package server

import (
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"time"

	"cc-remote/internal/claude"
	"cc-remote/internal/codex"
	"cc-remote/internal/i18n"
	"cc-remote/internal/store"
)

type supplierProfile struct {
	ID       string `json:"id"`
	Name     string `json:"name"`
	App      string `json:"app"`
	Settings struct {
		Kind            string            `json:"kind,omitempty"` // "oauth": overlay on the native configuration
		Env             map[string]string `json:"env,omitempty"`
		Auth            map[string]string `json:"auth,omitempty"`
		ConfigOverrides map[string]any    `json:"configOverrides,omitempty"`
	} `json:"settings"`
}
type profileFile struct {
	Version         int               `json:"version"`
	DefaultProfiles map[string]string `json:"defaultProfiles"`
	// ConfiguredDefaults is the user's own choice per app; it wins over the
	// CC-Switch current provider in DefaultProfiles.
	ConfiguredDefaults map[string]string    `json:"configuredDefaults"`
	Profiles           []supplierProfile    `json:"profiles"`
	Source             string               `json:"source"`
	Found              bool                 `json:"found"`
	Unavailable        []unavailableProfile `json:"unavailable"`
}

func (p supplierProfile) snapshot() string {
	if p.ID == "" {
		return ""
	}
	if p.Settings.Kind == oauthKind {
		p.Settings.Env = nil // the token is looked up at launch, never copied into the session
	}
	if p.Settings.Kind == localSupplierKind {
		p.Settings.Env = nil
		p.Settings.Auth = nil
		p.Settings.ConfigOverrides = nil
	}
	b, _ := json.Marshal(p)
	return string(b)
}
func (s *Server) profileCatalog() (profileFile, error) {
	state, _, stateErr := readCCSwitchState(s.cfg.DataDir)
	if stateErr != nil {
		return profileFile{}, errors.New("无法读取 CC-Switch 显示设置")
	}
	f := profileFile{Version: 1, DefaultProfiles: map[string]string{}, Profiles: []supplierProfile{}}
	var err error
	if !state.Hidden {
		f, err = s.ccSwitchProfiles()
	} else {
		for app, id := range state.Defaults {
			f.DefaultProfiles[app] = id
		}
	}
	if err != nil {
		// Imported providers are an independent source: discard partial imports
		// but keep native, OAuth and locally managed providers usable.
		f = profileFile{Version: 1, Source: "cc-switch", DefaultProfiles: map[string]string{}, Profiles: []supplierProfile{}, Unavailable: []unavailableProfile{{"cc-switch", "CC-Switch", "claude", "无法读取 CC-Switch 供应商配置"}}}
	}
	entries, err := loadOAuthEntries(s.cfg.DataDir)
	if err != nil {
		f.Unavailable = append(f.Unavailable, unavailableProfile{"oauth", "OAuth", "claude", "无法读取 OAuth 令牌配置"})
	}
	for _, e := range entries {
		f.Profiles = append(f.Profiles, e.profile())
	}
	accounts, err := s.loadCodexAccounts()
	if err != nil {
		f.Unavailable = append(f.Unavailable, unavailableProfile{"codex-accounts", "ChatGPT", "codex", "无法读取 Codex 登录配置"})
	}
	for _, account := range accounts {
		if !account.Disabled {
			f.Profiles = append(f.Profiles, codexAccountProfile(account))
		}
	}
	local, localErr := s.localSupplierProfiles()
	if localErr != nil {
		f.Unavailable = append(f.Unavailable, unavailableProfile{"local", "Local", "claude", "无法读取本地供应商配置"})
	} else {
		f.Profiles = append(f.Profiles, local...)
	}
	f.ConfiguredDefaults, err = loadDefaultProfiles(s.cfg.DataDir)
	if err != nil {
		f.Unavailable = append(f.Unavailable, unavailableProfile{"default", "default", "claude", "无法读取默认供应商设置"})
	}
	for app, id := range f.ConfiguredDefaults {
		if id != "" {
			if state.Hidden && strings.HasPrefix(id, "ccswitch:") {
				id = state.Defaults[app]
				if id == "" {
					id = "@native"
				}
				f.ConfiguredDefaults[app] = id
			}
			f.DefaultProfiles[app] = id
		}
	}
	return f, nil
}
func (p supplierProfile) validate() error {
	if p.Settings.Kind == oauthKind {
		if p.App == "codex" && isCodexAccountID(p.ID) {
			return nil
		}
		if p.App != "claude" || !strings.HasPrefix(p.ID, oauthIDPrefix) || p.Settings.Env[claude.OAuthEnvKey] == "" {
			return errors.New("OAuth 供应商配置无效")
		}
		for k := range p.Settings.Env {
			if k != claude.OAuthEnvKey && k != oauthBaseURLKey {
				return errors.New("OAuth 供应商配置无效")
			}
		}
		return nil
	}
	if p.App == "claude" {
		for k := range p.Settings.Env {
			if !(strings.HasPrefix(k, "ANTHROPIC_") || k == "API_TIMEOUT_MS" || strings.HasPrefix(k, "CLAUDE_CODE_") && strings.Contains(k, "MODEL")) {
				return errors.New("供应商环境变量不受支持")
			}
		}
		if p.Settings.Env["ANTHROPIC_BASE_URL"] == "" || (p.Settings.Env["ANTHROPIC_API_KEY"] == "" && p.Settings.Env["ANTHROPIC_AUTH_TOKEN"] == "") {
			return errors.New("Claude 供应商需要端点和 API 凭据")
		}
	} else if p.App == "codex" {
		if p.Settings.Auth["OPENAI_API_KEY"] == "" || len(p.Settings.ConfigOverrides) == 0 {
			return errors.New("Codex 供应商需要 API Key 和 configOverrides")
		}
		for k := range p.Settings.ConfigOverrides {
			if k != "model" && k != "model_provider" && k != "model_providers" && k != "model_reasoning_effort" && k != "model_reasoning_summary" && k != "model_verbosity" && k != "model_context_window" && k != "model_auto_compact_token_limit" && k != "disable_response_storage" {
				return errors.New("Codex 配置含非连接字段")
			}
		}
		if e := validateCodexProviders(p.Settings.ConfigOverrides); e != nil {
			return e
		}
		if _, ok := p.Settings.ConfigOverrides["model_provider"].(string); !ok {
			return errors.New("Codex 供应商缺少 model_provider")
		}
	} else {
		return errors.New("不支持的供应商应用")
	}
	return nil
}
func (s *Server) selectProfile(app, id string) (supplierProfile, error) {
	if id == "@native" {
		return supplierProfile{}, nil
	}
	f, e := s.profileCatalog()
	if e != nil {
		return supplierProfile{}, e
	}
	fromDefault := id == ""
	if fromDefault {
		id = f.DefaultProfiles[app]
	}
	if id == "" || id == "@native" {
		return supplierProfile{}, nil
	}
	for _, p := range f.Profiles {
		if p.App == app && profileIDMatches(p.ID, id) {
			return p, nil
		}
	}
	if fromDefault {
		return supplierProfile{}, errors.New("默认供应商已不存在，请在设置里重新选择")
	}
	return supplierProfile{}, errors.New("供应商不存在")
}

func profileIDMatches(canonical, requested string) bool {
	if canonical == requested {
		return true
	}
	if strings.HasPrefix(requested, localSupplierPrefix) || strings.HasPrefix(requested, oauthIDPrefix) || strings.HasPrefix(requested, "ccswitch:") || strings.HasPrefix(requested, codexAccountIDPrefix) {
		return false // a qualified ID must never resolve to a different supplier
	}
	raw, imported := strings.CutPrefix(canonical, "ccswitch:")
	return imported && raw == requested
}
func (s *Server) profilesAPI(w http.ResponseWriter, r *http.Request) {
	f, e := s.profileCatalog()
	if e != nil {
		fail(w, 400, e.Error())
		return
	}
	items := []map[string]string{}
	for _, p := range f.Profiles {
		items = append(items, map[string]string{"id": p.ID, "name": p.Name, "app": p.App, "kind": p.Settings.Kind})
	}
	respond(w, 200, map[string]any{"schemaVersion": 1, "capabilities": map[string]bool{"resumeSelection": true, "switchSupplier": true, "oauthProfiles": true, "oauthNotes": true, "oauthBaseUrl": true, "defaultProfile": true, "codexAccounts": s.cfg.DataDir != ""}, "profiles": items, "defaultProfiles": f.DefaultProfiles, "configuredDefaults": f.ConfiguredDefaults, "source": f.Source, "found": f.Found, "unavailable": f.Unavailable})
}

// supplierEnvAPI returns one supplier's connection variables so the terminal
// can launch native Claude with it (GET /api/profiles/{id}/env). The catalog
// endpoint deliberately omits them; this one hands them only to a caller that
// already holds the access token.
func (s *Server) supplierEnvAPI(w http.ResponseWriter, r *http.Request) {
	f, e := s.profileCatalog()
	if e != nil {
		fail(w, 400, e.Error())
		return
	}
	id := r.PathValue("id")
	for _, p := range f.Profiles {
		if p.ID == id && p.App == "claude" {
			respond(w, 200, map[string]any{"id": p.ID, "name": p.Name, "env": p.Settings.Env})
			return
		}
	}
	fail(w, 404, s.lang(r).T("Supplier configuration not found", "未找到该供应商配置"))
}

func (s *Server) sessionProfile(x store.Session) (supplierProfile, error) {
	var p supplierProfile
	if x.ProfileJSON == "" {
		if x.ProfileID != "" {
			return p, errors.New("会话供应商配置缺失")
		}
		return p, nil
	}
	if json.Unmarshal([]byte(x.ProfileJSON), &p) != nil || p.ID != x.ProfileID || p.App != x.Provider {
		return p, errors.New("会话供应商配置无效")
	}
	if p.App == "codex" && p.Settings.Kind == oauthKind {
		return s.activeCodexAccountProfile(p.ID)
	}
	if p.Settings.Kind == oauthKind {
		// Snapshots carry no token: the entry is read now, so a replaced token or address
		// applies from the next launch and a deleted entry fails loudly.
		entry, ok, err := findOAuthEntry(s.cfg.DataDir, strings.TrimPrefix(p.ID, oauthIDPrefix))
		if err != nil || !ok || !strings.HasPrefix(p.ID, oauthIDPrefix) {
			return p, errors.New("OAuth 令牌配置已删除，请为会话重新选择供应商")
		}
		p.Settings.Env = entry.profile().Settings.Env
	}
	if p.Settings.Kind == localSupplierKind {
		fresh, err := s.resolveLocalSupplier(p.ID)
		if err != nil {
			return p, err
		}
		if fresh.App != p.App {
			return p, errors.New("供应商类型不匹配")
		}
		p = fresh
	}
	return p, p.validate()
}
func (s *Server) profileOptions(x store.Session, o *claude.Options) error {
	p, e := s.sessionProfile(x)
	if e != nil {
		return e
	}
	if p.ID == "" {
		return nil
	}
	o.ProfileName = p.Name
	if p.App == "claude" {
		o.ProfileEnv = claude.SupplierEnv(p.Settings.Env)
		if x.Model == "" && p.Settings.Kind != oauthKind {
			o.Model = "" // a relay decides its own model; an OAuth overlay keeps the host default
		}
	} else if p.Settings.Kind == oauthKind {
		s.configureCodexAccount(o, p.ID)
	} else {
		o.ProfileEnv = map[string]string{"OPENAI_API_KEY": p.Settings.Auth["OPENAI_API_KEY"]}
		o.ConfigOverrides = p.Settings.ConfigOverrides
		o.ModelProvider, _ = p.Settings.ConfigOverrides["model_provider"].(string)
		if x.Model == "" {
			o.Model, _ = p.Settings.ConfigOverrides["model"].(string)
		}
	}
	return nil
}

func (s *Server) configureCodexAccount(o *claude.Options, id string) {
	o.CodexAccount = true
	o.ConfigDir = s.codexAccountHome(id)
	o.ConfigOverrides = codex.AccountConfig()
}

// Switching detaches the old process before storing a new launch snapshot. It
// never replays pending messages; the next send resumes the native conversation.
func (s *Server) switchProfile(w http.ResponseWriter, r *http.Request) {
	var req struct {
		ProfileID string `json:"profileId"`
		Force     bool   `json:"force"`
	}
	if !decode(w, r, &req) {
		return
	}
	id := r.PathValue("id")
	s.configMu.Lock()
	defer s.configMu.Unlock()
	s.mu.Lock()
	x, e := s.store.Get(id)
	if e != nil {
		s.mu.Unlock()
		fail(w, 404, "会话不存在")
		return
	}
	if x.Provider == "codex" && x.Mode == "terminal" {
		s.mu.Unlock()
		fail(w, 409, s.lang(r).T("Choose a supplier when starting a new Codex terminal", "请在新建 Codex 终端时选择供应商"))
		return
	}
	if s.switching[id] {
		s.mu.Unlock()
		fail(w, 409, "正在切换配置")
		return
	}
	p, e := s.selectProfile(x.Provider, req.ProfileID)
	if e != nil {
		s.mu.Unlock()
		fail(w, 400, e.Error())
		return
	}
	if x.ProfileID == p.ID && x.ProfileJSON == p.snapshot() {
		s.decorate(&x)
		s.mu.Unlock()
		respond(w, 200, x)
		return
	}
	if canEditHistory(x) {
		if _, err := s.store.PendingHistoryEdit(id); !errors.Is(err, sql.ErrNoRows) {
			s.mu.Unlock()
			if err == nil {
				fail(w, http.StatusLocked, historyEditPending(s.lang(r)))
			} else {
				fail(w, http.StatusInternalServerError, s.lang(r).T("Could not read the edit state", "无法读取编辑状态"))
			}
			return
		}
	}
	if err := checkCodexAccountSwitch(x, p.ID, s.procs[id] != nil); err != nil {
		s.mu.Unlock()
		fail(w, 400, err.Error())
		return
	}
	rt := s.procs[id]
	ts := s.terminals[id]
	oldRun := s.runs[id]
	busy := x.Status == "running" || x.Status == "waiting" || s.runs[id] != nil
	if rt != nil {
		busy = busy || len(rt.sent) > 0 || rt.approvals > 0 || rt.proc != nil && rt.proc.BackgroundTasks() > 0
	}
	if ts != nil {
		busy = true
	} // interactive Claude may have work absent from transcripts
	if busy && !req.Force {
		s.mu.Unlock()
		fail(w, 409, "切换将中断当前任务及待处理请求，保留上下文；不会自动重发。确认继续？")
		return
	}
	s.switching[id] = true
	if rt != nil {
		s.detachLocked(id)
	}
	if ts != nil {
		ts.closing = true
	} // leave registered until terminalExited completes cleanup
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
		if oldRun != nil {
			<-oldRun.done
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
		// Until cleanup completes, do not permit another process for this ID.
		go func() { <-stopped; s.mu.Lock(); delete(s.switching, id); s.mu.Unlock() }()
		fail(w, 504, "旧会话进程尚未停止，未切换配置；清理完成后可重试")
		return
	}

	s.mu.Lock()
	defer s.mu.Unlock()
	delete(s.switching, id)
	if isCodexAccountID(p.ID) {
		p, e = s.activeCodexAccountProfile(p.ID)
		if e != nil {
			fail(w, 400, e.Error())
			return
		}
	}
	// Terminal cleanup may have marked the prior turn interrupted; preserve ID/history.
	if e = s.store.SetProfile(id, p.ID, p.snapshot()); e != nil {
		fail(w, 500, "无法保存会话配置")
		return
	}
	_, _ = s.store.Append(id, "status", fmt.Sprintf("供应商配置已切换：%s。下次发送时恢复会话；未自动重发请求。", p.Name), nil)
	x, _ = s.store.Get(id)
	s.decorate(&x)
	respond(w, 200, x)
}

func validateCodexProviders(config map[string]any) error {
	selected, ok := config["model_provider"].(string)
	if !ok || selected == "" {
		return errors.New("Codex 缺少自定义供应商选择")
	}
	providers, ok := config["model_providers"].(map[string]any)
	if !ok {
		return errors.New("Codex 缺少自定义供应商定义")
	}
	for _, raw := range providers {
		p, ok := raw.(map[string]any)
		if !ok {
			return errors.New("Codex 供应商定义无效")
		}
		for k, v := range p {
			switch k {
			case "name", "base_url", "env_key", "wire_api":
				if _, ok := v.(string); !ok {
					return errors.New("Codex 连接字段必须是字符串")
				}
			case "requires_openai_auth":
				if _, ok := v.(bool); !ok {
					return errors.New("Codex 认证字段无效")
				}
			case "http_headers", "query_params":
				m, ok := v.(map[string]any)
				if !ok || len(m) > 0 {
					return errors.New("静态认证头或参数不能放入启动配置")
				}
			case "env_http_headers":
				m, ok := v.(map[string]any)
				if !ok {
					return errors.New("Codex 环境头字段无效")
				}
				for header, value := range m {
					if strings.EqualFold(header, "Authorization") {
						return errors.New("Authorization 必须使用供应商 API Key")
					}
					if _, ok := value.(string); !ok {
						return errors.New("Codex 环境头字段无效")
					}
				}
			case "request_max_retries", "stream_max_retries", "stream_idle_timeout_ms":
				if _, ok := v.(float64); !ok {
					return errors.New("Codex 重试字段必须是数字")
				}
			default:
				return errors.New("Codex 供应商含不支持的连接字段")
			}
		}
	}
	p, ok := providers[selected].(map[string]any)
	if !ok || p["env_key"] != "OPENAI_API_KEY" || p["requires_openai_auth"] == true {
		return errors.New("Codex API Key 供应商需使用 OPENAI_API_KEY，且不能依赖官方登录")
	}
	return nil
}

func profileValue(id *string) string {
	if id == nil {
		return ""
	}
	return *id
}

func (s *Server) resumeProfile(app string, id *string) (*supplierProfile, error) {
	if id == nil {
		return nil, nil
	}
	p, err := s.selectProfile(app, *id)
	return &p, err
}

// Caller holds s.mu. A running session must use the explicit switch flow.
func (s *Server) applyResumeProfile(x *store.Session, p *supplierProfile) error {
	if p == nil || x.ProfileID == p.ID && x.ProfileJSON == p.snapshot() {
		return nil
	}
	busy := s.switching[x.ID] || s.runs[x.ID] != nil || s.terminals[x.ID] != nil || x.Status == "running" || x.Status == "waiting"
	if rt := s.procs[x.ID]; rt != nil {
		busy = busy || len(rt.sent) > 0 || rt.approvals > 0 || rt.proc != nil && rt.proc.BackgroundTasks() > 0
	}
	if busy {
		return errors.New("会话正在运行，请先停止会话或使用供应商切换入口")
	}
	if canEditHistory(*x) {
		if _, err := s.store.PendingHistoryEdit(x.ID); err == nil {
			return errors.New(historyEditPending(i18n.Current()))
		} else if !errors.Is(err, sql.ErrNoRows) {
			return i18n.NewError("Could not read the edit state", "无法读取编辑状态")
		}
	}
	if err := s.store.SetProfile(x.ID, p.ID, p.snapshot()); err != nil {
		return errors.New("无法保存供应商配置")
	}
	x.ProfileID, x.ProfileJSON = p.ID, p.snapshot()
	x.ProfileName = p.Name
	return nil
}
