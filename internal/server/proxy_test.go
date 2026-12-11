package server

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strings"
	"testing"
)

func proxyTarget(t *testing.T) *httptest.Server {
	t.Helper()
	mux := http.NewServeMux()
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html")
		w.Header().Set("Content-Security-Policy", "default-src 'none'")
		http.SetCookie(w, &http.Cookie{Name: "sid", Value: "1", Path: "/", Domain: "example.com"})
		io.WriteString(w, `<html><head><title>t</title></head><body><script src="/app.js"></script><a href="/docs/a">a</a><a href="//cdn.example.com/x">cdn</a><img src="rel.png"></body></html>`)
	})
	mux.HandleFunc("/app.js", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/javascript")
		io.WriteString(w, `import x from "/src/main.js"; import("/lazy.js")`)
	})
	mux.HandleFunc("/style.css", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/css")
		io.WriteString(w, `a{background:url(/img/bg.png)} @import "/base.css";`)
	})
	mux.HandleFunc("/go", func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, "/landing?x=1", http.StatusFound)
	})
	mux.HandleFunc("/echo", func(w http.ResponseWriter, r *http.Request) {
		io.WriteString(w, r.Host+"|"+r.Header.Get("Authorization")+"|"+r.URL.RawQuery)
	})
	ts := httptest.NewServer(mux)
	t.Cleanup(ts.Close)
	return ts
}

func makeProxyLink(t *testing.T, base, target string, trusted bool) (int, string) {
	t.Helper()
	req, _ := http.NewRequest("POST", base+"/api/proxy/links", strings.NewReader(`{"url":"`+target+`","trusted":`+map[bool]string{true: "true", false: "false"}[trusted]+`}`))
	req.Header.Set("Authorization", "Bearer "+testToken)
	req.Header.Set("Content-Type", "application/json")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(resp.Body)
	var out struct{ Path string }
	_ = json.Unmarshal(body, &out)
	if resp.StatusCode != 200 {
		return resp.StatusCode, string(body)
	}
	return 200, out.Path
}

func fetchNoAuth(t *testing.T, url string) (*http.Response, string) {
	t.Helper()
	client := &http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	resp, err := client.Get(url)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	b, _ := io.ReadAll(resp.Body)
	return resp, string(b)
}

func TestProxyRewritesPagesAndKeepsThePrefix(t *testing.T) {
	_, host, _ := setup(t, nil)
	target := proxyTarget(t)
	code, path := makeProxyLink(t, host.URL, target.URL+"/docs?q=1", false)
	if code != 200 || !strings.HasPrefix(path, "/p/") || !strings.HasSuffix(path, "/docs?q=1") {
		t.Fatalf("link %d %q", code, path)
	}
	prefix := path[:strings.Index(path[3:], "/")+3]

	// The id alone opens the page: no access token is sent.
	resp, body := fetchNoAuth(t, host.URL+prefix+"/")
	if resp.StatusCode != 200 {
		t.Fatalf("page %d %s", resp.StatusCode, body)
	}
	for _, want := range []string{`src="` + prefix + `/app.js"`, `href="` + prefix + `/docs/a"`, `href="//cdn.example.com/x"`, `src="rel.png"`, "<script>(function(){var P='" + prefix + "'"} {
		if !strings.Contains(body, want) {
			t.Errorf("page lacks %q:\n%s", want, body)
		}
	}
	if csp := resp.Header.Get("Content-Security-Policy"); !strings.HasPrefix(csp, "sandbox") {
		t.Errorf("an untrusted page must be sandboxed, got %q", csp)
	}
	if c := resp.Header.Get("Set-Cookie"); !strings.Contains(c, "Path="+prefix+"/") || strings.Contains(strings.ToLower(c), "domain=") {
		t.Errorf("cookie %q", c)
	}
	_, js := fetchNoAuth(t, host.URL+prefix+"/app.js")
	if !strings.Contains(js, `from "`+prefix+`/src/main.js"`) || !strings.Contains(js, `import("`+prefix+`/lazy.js"`) {
		t.Errorf("js %s", js)
	}
	_, css := fetchNoAuth(t, host.URL+prefix+"/style.css")
	if !strings.Contains(css, "url("+prefix+"/img/bg.png)") || !strings.Contains(css, `@import "`+prefix+`/base.css"`) {
		t.Errorf("css %s", css)
	}
	if resp, _ := fetchNoAuth(t, host.URL+prefix+"/go"); resp.Header.Get("Location") != prefix+"/landing?x=1" {
		t.Errorf("redirect %q", resp.Header.Get("Location"))
	}
	// The target sees its own host and never the access token.
	req, _ := http.NewRequest("GET", host.URL+prefix+"/echo?a=b", nil)
	req.Header.Set("Authorization", "Bearer "+testToken)
	r, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	echoed, _ := io.ReadAll(r.Body)
	r.Body.Close()
	if got := string(echoed); got != strings.TrimPrefix(target.URL, "http://")+"||a=b" {
		t.Errorf("target saw %q", got)
	}
}

