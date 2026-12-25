package server

import (
	"context"
	"errors"
	"io"
	"log"
	"maps"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"sync"
	"syscall"
	"time"

	"cc-remote/internal/i18n"
	"cc-remote/internal/listen"
	"cc-remote/internal/netproxy"
)

// HostFact is one start setting, shown read-only. Source is "service"
// (service.json), "flag", "environment" or "default".
type HostFact struct {
	Key    string `json:"key"`
	Value  string `json:"value"`
	Source string `json:"source"`
}

// SavedHostSettings is what service.json holds of the settings below.
type SavedHostSettings struct {
	Revision     string
	HasProxy     bool
	AllowOrigins []string
	EnvNames     []string // other service variables; their values stay on the host
	Language     string   // "auto", "zh" or "en"
	ProjectShell bool
	// ProjectShellLocked: turned off on the host itself, not changeable here.
	ProjectShellLocked bool
	Restart            []string // saved settings (by flag name) that wait for a restart
	Listen             []string // listen specifications, as --listen takes them
}

// HostEnvChange edits the service variables by name.
type HostEnvChange struct {
	Set    map[string]string `json:"set"`
	Remove []string          `json:"remove"`
}

// HostSettingsChange replaces the parts that are not nil.
type HostSettingsChange struct {
	Revision     string
	Proxy        *netproxy.Settings
	AllowOrigins *[]string
	Language     *string
	ProjectShell *bool
	Env          *HostEnvChange
	Listen       *[]string
}

// ListenError means the host could not listen as asked and changed nothing.
type ListenError struct{ Err error }

func (e *ListenError) Error() string { return e.Err.Error() }
func (e *ListenError) Unwrap() error { return e.Err }

// ErrHostSettingsChanged means service.json is not the revision the change was made on.
var ErrHostSettingsChanged = errors.New("host settings changed")

// HostSettingsStore is service.json; nil when the host is not run as a service.
// Save applies a changed proxy to the process environment, and binds changed
// listen addresses before saving them.
type HostSettingsStore interface {
	Load() (SavedHostSettings, error)
	Save(HostSettingsChange) error
}

type hostProxyReply struct {
	netproxy.Settings        // in force, passwords hidden
	Source            string `json:"source"` // "service", "environment" or "none"
	// ClaudeOverrides names proxy variables in Claude Code's own settings.json,
	// which win over the host's for Claude Code sessions.
	ClaudeOverrides []string `json:"claudeOverrides"`
}

type hostSettingsReply struct {
	Editable     bool           `json:"editable"` // false: started by hand, its command line decides
	Revision     string         `json:"revision,omitempty"`
	Proxy        hostProxyReply `json:"proxy"`
	AllowOrigins []string       `json:"allowOrigins"`
	// EnvOrigins come from CC_REMOTE_ALLOW_ORIGINS and cannot be edited here.
	EnvOrigins []string   `json:"envOrigins"`
	EnvNames   []string   `json:"envNames"`
	Listen     []string   `json:"listen"`
	Facts      []HostFact `json:"facts"`

	Language           string           `json:"language,omitempty"`
	ProjectShell       bool             `json:"projectShell"`
	ProjectShellLocked bool             `json:"projectShellLocked,omitempty"`
	Restart            hostRestartReply `json:"restart"`
	Listener           hostListenReply  `json:"listener"`
}

type hostRestartReply struct {
	Available bool     `json:"available"`
	Pending   bool     `json:"pending"`
	Needed    []string `json:"needed"` // saved settings waiting for it
	Busy      []string `json:"busy"`   // sessions it would interrupt now
	// StartedAt tells a page that waits for the restart that it is over.
	StartedAt time.Time `json:"startedAt"`
}

func envOrigins() []string {
	origins, err := listen.Origins([]string{os.Getenv("CC_REMOTE_ALLOW_ORIGINS")})
	if err != nil {
		return []string{}
	}
	return origins
}

