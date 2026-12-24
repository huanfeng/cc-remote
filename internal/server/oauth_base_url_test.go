package server

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"cc-remote/internal/claude"
	"cc-remote/internal/store"
)

func TestOAuthBaseURLLifecycle(t *testing.T) {
	s, ts, st := setup(t, nil)
	s.cfg.DataDir = t.TempDir()
	for _, bad := range []string{"http://192.168.1.5:8080", "http://gw.example.com", "ftp://gw.example.com", "https://u:p@gw.example.com", "https://gw.example.com?x=1", "gw.example.com"} {
		if code, b := request(t, ts, "POST", "/api/profiles/oauth", map[string]string{"name": "Bad", "token": "sk-ant-oat01-x", "baseUrl": bad}, testToken); code != 400 {
			t.Fatalf("%s: %d %s", bad, code, b)
		}
	}
	code, b := request(t, ts, "POST", "/api/profiles/oauth", map[string]string{"name": "Gateway", "token": "sk-ant-oat01-first", "baseUrl": " https://gw.example.com/relay/ "}, testToken)
	var created struct{ ID, BaseURL string }
	if code != 201 || json.Unmarshal(b, &created) != nil || created.BaseURL != "https://gw.example.com/relay" {
		t.Fatalf("create %d %s", code, b)
	}
	if _, b = request(t, ts, "GET", "/api/profiles/oauth", nil, testToken); !strings.Contains(string(b), `"baseUrl":"https://gw.example.com/relay"`) || strings.Contains(string(b), "first") {
		t.Fatalf("list %s", b)
	}
	code, b = request(t, ts, "POST", "/api/sessions", map[string]string{"cwd": t.TempDir(), "profileId": created.ID}, testToken)
	var x store.Session
	if code != 201 || json.Unmarshal(b, &x) != nil {
		t.Fatalf("session %d %s", code, b)
	}
	x, _ = st.Get(x.ID)
	launch := func() claude.Options {
		o := claude.Options{}
		if err := s.profileOptions(x, &o); err != nil {
			t.Fatal(err)
		}
		return o
	}
	first := launch()
	if first.ProfileEnv["ANTHROPIC_BASE_URL"] != "https://gw.example.com/relay" || first.ProfileEnv[claude.OAuthEnvKey] != "sk-ant-oat01-first" {
		t.Fatal(first.ProfileEnv)
	}
	patch := func(body map[string]string) {
		t.Helper()
		if code, b := request(t, ts, "PATCH", "/api/profiles/oauth/"+strings.TrimPrefix(created.ID, "oauth:"), body, testToken); code != 200 {
			t.Fatalf("%d %s", code, b)
		}
	}
	patch(map[string]string{"name": "Renamed"})
	if launch().ProfileEnv["ANTHROPIC_BASE_URL"] != "https://gw.example.com/relay" {
		t.Fatal("an edit without an address must keep it")
	}
	patch(map[string]string{"baseUrl": "http://127.0.0.1:8080"})
	second := launch()
	if second.ProfileEnv["ANTHROPIC_BASE_URL"] != "http://127.0.0.1:8080" {
		t.Fatal(second.ProfileEnv)
	}
	key := func(o claude.Options) string { return tokenFingerprint(oauthLogin(o.ProfileEnv).Key(), nil) }
	if key(first) == key(second) {
		t.Fatal("a changed address must restart the process")
	}
	patch(map[string]string{"baseUrl": ""})
	third := launch()
	if v, ok := third.ProfileEnv["ANTHROPIC_BASE_URL"]; !ok || v != "" {
		t.Fatal("the official address must still blank the host's own", third.ProfileEnv)
	}
	if key(third) != tokenFingerprint("sk-ant-oat01-first", nil) {
		t.Fatal("without an address the stored key must not change")
	}
}

