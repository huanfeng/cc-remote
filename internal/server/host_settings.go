package server

import (
	"context"
	"errors"
	"io"
	"log"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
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
}

// HostSettingsChange replaces the parts that are not nil.
type HostSettingsChange struct {
	Revision     string
	Proxy        *netproxy.Settings
	AllowOrigins *[]string
}

// ErrHostSettingsChanged means service.json is not the revision the change was made on.
var ErrHostSettingsChanged = errors.New("host settings changed")

// HostSettingsStore is service.json; nil when the host is not run as a service.
// Save applies a changed proxy to the process environment.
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
		Facts: slices.Clone(s.cfg.HostFacts),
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
	if saved.HasProxy && current.Active() {
		reply.Proxy.Source = "service"
	}
	if saved.AllowOrigins != nil {
		reply.AllowOrigins = saved.AllowOrigins
	}
	if saved.EnvNames != nil {
		reply.EnvNames = saved.EnvNames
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
	}
	if !decode(w, r, &req) {
		return false
	}
	if s.cfg.HostSettings == nil {
		fail(w, 409, l.T("This host was not started by the background service; change its command line or environment instead", "此宿主不是由后台服务启动的，请修改启动它的命令行或环境变量"))
		return false
	}
	change := HostSettingsChange{Revision: req.Revision}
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
	switch err := s.cfg.HostSettings.Save(change); {
	case errors.Is(err, ErrHostSettingsChanged):
		fail(w, 409, l.T("The host settings were changed elsewhere; reload and try again", "宿主配置已在别处修改，请刷新后重试"))
		return false
	case err != nil:
		fail(w, 500, l.F("Could not save the host settings: %v", "无法保存宿主配置：%v", err))
		return false
	}
	if change.Proxy != nil {
		p := change.Proxy.Redacted()
		log.Printf("Proxy changed from the web by %s: https=%q http=%q all=%q no=%q", r.RemoteAddr, p.HTTPS, p.HTTP, p.All, p.No)
	}
	if origins != nil {
		s.SetAllowOrigins(origins)
		log.Printf("Allowed web frontends changed from the web by %s: %s", r.RemoteAddr, strings.Join(origins, ", "))
	}
	return true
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