func TestTrustedProxyPagesAreNotSandboxed(t *testing.T) {
	_, host, _ := setup(t, nil)
	target := proxyTarget(t)
	_, path := makeProxyLink(t, host.URL, target.URL+"/", true)
	resp, _ := fetchNoAuth(t, host.URL+path)
	if csp := resp.Header.Get("Content-Security-Policy"); csp != "" {
		t.Errorf("a trusted page keeps no host-imposed policy, got %q", csp)
	}
}

func TestProxyRefusesPublicAndOwnTargets(t *testing.T) {
	s, host, _ := setup(t, nil)
	_, port, _ := strings.Cut(strings.TrimPrefix(host.URL, "http://"), ":")
	s.mu.Lock()
	s.listen = "127.0.0.1:" + port
	s.mu.Unlock()
	for _, target := range []string{"http://8.8.8.8/", "https://1.1.1.1:8443/x", "ftp://localhost/", "http://localhost:" + port + "/", "http://127.0.0.1:" + port + "/"} {
		if code, body := makeProxyLink(t, host.URL, target, false); code != 400 {
			t.Errorf("%s: want refused, got %d %s", target, code, body)
		}
	}
	for _, target := range []string{"http://0.0.0.0:3000/", "http://192.168.1.10/", "http://10.0.0.5:8080/a", "http://100.64.1.2/", "http://devbox:3000/", "http://[::1]:5173/"} {
		if code, body := makeProxyLink(t, host.URL, target, false); code != 200 {
			t.Errorf("%s: want allowed, got %d %s", target, code, body)
		}
	}
	// A name that resolves to a public address is refused when the connection is made.
	_, path := makeProxyLink(t, host.URL, "http://example.com/", false)
	if resp, _ := fetchNoAuth(t, host.URL+path); resp.StatusCode != http.StatusBadGateway {
		t.Errorf("public name: %d", resp.StatusCode)
	}
	if resp, _ := fetchNoAuth(t, host.URL+"/p/not-a-link/"); resp.StatusCode != http.StatusGone {
		t.Errorf("unknown id: %d", resp.StatusCode)
	}
	// The link API needs the access token.
	req, _ := http.NewRequest("POST", host.URL+"/api/proxy/links", strings.NewReader(`{"url":"http://localhost:3000/"}`))
	if r, err := http.DefaultClient.Do(req); err != nil || r.StatusCode != 401 {
		t.Errorf("unauthenticated: %v %v", err, r)
	}
}

