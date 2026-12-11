package server

import (
	"bytes"
	"compress/gzip"
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httputil"
	"net/netip"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"cc-remote/internal/store"
)

// Links in a conversation often point at the host itself (localhost:5173) or
// at its network, which a phone or another computer cannot reach. A proxy link
// lets the page open them through the host:
//
//	POST /api/proxy/links {url}  ->  {path: "/p/<id>/…"}   (needs the access token)
//	GET  /p/<id>/…                                          (the id is the credential)
//
// The id stands for one origin (scheme://host:port) that an authenticated user
// chose, so a link cannot be used to reach anything else. Only loopback,
// private, link-local and shared (CGNAT) addresses are allowed, checked at
// connection time against what the name resolves to; the host's own port is
// refused. Pages are sandboxed (an opaque origin) unless the user marked the
// link as trusted, because a proxied page otherwise runs on the host's own
// origin and could read the access token the web app keeps.

const (
	proxyLinkTTL    = 12 * time.Hour
	maxProxyLinks   = 64
	maxRewriteBytes = 8 << 20
	proxySandbox    = "sandbox allow-scripts allow-forms allow-popups allow-modals allow-downloads"
)

type proxyLink struct {
	id      string
	origin  *url.URL // scheme and host only
	trusted bool
	made    time.Time
}

type proxyLinks struct {
	sync.Mutex
	byID map[string]*proxyLink
}

func (p *proxyLinks) get(id string) *proxyLink {
	p.Lock()
	defer p.Unlock()
	l := p.byID[id]
	if l != nil && time.Since(l.made) > proxyLinkTTL {
		delete(p.byID, id)
		return nil
	}
	return l
}

func (p *proxyLinks) add(origin *url.URL, trusted bool) *proxyLink {
	p.Lock()
	defer p.Unlock()
	if p.byID == nil {
		p.byID = map[string]*proxyLink{}
	}
	var oldest *proxyLink
	for _, l := range p.byID {
		if time.Since(l.made) > proxyLinkTTL {
			delete(p.byID, l.id)
			continue
		}
		if l.origin.String() == origin.String() && l.trusted == trusted {
			l.made = time.Now()
			return l
		}
		if oldest == nil || l.made.Before(oldest.made) {
			oldest = l
		}
	}
	if len(p.byID) >= maxProxyLinks && oldest != nil {
		delete(p.byID, oldest.id)
	}
	l := &proxyLink{id: store.ID(), origin: origin, trusted: trusted, made: time.Now()}
	p.byID[l.id] = l
	return l
}

// proxyableIP reports whether an address is one the proxy may connect to: one
// that is not on the public internet.
func proxyableIP(ip netip.Addr) bool {
	ip = ip.Unmap()
	if ip.IsUnspecified() || ip.IsMulticast() {
		return false
	}
	if ip.IsLoopback() || ip.IsPrivate() || ip.IsLinkLocalUnicast() {
		return true
	}
	cgnat := netip.MustParsePrefix("100.64.0.0/10") // shared address space, e.g. Tailscale
	return cgnat.Contains(ip)
}

// ownPort reports whether addr (host:port) is one of this host's listening ports.
func (s *Server) ownPort(port string) bool {
	s.mu.Lock()
	listen := s.listen
	s.mu.Unlock()
	for _, a := range strings.FieldsFunc(listen, func(r rune) bool { return r == ',' || r == ' ' }) {
		if _, p, err := net.SplitHostPort(a); err == nil && p == port {
			return true
		}
	}
	return false
}

// proxyTransport dials only allowed addresses. Certificates are verified for
// trusted links, whose pages run on the host's own origin and can read the
// access token, so a forged server must not be able to feed them script.
// Sandboxed pages have an opaque origin, so they may reach internal services
// that use self-signed certificates.
func (s *Server) proxyTransport(trusted bool) *http.Transport {
	return &http.Transport{
		Proxy:               nil,
		TLSClientConfig:     &tls.Config{InsecureSkipVerify: !trusted},
		MaxIdleConnsPerHost: 4,
		IdleConnTimeout:     30 * time.Second,
		DialContext: func(ctx context.Context, network, addr string) (net.Conn, error) {
			host, port, err := net.SplitHostPort(addr)
			if err != nil {
				return nil, err
			}
			ips, err := net.DefaultResolver.LookupNetIP(ctx, "ip", host)
			if err != nil {
				return nil, err
			}
			// A name often resolves to both ::1 and 127.0.0.1 while the server listens on
			// one of them, so every allowed address is tried in turn, not just the first.
			var failure error
			for _, ip := range ips {
				if !proxyableIP(ip) {
					continue
				}
				if ip.Unmap().IsLoopback() && s.ownPort(port) {
					return nil, errors.New("the host's own port cannot be proxied")
				}
				var d net.Dialer
				conn, err := d.DialContext(ctx, network, net.JoinHostPort(ip.Unmap().String(), port))
				if err == nil {
					return conn, nil
				}
				if failure == nil {
					failure = err
				}
				if ctx.Err() != nil {
					break
				}
			}
			if failure != nil {
				return nil, failure
			}
			return nil, errors.New("only loopback, private and local network addresses can be proxied")
		},
	}
}

