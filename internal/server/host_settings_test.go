package server

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"cc-remote/internal/netproxy"
)

type fakeSettings struct {
	saved   SavedHostSettings
	changes []HostSettingsChange
	fail    error
}

func (f *fakeSettings) Load() (SavedHostSettings, error) { return f.saved, nil }
func (f *fakeSettings) Save(c HostSettingsChange) error {
	if c.Revision != f.saved.Revision {
		return ErrHostSettingsChanged
	}
	if f.fail != nil {
		return f.fail
	}
	f.changes = append(f.changes, c)
	if c.Proxy != nil {
		f.saved.HasProxy = c.Proxy.Active()
		for k, v := range c.Proxy.Values() {
			os.Setenv(k, v)
		}
	}
	if c.ProjectShell != nil {
		f.saved.ProjectShell = *c.ProjectShell
	}
	if c.AllowOrigins != nil {
		f.saved.AllowOrigins = *c.AllowOrigins
	}
	return nil
}

func clearProxyEnv(t *testing.T) {
	for _, n := range netproxy.Names {
		t.Setenv(n, "")
		t.Setenv(strings.ToLower(n), "")
	}
}

func TestHostSettings(t *testing.T) {
	clearProxyEnv(t)
	t.Setenv("CC_REMOTE_ALLOW_ORIGINS", "https://env.example.com")
	s, ts, _ := setup(t, nil)
	t.Setenv("HTTPS_PROXY", "http://me:s3cret@127.0.0.1:7890")
	get := func() (hostSettingsReply, string) {
		code, b := request(t, ts, "GET", "/api/host-settings", nil, testToken)
		var v hostSettingsReply
		if code != 200 || json.Unmarshal(b, &v) != nil {
			t.Fatalf("%d %s", code, b)
		}
		return v, string(b)
	}
	if code, _ := request(t, ts, "GET", "/api/host-settings", nil, ""); code != 401 {
		t.Fatal(code)
	}
	v, raw := get()
	if v.Editable || v.Proxy.Source != "environment" || strings.Contains(raw, "s3cret") || strings.Contains(raw, testToken) {
		t.Fatal(raw)
	}
	if code, _ := request(t, ts, "PUT", "/api/host-settings", map[string]any{"proxy": map[string]string{}}, testToken); code != 409 {
		t.Fatal("a host started by hand must refuse edits", code)
	}

	store := &fakeSettings{saved: SavedHostSettings{Revision: "r1", HasProxy: true, EnvNames: []string{"MY_TOKEN"}}}
	s.cfg.HostSettings = store
	_ = os.WriteFile(filepath.Join(s.cfg.ClaudeConfigDir, "settings.json"), []byte(`{"env":{"https_proxy":"http://own:1"}}`), 0600)
	if v, _ = get(); !v.Editable || v.Revision != "r1" || v.Proxy.Source != "service" || !slices.Equal(v.Proxy.ClaudeOverrides, []string{"HTTPS_PROXY"}) || !slices.Equal(v.EnvOrigins, []string{"https://env.example.com"}) {
		t.Fatalf("%+v", v)
	}
	put := func(body map[string]any) (int, string) {
		code, b := request(t, ts, "PUT", "/api/host-settings", body, testToken)
		return code, string(b)
	}
	if code, b := put(map[string]any{"revision": "old", "proxy": map[string]string{}}); code != 409 || len(store.changes) != 0 {
		t.Fatal(code, b)
	}
	// The hidden password is kept, for the same server only.
	shown := v.Proxy.HTTPS
	if code, b := put(map[string]any{"revision": "r1", "proxy": map[string]string{"https": shown, "http": shown}}); code != 200 || strings.Contains(b, "s3cret") {
		t.Fatal(code, b)
	}
	if p := store.changes[0].Proxy; p.HTTP != "http://me:s3cret@127.0.0.1:7890" || !strings.Contains(p.No, "localhost") || store.changes[0].AllowOrigins != nil {
		t.Fatalf("%+v", store.changes[0])
	}
	if code, _ := put(map[string]any{"revision": "r1", "proxy": map[string]string{"https": strings.Replace(shown, "127.0.0.1", "10.0.0.9", 1)}}); code != 400 {
		t.Fatal("password sent to another server", code)
	}
	if code, b := put(map[string]any{"revision": "r1", "allowOrigins": []string{"https://CCR.example.com/", "https://ccr.example.com"}}); code != 200 || !s.allowedOrigin("https://ccr.example.com") || !s.allowedOrigin("https://env.example.com") {
		t.Fatal(code, b)
	}
	if code, _ := put(map[string]any{"revision": "r1", "allowOrigins": []string{"https://ccr.example.com/path"}}); code != 400 {
		t.Fatal(code)
	}
	// A page on an allowed site cannot remove itself.
	req, _ := http.NewRequest("PUT", ts.URL+"/api/host-settings", strings.NewReader(`{"revision":"r1","allowOrigins":[]}`))
	req.Header.Set("Authorization", "Bearer "+testToken)
	req.Header.Set("Origin", "https://ccr.example.com")
	resp, err := ts.Client().Do(req)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != 400 || !s.allowedOrigin("https://ccr.example.com") {
		t.Fatal(resp.StatusCode)
	}
	if code, _ := put(map[string]any{"revision": "r1", "allowOrigins": []string{}}); code != 200 || s.allowedOrigin("https://ccr.example.com") {
		t.Fatal("clearing the list", code)
	}
}