func TestProxyableAddresses(t *testing.T) {
	for addr, want := range map[string]bool{
		"127.0.0.1": true, "::1": true, "10.1.2.3": true, "172.16.0.1": true, "172.32.0.1": false, "192.168.0.5": true,
		"169.254.1.1": true, "100.100.1.1": true, "100.128.0.1": false, "fd00::1": true, "8.8.8.8": false, "2606:4700::1": false,
		"0.0.0.0": false, "224.0.0.1": false, "::ffff:192.168.1.1": true, "::ffff:8.8.8.8": false,
	} {
		if got := proxyableIP(netip.MustParseAddr(addr)); got != want {
			t.Errorf("%s: got %v, want %v", addr, got, want)
		}
	}
}

// A trusted page runs on the host's origin, so its HTTPS target's certificate
// must verify; a sandboxed page may reach a self-signed one.
func TestProxyVerifiesCertificatesOnlyForTrustedLinks(t *testing.T) {
	_, host, _ := setup(t, nil)
	target := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { io.WriteString(w, "secure") }))
	t.Cleanup(target.Close)
	for _, c := range []struct {
		trusted bool
		status  int
	}{{false, 200}, {true, 502}} {
		code, path := makeProxyLink(t, host.URL, target.URL+"/", c.trusted)
		if code != 200 {
			t.Fatalf("link %d %s", code, path)
		}
		if resp, body := fetchNoAuth(t, host.URL+path); resp.StatusCode != c.status {
			t.Errorf("trusted=%v: status %d, want %d (%s)", c.trusted, resp.StatusCode, c.status, body)
		}
	}
}

// Trust gives a page the host's origin, so it must not travel over cleartext a bystander can alter.
func TestTrustedProxyNeedsHTTPSOrLoopback(t *testing.T) {
	_, host, _ := setup(t, nil)
	for target, want := range map[string]int{
		"http://192.168.1.10:3000/": 400, "http://devbox/": 400, "http://localhost:5173/": 200, "http://127.0.0.1:5173/": 200,
		"http://0.0.0.0:5173/": 200, "https://192.168.1.10:8443/": 200,
	} {
		if code, body := makeProxyLink(t, host.URL, target, true); code != want {
			t.Errorf("trusted %s: %d (%s), want %d", target, code, body, want)
		}
		if code, body := makeProxyLink(t, host.URL, target, false); code != 200 {
			t.Errorf("sandboxed %s: %d (%s)", target, code, body)
		}
	}
}

// "localhost" can resolve to ::1 first while the dev server listens on IPv4 only; the proxy
// must fall back to the next address instead of failing on the first.
func TestProxyFallsBackToTheNextAddressOfAName(t *testing.T) {
	_, host, _ := setup(t, nil)
	target := proxyTarget(t) // httptest listens on 127.0.0.1 only
	port := target.URL[strings.LastIndex(target.URL, ":")+1:]
	code, path := makeProxyLink(t, host.URL, "http://localhost:"+port+"/echo", false)
	if code != 200 {
		t.Fatalf("link %d %s", code, path)
	}
	resp, body := fetchNoAuth(t, host.URL+path)
	if resp.StatusCode != 200 {
		t.Fatalf("proxied page %d %s", resp.StatusCode, body)
	}
}

// A sandboxed page throws on localStorage and cookies, so it gets in-memory ones; a trusted page
// shares the host's origin and keeps the real ones.
func TestSandboxedProxyPagesGetInMemoryStorage(t *testing.T) {
	_, host, _ := setup(t, nil)
	target := proxyTarget(t)
	for _, trusted := range []bool{false, true} {
		code, path := makeProxyLink(t, host.URL, target.URL+"/", trusted)
		if code != 200 {
			t.Fatalf("link %d %s", code, path)
		}
		_, body := fetchNoAuth(t, host.URL+path)
		if got := strings.Contains(body, "Object.defineProperty(window,n"); got == trusted {
			t.Errorf("trusted=%v: storage shim present=%v\n%s", trusted, got, body)
		}
		if !strings.Contains(body, "<script>(function(){var P='") {
			t.Errorf("trusted=%v: path shim missing", trusted)
		}
	}
}