// proxyLinkAPI is POST /api/proxy/links.
func (s *Server) proxyLinkAPI(w http.ResponseWriter, r *http.Request) {
	l := s.lang(r)
	var req struct {
		URL     string `json:"url"`
		Trusted bool   `json:"trusted"`
	}
	if !decode(w, r, &req) {
		return
	}
	u, err := url.Parse(strings.TrimSpace(req.URL))
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Hostname() == "" || u.User != nil {
		fail(w, 400, l.T("Only http and https links can be opened through the host", "只能经宿主打开 http 和 https 链接"))
		return
	}
	host := u.Hostname()
	if ip, err := netip.ParseAddr(host); err == nil {
		if ip.IsUnspecified() { // 0.0.0.0 is what servers print; it means this machine
			host = "127.0.0.1"
		} else if !proxyableIP(ip) {
			fail(w, 400, l.T("This address is on the public internet; open it directly", "该地址在公网上，请直接打开"))
			return
		}
	}
	// A trusted page runs on the host's own origin and can read the access token. Over cleartext
	// HTTP anyone on the path could inject script into it, so only a loopback target (which never
	// leaves this machine) or an HTTPS one, whose certificate is checked, may be trusted.
	if req.Trusted && u.Scheme == "http" {
		ip, err := netip.ParseAddr(host)
		if !(strings.EqualFold(host, "localhost") || err == nil && ip.IsLoopback()) {
			fail(w, 400, l.T("A trusted site must use https (or be on this host). Open it without trust, or use https.", "信任的站点必须使用 https（或位于宿主本机）。请不选信任打开，或改用 https。"))
			return
		}
	}
	port := u.Port()
	if port == "" {
		port = map[string]string{"http": "80", "https": "443"}[u.Scheme]
	}
	if n, _ := strconv.Atoi(port); n < 1 || n > 65535 {
		fail(w, 400, l.T("Invalid port", "端口无效"))
		return
	}
	if s.ownPort(port) {
		if ip, err := netip.ParseAddr(host); (err == nil && ip.IsLoopback()) || strings.EqualFold(host, "localhost") {
			fail(w, 400, l.T("This is the host's own address; open it directly", "这是宿主自己的地址，请直接打开"))
			return
		}
	}
	origin := &url.URL{Scheme: u.Scheme, Host: net.JoinHostPort(host, port)}
	link := s.proxies.add(origin, req.Trusted)
	path := "/p/" + link.id + u.EscapedPath()
	if u.EscapedPath() == "" {
		path += "/"
	}
	if u.RawQuery != "" {
		path += "?" + u.RawQuery
	}
	if u.Fragment != "" {
		path += "#" + u.EscapedFragment()
	}
	respond(w, 200, map[string]any{"path": path, "id": link.id, "trusted": link.trusted, "expiresAt": link.made.Add(proxyLinkTTL).UTC().Format(time.RFC3339)})
}

var (
	htmlAttr = regexp.MustCompile(`(?i)(\s(?:src|href|action|poster|formaction|data-src)\s*=\s*)(["'])/([^/"'])`)
	cssURL   = regexp.MustCompile(`(?i)(url\(\s*["']?|@import\s+["'])/([^/"')])`)
	jsImport = regexp.MustCompile(`(\bfrom\s*|\bimport\s*\(?\s*)(["'])/([^/"'])`)
	headOpen = regexp.MustCompile(`(?i)<head[^>]*>`)
)