func TestProxyTestUsesTheDraft(t *testing.T) {
	clearProxyEnv(t)
	status := map[string]int{"a.example.com": 401, "b.example.com": 403, "c.example.com": 502}
	proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "" {
			t.Error("a credential was sent")
		}
		w.WriteHeader(status[r.Host])
	}))
	defer proxy.Close()
	old := proxyTestTargets
	proxyTestTargets = []proxyTestTarget{{"anthropic", "A", "http://a.example.com/"}, {"openai", "B", "http://b.example.com/"}, {"github", "C", "http://c.example.com/"}}
	defer func() { proxyTestTargets = old }()
	_, ts, _ := setup(t, nil)
	run := func(address string) []proxyTestResult {
		code, b := request(t, ts, "POST", "/api/host-settings/proxy-test", map[string]string{"http": address}, testToken)
		var v struct{ Results []proxyTestResult }
		if code != 200 || json.Unmarshal(b, &v) != nil || len(v.Results) != 3 {
			t.Fatalf("%d %s", code, b)
		}
		return v.Results
	}
	got := run(proxy.URL)
	if !got[0].OK || !got[0].Proxied || got[1].OK || got[1].Status != 403 || got[2].OK {
		t.Fatalf("%+v", got)
	}
	proxy.Close()
	if got = run(proxy.URL); got[0].OK || got[0].Error == "" {
		t.Fatalf("%+v", got)
	}
	if netproxy.Current().Active() {
		t.Fatal("a test must not change the settings")
	}
}

func TestHostStartSettings(t *testing.T) {
	s, ts, _ := setup(t, noRun)
	store := &fakeSettings{saved: SavedHostSettings{Revision: "r1", Language: "auto", ProjectShell: true, Restart: []string{"env"}}}
	s.cfg.HostSettings = store
	put := func(body map[string]any) (int, string) {
		body["revision"] = "r1"
		code, b := request(t, ts, "PUT", "/api/host-settings", body, testToken)
		return code, string(b)
	}
	code, b := put(map[string]any{"env": map[string]any{"set": map[string]string{"MY_KEY": "fixture-value-not-real"}, "remove": []string{"OLD"}}})
	if code != 200 || strings.Contains(b, "fixture-value-not-real") || !strings.Contains(b, `"needed":["env"]`) || store.changes[0].Env.Set["MY_KEY"] == "" {
		t.Fatal(code, b)
	}
	for _, bad := range []map[string]any{
		{"env": map[string]any{"set": map[string]string{"CC_REMOTE_TOKEN": "x"}}},
		{"env": map[string]any{"remove": []string{"cc_remote_project_shell"}}},
		{"env": map[string]any{"set": map[string]string{"https_proxy": "x"}}},
		{"env": map[string]any{"set": map[string]string{"A B": "x"}}},
		{"env": map[string]any{"set": map[string]string{"A": ""}}},
		{"env": map[string]any{"set": map[string]string{"A": "x\ny"}}},
		{"language": "fr"},
	} {
		if code, b = put(bad); code != 400 {
			t.Fatal(bad, code, b)
		}
	}
	if code, b = put(map[string]any{"projectShell": false}); code != 200 || !strings.Contains(b, `"projectShell":false`) {
		t.Fatal(code, b)
	}
	store.saved.ProjectShellLocked = true
	if code, b = put(map[string]any{"projectShell": true}); code != 403 || len(store.changes) != 2 {
		t.Fatal(code, b)
	}
}

func TestHostRestartInterruptsOnlyWhatWasConfirmed(t *testing.T) {
	s, ts, st := setup(t, noRun)
	restart := func(body map[string]any) (int, string) {
		code, b := request(t, ts, "POST", "/api/host-settings/restart", body, testToken)
		return code, string(b)
	}
	if code, _ := restart(map[string]any{"when": "idle"}); code != 501 {
		t.Fatal(code)
	}
	called := make(chan struct{}, 1)
	s.cfg.Restart = func() { called <- struct{}{} }
	for _, id := range []string{"first", "second"} {
		x, err := st.Create("busy work", t.TempDir(), id, false)
		if err != nil {
			t.Fatal(err)
		}
		_ = st.SetStatus(x.ID, "running")
	}
	if code, _ := request(t, ts, "POST", "/api/host-settings/restart", map[string]any{"when": "now"}, ""); code != 401 {
		t.Fatal(code)
	}
	if code, _ := restart(map[string]any{"when": "soon"}); code != 400 {
		t.Fatal(code)
	}
	if code, b := restart(map[string]any{"when": "now", "busy": []string{"busy work"}}); code != 409 || !strings.Contains(b, "busy work") || s.pendingRestart() {
		t.Fatal("interrupted an unconfirmed session", code, b)
	}
	if code, b := restart(map[string]any{"when": "now", "busy": []string{"busy work", "busy work"}}); code != 202 || !strings.Contains(b, `"restarting"`) {
		t.Fatal(code, b)
	}
	<-called
}