// hostSettingsLocked needs reloadMu.
func (s *Server) hostSettingsLocked(l i18n.Lang) (hostSettingsReply, error) {
	current := netproxy.Current()
	reply := hostSettingsReply{
		Proxy:        hostProxyReply{Settings: current.Redacted(), Source: "none", ClaudeOverrides: []string{}},
		AllowOrigins: []string{}, EnvOrigins: envOrigins(), EnvNames: []string{},
		Facts:   slices.Clone(s.cfg.HostFacts),
		Restart: hostRestartReply{Available: s.cfg.Restart != nil, Pending: s.pendingRestart(), Needed: []string{}, Busy: s.busySessions(), StartedAt: s.cfg.StartedAt},
	}
	if reply.Restart.Busy == nil {
		reply.Restart.Busy = []string{}
	}
	if reply.Facts == nil {
		reply.Facts = []HostFact{}
	}
	for i, f := range reply.Facts {
		if f.Key == "ccSwitchDb" && f.Value == "" {
			reply.Facts[i].Value = ccSwitchPath()
		}
	}
	if current.Active() {
		reply.Proxy.Source = "environment"
	}
	user, _, _ := readModelSettings(l, filepath.Join(s.cfg.ClaudeConfigDir, "settings.json"))
	for _, name := range netproxy.Names {
		if user.envString(name) != "" || user.envString(strings.ToLower(name)) != "" {
			reply.Proxy.ClaudeOverrides = append(reply.Proxy.ClaudeOverrides, name)
		}
	}
	s.mu.Lock()
	reply.Listen = strings.Split(s.listen, ",")
	s.mu.Unlock()
	reply.Listener = listenReply(reply.Listen, reply.Listen)
	if s.cfg.HostSettings == nil {
		reply.AllowOrigins = slices.DeleteFunc(slices.Clone(s.allowOrigins()), func(o string) bool { return slices.Contains(reply.EnvOrigins, o) })
		if reply.AllowOrigins == nil {
			reply.AllowOrigins = []string{}
		}
		return reply, nil
	}
	saved, err := s.cfg.HostSettings.Load()
	if err != nil {
		return reply, err
	}
	reply.Editable, reply.Revision = true, saved.Revision
	if len(saved.Listen) > 0 {
		reply.Listener = listenReply(saved.Listen, reply.Listen)
	}
	if saved.HasProxy && current.Active() {
		reply.Proxy.Source = "service"
	}
	if saved.AllowOrigins != nil {
		reply.AllowOrigins = saved.AllowOrigins
	}
	if saved.EnvNames != nil {
		reply.EnvNames = saved.EnvNames
	}
	reply.Language, reply.ProjectShell, reply.ProjectShellLocked = saved.Language, saved.ProjectShell, saved.ProjectShellLocked
	if saved.Restart != nil {
		reply.Restart.Needed = saved.Restart
	}
	return reply, nil
}

// hostSettingsAPI serves GET and PUT /api/host-settings. The access token is
// never part of it.
func (s *Server) hostSettingsAPI(w http.ResponseWriter, r *http.Request) {
	l := s.lang(r)
	s.reloadMu.Lock()
	defer s.reloadMu.Unlock()
	if r.Method == http.MethodPut && !s.saveHostSettingsLocked(w, r, l) {
		return
	}
	reply, err := s.hostSettingsLocked(l)
	if err != nil {
		fail(w, 500, l.F("Could not read the host settings: %v", "无法读取宿主配置：%v", err))
		return
	}
	respond(w, 200, reply)
}