// proxyShim reroutes what a page requests from script (fetch, XMLHttpRequest,
// WebSocket, EventSource and history) when it names a path on the page's own
// origin, so the prefix is not lost.
const proxyShim = `<script>(function(){var P='%s';function fix(u){try{var x=new URL(u,location.href);if(x.host===location.host&&x.pathname.indexOf(P+'/')!==0&&x.pathname!==P){x.pathname=P+x.pathname}return x}catch(e){return null}}
var f=window.fetch;if(f)window.fetch=function(i,o){try{if(typeof i==='string'||i instanceof URL){var x=fix(i);if(x)i=x.href}else if(i&&i.url){var y=fix(i.url);if(y)i=new Request(y.href,i)}}catch(e){}return f.call(this,i,o)};
var xo=XMLHttpRequest.prototype.open;XMLHttpRequest.prototype.open=function(m,u){var x=fix(u);if(x)arguments[1]=x.href;return xo.apply(this,arguments)};
['WebSocket','EventSource'].forEach(function(n){var C=window[n];if(!C)return;var W=function(u,p){var x=fix(u);if(x)u=x.href;return p===undefined?new C(u):new C(u,p)};W.prototype=C.prototype;for(var k in C){try{W[k]=C[k]}catch(e){}}window[n]=W});
['pushState','replaceState'].forEach(function(n){var h=history[n];history[n]=function(s,t,u){if(u){var x=fix(u);if(x)u=x.pathname+x.search+x.hash}return h.call(this,s,t,u)}});
})();</script>`

// proxyStorageShim gives a sandboxed page (an opaque origin) in-memory localStorage,
// sessionStorage and cookies. The browser throws a SecurityError on touching them there, which
// stops most pages before they draw anything. Nothing is kept across a reload and the page
// still cannot read the web app's saved token.
const proxyStorageShim = `<script>(function(){
function mem(){var d={};return{get length(){return Object.keys(d).length},key:function(i){var k=Object.keys(d)[i];return k===undefined?null:k},getItem:function(k){k=String(k);return Object.prototype.hasOwnProperty.call(d,k)?d[k]:null},setItem:function(k,v){d[String(k)]=String(v)},removeItem:function(k){delete d[String(k)]},clear:function(){d={}}}}
['localStorage','sessionStorage'].forEach(function(n){try{window[n].getItem('x');return}catch(e){}try{var s=mem();Object.defineProperty(window,n,{configurable:true,get:function(){return s}})}catch(e){}});
try{void document.cookie}catch(e){var jar={};try{Object.defineProperty(document,'cookie',{configurable:true,get:function(){return Object.keys(jar).map(function(k){return k+'='+jar[k]}).join('; ')},set:function(v){var p=String(v).split(';'),kv=p[0],i=kv.indexOf('=');if(i<0)return;var k=kv.slice(0,i).trim(),val=kv.slice(i+1).trim(),gone=/max-age=0|max-age=-/i.test(v)||p.some(function(x){var m=/^\s*expires\s*=(.*)$/i.exec(x);return m&&Date.parse(m[1])<Date.now()});if(gone)delete jar[k];else jar[k]=val}})}catch(e2){}}
})();</script>`

func rewriteProxyBody(kind string, body []byte, prefix string, sandboxed bool) []byte {
	add := func(re *regexp.Regexp, b []byte) []byte {
		return re.ReplaceAll(b, []byte("${1}"+prefix+"/${2}"))
	}
	switch kind {
	case "html":
		body = htmlAttr.ReplaceAll(body, []byte("${1}${2}"+prefix+"/${3}"))
		shim := fmt.Sprintf(proxyShim, prefix)
		if sandboxed {
			shim = proxyStorageShim + shim
		}
		if loc := headOpen.FindIndex(body); loc != nil {
			return append(append(append([]byte{}, body[:loc[1]]...), shim...), body[loc[1]:]...)
		}
		return append([]byte(shim), body...)
	case "css":
		return add(cssURL, body)
	case "js":
		return jsImport.ReplaceAll(body, []byte("${1}${2}"+prefix+"/${3}"))
	}
	return body
}

func bodyKind(contentType string) string {
	ct := strings.ToLower(contentType)
	switch {
	case strings.HasPrefix(ct, "text/html"):
		return "html"
	case strings.HasPrefix(ct, "text/css"):
		return "css"
	case strings.Contains(ct, "javascript"):
		return "js"
	}
	return ""
}