// With a custom address no request may reach the official one, whatever the
// gateway answers.
func TestOAuthUsageGoesOnlyToTheCustomAddress(t *testing.T) {
	clearProviderEnv(t)
	official := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		t.Errorf("official address contacted: %s", r.URL.Path)
	}))
	defer official.Close()
	oldUsage, oldMessages, oldProfile := claude.UsageURL, claude.MessagesURL, claude.ProfileURL
	claude.UsageURL, claude.MessagesURL, claude.ProfileURL = official.URL, official.URL, official.URL
	defer func() { claude.UsageURL, claude.MessagesURL, claude.ProfileURL = oldUsage, oldMessages, oldProfile }()

	for _, tc := range []struct {
		name          string
		usage         func(http.ResponseWriter)
		headers       bool
		percent       float64
		errText       string
		probes, again int32 // inference requests at first, and after two more minutes
	}{
		{"served", func(w http.ResponseWriter) { _, _ = w.Write([]byte(`{"five_hour":{"utilization":42}}`)) }, true, 42, "", 0, 0},
		{"missing", func(w http.ResponseWriter) { w.WriteHeader(404) }, true, 12, "", 1, 1},
		{"web page", func(w http.ResponseWriter) { _, _ = w.Write([]byte(`<html>`)) }, true, 12, "", 1, 1},
		{"no limits anywhere", func(w http.ResponseWriter) { w.WriteHeader(404) }, false, 0, "unsupported", 1, 1},
		{"token refused", func(w http.ResponseWriter) { w.WriteHeader(401) }, true, 0, "expired", 0, 0},
		{"gateway down", func(w http.ResponseWriter) { w.WriteHeader(502) }, true, 0, "usage request refused (HTTP 502)", 0, 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var probes atomic.Int32
			gateway := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Header.Get("Authorization") != "Bearer sk-ant-oat01-gw" {
					t.Errorf("auth %q", r.Header.Get("Authorization"))
				}
				switch r.URL.Path {
				case "/relay/api/oauth/usage":
					tc.usage(w)
				case "/relay/v1/messages":
					probes.Add(1)
					if tc.headers {
						w.Header().Set("anthropic-ratelimit-unified-5h-utilization", "0.12")
					}
					_, _ = w.Write([]byte(`{}`))
				case "/relay/api/oauth/profile":
					w.WriteHeader(404)
				default:
					t.Errorf("path %s", r.URL.Path)
				}
			}))
			defer gateway.Close()
			s, ts, _ := setup(t, nil)
			s.cfg.DataDir = t.TempDir()
			code, b := request(t, ts, "POST", "/api/profiles/oauth", map[string]string{"name": "Gateway", "token": "sk-ant-oat01-gw", "baseUrl": gateway.URL + "/relay"}, testToken)
			var created struct{ ID string }
			if code != 201 || json.Unmarshal(b, &created) != nil {
				t.Fatalf("%d %s", code, b)
			}
			r := s.readOAuthUsage(created.ID, usageFresh)
			if r.Error != tc.errText || tc.percent > 0 && (r.Usage == nil || r.Usage.FiveHour.Percent != tc.percent) || probes.Load() != tc.probes {
				t.Fatalf("%+v %+v probes=%d", r, r.Usage, probes.Load())
			}
			s.accountUsage.get(created.ID).fetchedAt = time.Now().Add(-2 * time.Minute)
			s.readOAuthUsage(created.ID, usageFresh)
			if probes.Load() != tc.again {
				t.Fatalf("probes=%d", probes.Load())
			}
			// The monitor asks for the identity too, also only at the gateway.
			_, _ = s.monitorSnapshot()
			if _, known, err := s.monitorClaudeIdentity(context.Background(), oauthEntry{Token: "sk-ant-oat01-gw", BaseURL: gateway.URL + "/relay"}.login()); err != nil || known {
				t.Fatal(known, err)
			}
		})
	}
}

func TestOAuthUsageCacheIsSeparatePerAddress(t *testing.T) {
	s, _, _ := setup(t, nil)
	s.cfg.DataDir = t.TempDir()
	_, _ = s.monitorSnapshot()
	id := "claude:direct"
	s.monitor.state.Bindings[monitorHash("tok")] = monitorBinding{ID: id, Known: true}
	s.monitor.state.Accounts[id] = monitorAccount{ID: id, Provider: "claude", Active: true, Available: true}
	if v := s.cachedProfileUsage(claude.OAuthToken{AccessToken: "tok"}); v.AccountID != id {
		t.Fatalf("existing bindings must stay valid: %+v", v)
	}
	if v := s.cachedProfileUsage(claude.OAuthToken{AccessToken: "tok", BaseURL: "https://gw.example.com"}); v.AccountID != "" {
		t.Fatalf("another address must not reuse the reading: %+v", v)
	}
}

// A gateway's own token may have any form, but never goes to the official address.
func TestOAuthGatewayTokenNeedsItsAddress(t *testing.T) {
	s, ts, _ := setup(t, nil)
	s.cfg.DataDir = t.TempDir()
	add := func(name, token, base string) (int, string) {
		code, b := request(t, ts, "POST", "/api/profiles/oauth", map[string]string{"name": name, "token": token, "baseUrl": base}, testToken)
		return code, string(b)
	}
	const token, gateway = "fixture.gateway/token+not-real==", "https://gw.example.com"
	if code, b := add("Official", token, ""); code != 400 || !strings.Contains(b, "API address") || strings.Contains(b, token) {
		t.Fatal(code, b)
	}
	for _, bad := range []string{"", "two words", strings.Repeat("x", oauthTokenMax+1)} {
		if code, b := add("Bad", bad, gateway); code != 400 {
			t.Fatal(len(bad), code, b)
		}
	}
	code, b := add("Gateway", token, gateway)
	var created struct{ ID string }
	if code != 201 || json.Unmarshal([]byte(b), &created) != nil {
		t.Fatal(code, b)
	}
	edit := func(body map[string]string) int {
		code, _ := request(t, ts, "PATCH", "/api/profiles/oauth/"+strings.TrimPrefix(created.ID, "oauth:"), body, testToken)
		return code
	}
	if code := edit(map[string]string{"name": "Renamed"}); code != 200 {
		t.Fatal("rename", code)
	}
	if code := edit(map[string]string{"baseUrl": ""}); code != 400 {
		t.Fatal("the gateway's token would go to the official address", code)
	}
	if e, ok, err := findOAuthEntry(s.cfg.DataDir, strings.TrimPrefix(created.ID, "oauth:")); err != nil || !ok || e.BaseURL != gateway || e.Token != token || e.Name != "Renamed" {
		t.Fatalf("%+v %v %v", e, ok, err)
	}
	if code := edit(map[string]string{"baseUrl": "", "token": "sk-ant-oat01-official"}); code != 200 {
		t.Fatal("back to an official account", code)
	}
}