func (s *Server) saveHostSettingsLocked(w http.ResponseWriter, r *http.Request, l i18n.Lang) bool {
	var req struct {
		Revision     string             `json:"revision"`
		Proxy        *netproxy.Settings `json:"proxy"`
		AllowOrigins *[]string          `json:"allowOrigins"`
		Language     *string            `json:"language"`
		ProjectShell *bool              `json:"projectShell"`
		Env          *HostEnvChange     `json:"env"`
		Listen       *hostListenRequest `json:"listen"`
	}
	if !decode(w, r, &req) {
		return false
	}
	if s.cfg.HostSettings == nil {
		fail(w, 409, l.T("This host was not started by the background service; change its command line or environment instead", "此宿主不是由后台服务启动的，请修改启动它的命令行或环境变量"))
		return false
	}
	change := HostSettingsChange{Revision: req.Revision, Language: req.Language, ProjectShell: req.ProjectShell, Env: req.Env}
	if req.Language != nil && !slices.Contains([]string{"auto", "zh", "en"}, *req.Language) {
		fail(w, 400, l.T("The language must be auto, zh or en", "语言只能是 auto、zh 或 en"))
		return false
	}
	if req.ProjectShell != nil {
		saved, err := s.cfg.HostSettings.Load()
		if err != nil {
			fail(w, 500, l.F("Could not read the host settings: %v", "无法读取宿主配置：%v", err))
			return false
		}
		if saved.ProjectShellLocked {
			fail(w, 403, l.T("Project terminals are turned off on the host itself and can only be enabled there", "项目终端已在宿主机上关闭，只能在宿主机上开启"))
			return false
		}
	}
	if req.Listen != nil {
		specs, exposed, err := req.Listen.specs(l)
		if err != nil {
			fail(w, 400, err.Error())
			return false
		}
		if exposed && !req.Listen.ConfirmExposure {
			respond(w, 400, map[string]any{"error": l.T("Listening beyond the local network has to be confirmed", "监听局域网以外的地址需要确认"), "code": "confirm-exposure"})
			return false
		}
		change.Listen = &specs
	}
	if req.Env != nil {
		if err := req.Env.check(l); err != nil {
			fail(w, 400, err.Error())
			return false
		}
	}
	if req.Proxy != nil {
		p, err := req.Proxy.WithPasswords(l, netproxy.Current())
		if err == nil {
			p, err = p.Normalize(l)
		}
		if err != nil {
			fail(w, 400, err.Error())
			return false
		}
		change.Proxy = &p
	}
	var origins []string
	if req.AllowOrigins != nil {
		saved := []string{}
		for _, v := range *req.AllowOrigins {
			o := listen.NormalizeOrigin(v)
			if o == "" {
				fail(w, 400, l.F("Invalid web address %q; expected something like https://ccr.example.com", "网页地址 %q 无效，应类似 https://ccr.example.com", v))
				return false
			}
			if !slices.Contains(saved, o) {
				saved = append(saved, o)
			}
		}
		origins = append(envOrigins(), saved...)
		// Saving must not shut out the page that is doing it.
		if o := r.Header.Get("Origin"); o != "" && !sameOrigin(o, r) && !slices.Contains(origins, listen.NormalizeOrigin(o)) {
			fail(w, 400, l.F("You are using %s right now; removing it would cut this page off", "当前正通过 %s 访问，移除后此页面将无法连接", o))
			return false
		}
		change.AllowOrigins = &saved
	}
	var listenErr *ListenError
	switch err := s.cfg.HostSettings.Save(change); {
	case errors.As(err, &listenErr):
		fail(w, 409, l.F("Nothing was changed: %v", "未作任何修改：%v", listenErr))
		return false
	case errors.Is(err, ErrHostSettingsChanged):
		fail(w, 409, l.T("The host settings were changed elsewhere; reload and try again", "宿主配置已在别处修改，请刷新后重试"))
		return false
	case err != nil:
		fail(w, 500, l.F("Could not save the host settings: %v", "无法保存宿主配置：%v", err))
		return false
	}
	if change.Listen != nil {
		log.Printf("Listen addresses changed from the web by %s: %s", r.RemoteAddr, strings.Join(*change.Listen, ", "))
	}
	if change.Proxy != nil {
		p := change.Proxy.Redacted()
		log.Printf("Proxy changed from the web by %s: https=%q http=%q all=%q no=%q", r.RemoteAddr, p.HTTPS, p.HTTP, p.All, p.No)
	}
	if change.Language != nil {
		log.Printf("Host language changed from the web by %s: %s", r.RemoteAddr, *change.Language)
	}
	if change.ProjectShell != nil {
		log.Printf("Project terminals changed from the web by %s: enabled=%t", r.RemoteAddr, *change.ProjectShell)
	}
	if change.Env != nil {
		log.Printf("Service variables changed from the web by %s: set %q, removed %q", r.RemoteAddr, slices.Sorted(maps.Keys(change.Env.Set)), change.Env.Remove)
	}
	if origins != nil {
		s.SetAllowOrigins(origins)
		log.Printf("Allowed web frontends changed from the web by %s: %s", r.RemoteAddr, strings.Join(origins, ", "))
	}
	return true
}