// proxyPage serves GET /p/<id>/…
func (s *Server) proxyPage(w http.ResponseWriter, r *http.Request) {
	rest := strings.TrimPrefix(r.URL.Path, "/p/")
	id, tail, _ := strings.Cut(rest, "/")
	link := s.proxies.get(id)
	w.Header().Set("Referrer-Policy", "no-referrer")
	if link == nil {
		http.Error(w, s.lang(r).T("This proxy link has expired. Open the link again from the conversation.", "这个反代链接已过期，请回到对话里重新打开。"), http.StatusGone)
		return
	}
	if tail == "" && r.URL.Path == "/p/"+id { // /p/<id> -> /p/<id>/
		http.Redirect(w, r, r.URL.Path+"/"+queryOf(r), http.StatusMovedPermanently)
		return
	}
	prefix := "/p/" + id
	proxy := &httputil.ReverseProxy{
		Transport: s.proxyTransport(link.trusted),
		Rewrite: func(pr *httputil.ProxyRequest) {
			out := pr.Out
			out.URL.Scheme, out.URL.Host = link.origin.Scheme, link.origin.Host
			out.URL.Path, out.URL.RawPath = "/"+tail, ""
			out.Host = link.origin.Host
			out.Header.Del("Authorization")
			out.Header.Set("Accept-Encoding", "identity")
			if o := out.Header.Get("Origin"); o != "" {
				out.Header.Set("Origin", link.origin.String())
			}
			if ref := out.Header.Get("Referer"); ref != "" {
				out.Header.Set("Referer", link.origin.String()+"/")
			}
		},
		ModifyResponse: func(resp *http.Response) error {
			h := resp.Header
			h.Del("Content-Security-Policy")
			h.Del("Content-Security-Policy-Report-Only")
			h.Del("X-Frame-Options")
			if !link.trusted {
				h.Set("Content-Security-Policy", proxySandbox)
				h.Set("Access-Control-Allow-Origin", "*") // the sandboxed page's origin is opaque
			}
			if loc := h.Get("Location"); loc != "" {
				if u, err := url.Parse(loc); err == nil {
					switch {
					case u.IsAbs() && strings.EqualFold(u.Host, link.origin.Host):
						h.Set("Location", prefix+u.EscapedPath()+queryOf2(u))
					case !u.IsAbs() && strings.HasPrefix(loc, "/") && !strings.HasPrefix(loc, "//"):
						h.Set("Location", prefix+loc)
					}
				}
			}
			cookies := h.Values("Set-Cookie")
			if len(cookies) > 0 {
				h.Del("Set-Cookie")
				for _, c := range cookies {
					h.Add("Set-Cookie", rewriteCookie(c, prefix))
				}
			}
			kind := bodyKind(h.Get("Content-Type"))
			if kind == "" || resp.StatusCode == http.StatusSwitchingProtocols || resp.ContentLength > maxRewriteBytes || h.Get("Content-Range") != "" {
				return nil
			}
			reader := resp.Body
			if strings.EqualFold(h.Get("Content-Encoding"), "gzip") {
				gz, err := gzip.NewReader(resp.Body)
				if err != nil {
					return nil
				}
				reader = gz
				h.Del("Content-Encoding")
			} else if h.Get("Content-Encoding") != "" {
				return nil
			}
			body, err := io.ReadAll(io.LimitReader(reader, maxRewriteBytes+1))
			resp.Body.Close()
			if err != nil || len(body) > maxRewriteBytes {
				return errors.New("page too large to proxy")
			}
			body = rewriteProxyBody(kind, body, prefix, !link.trusted)
			resp.Body = io.NopCloser(bytes.NewReader(body))
			resp.ContentLength = int64(len(body))
			h.Set("Content-Length", strconv.Itoa(len(body)))
			h.Del("Etag")
			return nil
		},
		ErrorHandler: func(w http.ResponseWriter, r *http.Request, err error) {
			http.Error(w, s.lang(r).F("Could not reach %s: %s", "无法连接 %s：%s", link.origin.Host, err.Error()), http.StatusBadGateway)
		},
	}
	proxy.ServeHTTP(w, r)
}

func queryOf(r *http.Request) string {
	if r.URL.RawQuery == "" {
		return ""
	}
	return "?" + r.URL.RawQuery
}

func queryOf2(u *url.URL) string {
	out := ""
	if u.RawQuery != "" {
		out += "?" + u.RawQuery
	}
	if u.Fragment != "" {
		out += "#" + u.EscapedFragment()
	}
	return out
}

var cookiePath = regexp.MustCompile(`(?i);\s*path=([^;]*)`)
var cookieDomain = regexp.MustCompile(`(?i);\s*domain=[^;]*`)

// rewriteCookie keeps a proxied site's cookies inside its own prefix.
func rewriteCookie(c, prefix string) string {
	c = cookieDomain.ReplaceAllString(c, "")
	if cookiePath.MatchString(c) {
		return cookiePath.ReplaceAllStringFunc(c, func(m string) string {
			p := cookiePath.FindStringSubmatch(m)[1]
			return "; Path=" + prefix + "/" + strings.TrimPrefix(p, "/")
		})
	}
	return c + "; Path=" + prefix + "/"
}
