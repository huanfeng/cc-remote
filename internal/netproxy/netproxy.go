// Package netproxy resolves the outbound proxy from the process environment on
// every request. net/http reads the environment once per process, which would
// make every proxy change wait for a restart.
package netproxy

import (
	"net/http"
	"net/url"
	"os"
	"strings"
	"unicode"

	"golang.org/x/net/http/httpproxy"

	"cc-remote/internal/i18n"
)

// Names are the proxy variables, in upper case; tools also read the lower case.
var Names = []string{"HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY", "NO_PROXY"}

// Settings are the proxy variables' values. All covers HTTPS and HTTP when
// they are empty; No lists the exceptions, comma separated.
type Settings struct {
	HTTPS string `json:"https"`
	HTTP  string `json:"http"`
	All   string `json:"all"`
	No    string `json:"no"`
}

// Values maps each of Names to its value.
func (s Settings) Values() map[string]string {
	return map[string]string{"HTTPS_PROXY": s.HTTPS, "HTTP_PROXY": s.HTTP, "ALL_PROXY": s.All, "NO_PROXY": s.No}
}

// Active reports whether any proxy is set (exceptions alone do nothing).
func (s Settings) Active() bool { return s.HTTPS != "" || s.HTTP != "" || s.All != "" }

// Current reads the settings in force for this process and its children.
func Current() Settings {
	get := func(name string) string {
		if v := strings.TrimSpace(os.Getenv(name)); v != "" {
			return v
		}
		return strings.TrimSpace(os.Getenv(strings.ToLower(name)))
	}
	return Settings{HTTPS: get("HTTPS_PROXY"), HTTP: get("HTTP_PROXY"), All: get("ALL_PROXY"), No: get("NO_PROXY")}
}

// Key identifies the settings; empty without a proxy.
func (s Settings) Key() string {
	if !s.Active() {
		return ""
	}
	return strings.Join([]string{s.HTTPS, s.HTTP, s.All, s.No}, "\n")
}

// For returns the proxy for u (nil: direct). Loopback is always direct. Desktop
// settings write socks:// for what net/http knows as socks5://.
func (s Settings) For(u *url.URL) (*url.URL, error) {
	c := httpproxy.Config{HTTPSProxy: s.HTTPS, HTTPProxy: s.HTTP, NoProxy: s.No}
	if c.HTTPSProxy == "" {
		c.HTTPSProxy = s.All
	}
	if c.HTTPProxy == "" {
		c.HTTPProxy = s.All
	}
	p, err := c.ProxyFunc()(u)
	if p != nil && p.Scheme == "socks" {
		p.Scheme = "socks5"
	}
	return p, err
}

// FromEnvironment is an http.Transport Proxy function that follows changes.
func FromEnvironment(r *http.Request) (*url.URL, error) { return Current().For(r.URL) }

// Transport is the default transport with FromEnvironment as its proxy.
func Transport() *http.Transport {
	t := http.DefaultTransport.(*http.Transport).Clone()
	t.Proxy = FromEnvironment
	return t
}

// Normalize validates the settings. A proxy without a scheme is http; with a
// proxy set, the loopback names join the exceptions: tools other than this
// host would send local MCP servers and hooks through the proxy.
func (s Settings) Normalize(l i18n.Lang) (Settings, error) {
	for _, p := range []*string{&s.HTTPS, &s.HTTP, &s.All} {
		v, err := normalizeAddress(l, *p)
		if err != nil {
			return s, err
		}
		*p = v
	}
	if len(s.No) > 4096 || strings.ContainsFunc(s.No, unicode.IsControl) {
		return s, l.Errorf("Invalid proxy exceptions", "代理例外无效")
	}
	var no []string
	seen := map[string]bool{}
	add := func(v string) {
		if v = strings.TrimSpace(v); v != "" && !seen[strings.ToLower(v)] {
			seen[strings.ToLower(v)] = true
			no = append(no, v)
		}
	}
	for _, v := range strings.FieldsFunc(s.No, func(r rune) bool { return r == ',' || r == ' ' || r == ';' }) {
		add(v)
	}
	if s.Active() && !seen["*"] {
		for _, v := range []string{"localhost", "127.0.0.1", "::1"} {
			add(v)
		}
	}
	s.No = strings.Join(no, ",")
	return s, nil
}

func normalizeAddress(l i18n.Lang, v string) (string, error) {
	v = strings.TrimSpace(v)
	if v == "" {
		return "", nil
	}
	if !strings.Contains(v, "://") {
		v = "http://" + v
	}
	u, err := url.Parse(v)
	// The value may hold a password: errors never repeat it.
	if err != nil || len(v) > 2048 || u.Hostname() == "" || strings.Trim(u.Path, "/") != "" || u.RawQuery != "" || u.Fragment != "" {
		return "", l.Errorf("Invalid proxy address; expected something like http://127.0.0.1:7890", "代理地址无效，应类似 http://127.0.0.1:7890")
	}
	if u.Scheme == "socks" {
		u.Scheme = "socks5"
	}
	switch u.Scheme {
	case "http", "https", "socks5", "socks5h":
	default:
		return "", l.Errorf("Unsupported proxy type; use http, https or socks5", "不支持的代理类型，请使用 http、https 或 socks5")
	}
	u.Path = ""
	return u.String(), nil
}

// parseAddress reads a proxy address the way it is used: without a scheme it is
// http. Parsed as is, "me:secret@h:1" is a URL of scheme "me" without a user.
func parseAddress(v string) (*url.URL, bool) {
	v = strings.TrimSpace(v)
	if !strings.Contains(v, "://") {
		v = "http://" + v
	}
	u, err := url.Parse(v)
	// An @ outside the user part: a password with a bare "/", "?" or "#" in it.
	if err != nil || u.Hostname() == "" || u.User == nil && strings.Contains(v, "@") {
		return nil, false
	}
	return u, true
}

// RedactAddress hides the password of one proxy address; what cannot be read
// is not shown at all.
func RedactAddress(v string) string {
	if strings.TrimSpace(v) == "" {
		return v
	}
	u, ok := parseAddress(v)
	switch {
	case !ok:
		return "(invalid)"
	case u.User != nil:
		return u.Redacted()
	}
	return v
}

// Redacted hides passwords as "xxxxx" (url.URL.Redacted).
func (s Settings) Redacted() Settings {
	for _, p := range []*string{&s.HTTPS, &s.HTTP, &s.All} {
		*p = RedactAddress(*p)
	}
	return s
}

// WithPasswords puts saved passwords back into addresses that came from
// Redacted. A password only returns to the server and user it was saved for.
func (s Settings) WithPasswords(l i18n.Lang, saved Settings) (Settings, error) {
	for _, p := range []*string{&s.HTTPS, &s.HTTP, &s.All} {
		u, ok := parseAddress(*p)
		if !ok || u.User == nil {
			continue
		}
		if pw, _ := u.User.Password(); pw != "xxxxx" {
			continue
		}
		found := false
		for _, old := range []string{saved.HTTPS, saved.HTTP, saved.All} {
			o, ok := parseAddress(old)
			if !ok || o.User == nil || o.Scheme != u.Scheme || !strings.EqualFold(o.Host, u.Host) || o.User.Username() != u.User.Username() {
				continue
			}
			*p, found = old, true
			break
		}
		if !found {
			return s, l.Errorf("The proxy server or user changed; enter the password again", "代理服务器或用户名已更改，请重新输入密码")
		}
	}
	return s, nil
}