var envName = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]{0,127}$`)

const maxEnvValue = 8 << 10

// check refuses the names that have a setting of their own, and the host's
// CC_REMOTE_* ones, which decide who may do what and stay with the host machine.
func (c *HostEnvChange) check(l i18n.Lang) error {
	for _, k := range slices.Concat(slices.Collect(maps.Keys(c.Set)), c.Remove) {
		if strings.HasPrefix(strings.ToUpper(k), "CC_REMOTE_") {
			return errors.New(l.F("%s can only be changed on the host machine", "%s 只能在宿主机上修改", k))
		}
		if slices.ContainsFunc(netproxy.Names[:], func(n string) bool { return strings.EqualFold(n, k) }) {
			return errors.New(l.F("Change %s under Network proxy", "请在「网络代理」中修改 %s", k))
		}
	}
	for k, v := range c.Set {
		if !envName.MatchString(k) {
			return errors.New(l.F("Invalid variable name %q: use letters, digits and underscores", "变量名 %q 无效，只能使用字母、数字和下划线", k))
		}
		if v == "" || len(v) > maxEnvValue || strings.ContainsAny(v, "\x00\r\n") {
			return errors.New(l.F("The value of %s must be a single line of at most 8 KB and not empty", "%s 的值不能为空，且只能是一行、不超过 8 KB", k))
		}
	}
	return nil
}

// hostRestartAPI serves POST /api/host-settings/restart {"when":"idle"|"now",
// "busy":[...]}. Unlike the local /api/admin/restart it interrupts only the
// sessions named in busy, which the user has seen and agreed to.
func (s *Server) hostRestartAPI(w http.ResponseWriter, r *http.Request) {
	l := s.lang(r)
	var req struct {
		When string   `json:"when"`
		Busy []string `json:"busy"`
	}
	if !decode(w, r, &req) {
		return
	}
	if req.When != "idle" && req.When != "now" {
		fail(w, 400, l.T("when must be idle or now", "when 只能是 idle 或 now"))
		return
	}
	if s.cfg.Restart == nil {
		fail(w, 501, l.T("This host is not running as a service and cannot restart itself", "当前宿主不是作为服务运行，无法自动重启"))
		return
	}
	busy := s.busySessions()
	if req.When == "now" {
		seen := slices.Clone(req.Busy) // titles may repeat
		for _, title := range busy {
			if i := slices.Index(seen, title); i >= 0 {
				seen = slices.Delete(seen, i, i+1)
			} else {
				respond(w, 409, map[string]any{"error": l.T("Other sessions became busy; check the list again", "又有会话开始运行，请重新确认"), "busy": busy})
				return
			}
		}
	}
	log.Printf("Restart (%s) requested from the web by %s", req.When, r.RemoteAddr)
	s.requestRestart(w, req.When, busy)
}

type proxyTestTarget struct{ id, name, url string }

// Without a credential the APIs answer 401 where they serve, 403 where the
// exit address's region is refused. Variables for tests.
var proxyTestTargets = []proxyTestTarget{
	{"anthropic", "Anthropic", "https://api.anthropic.com/v1/models"},
	{"openai", "OpenAI", "https://api.openai.com/v1/models"},
	{"github", "GitHub", "https://api.github.com/"},
}

var proxyTestTimeout = 10 * time.Second

type proxyTestResult struct {
	ID        string `json:"id"`
	Name      string `json:"name"`
	OK        bool   `json:"ok"`
	Proxied   bool   `json:"proxied"`
	Status    int    `json:"status,omitempty"`
	LatencyMs int64  `json:"latencyMs"`
	Error     string `json:"error,omitempty"`
}

// proxyTestAPI serves POST /api/host-settings/proxy-test: it tries settings
// that need not be saved, against fixed addresses and without credentials.
func (s *Server) proxyTestAPI(w http.ResponseWriter, r *http.Request) {
	l := s.lang(r)
	var req netproxy.Settings
	if !decode(w, r, &req) {
		return
	}
	p, err := req.WithPasswords(l, netproxy.Current())
	if err == nil {
		p, err = p.Normalize(l)
	}
	if err != nil {
		fail(w, 400, err.Error())
		return
	}
	results := make([]proxyTestResult, len(proxyTestTargets))
	var wg sync.WaitGroup
	for i, target := range proxyTestTargets {
		wg.Go(func() { results[i] = testProxy(r.Context(), l, p, target) })
	}
	wg.Wait()
	respond(w, 200, map[string]any{"results": results})
}

func testProxy(parent context.Context, l i18n.Lang, p netproxy.Settings, target proxyTestTarget) proxyTestResult {
	out := proxyTestResult{ID: target.id, Name: target.name}
	ctx, cancel := context.WithTimeout(parent, proxyTestTimeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, target.url, nil)
	if err != nil {
		out.Error = err.Error()
		return out
	}
	req.Header.Set("User-Agent", "cc-remote")
	if u, _ := p.For(req.URL); u != nil {
		out.Proxied = true
	}
	t := netproxy.Transport()
	t.Proxy = func(r *http.Request) (*url.URL, error) { return p.For(r.URL) }
	t.DisableKeepAlives = true
	client := &http.Client{Transport: t, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	start := time.Now()
	resp, err := client.Do(req)
	out.LatencyMs = time.Since(start).Milliseconds()
	if err != nil {
		if ctx.Err() != nil {
			out.Error = l.T("Timed out", "连接超时")
			return out
		}
		var wrapped *url.Error
		if errors.As(err, &wrapped) {
			err = wrapped.Err
		}
		out.Error = err.Error()
		// 10054 is WSAECONNRESET, which Go on Windows does not map to ECONNRESET.
		if errors.Is(err, io.EOF) || errors.Is(err, syscall.ECONNRESET) || errors.Is(err, syscall.Errno(10054)) {
			out.Error = l.T("The connection was closed before an answer; the proxy or its exit may refuse this address", "连接在收到响应前被断开，代理或其出口可能拒绝了该地址")
		}
		return out
	}
	resp.Body.Close()
	out.Status = resp.StatusCode
	switch {
	case resp.StatusCode == http.StatusForbidden && target.id != "github":
		out.Error = l.T("Refused (HTTP 403): the exit address or its region may not be allowed", "被拒绝（HTTP 403）：出口地址或所在地区可能不受支持")
	case resp.StatusCode >= 500:
		out.Error = l.F("Server or proxy error (HTTP %d)", "服务器或代理出错（HTTP %d）", resp.StatusCode)
	default:
		out.OK = true
	}
	return out
}
