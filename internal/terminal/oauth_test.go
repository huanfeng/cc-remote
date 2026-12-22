package terminal

import (
	"bytes"
	"encoding/json"
	"strings"
	"testing"
)

type fakeOAuthHost struct {
	items []oauthItem
	calls []string
	last  map[string]string
}

func (f *fakeOAuthHost) do(method, path string, body any, out any) error {
	f.calls = append(f.calls, method+" "+path)
	if b, ok := body.(map[string]string); ok {
		f.last = b
	}
	if method == "GET" {
		b, _ := json.Marshal(map[string]any{"profiles": f.items})
		return json.Unmarshal(b, out)
	}
	if method == "POST" {
		return json.Unmarshal([]byte(`{"id":"oauth:new1","name":"`+f.last["name"]+`"}`), out)
	}
	return nil
}

func TestRunOAuthCommands(t *testing.T) {
	host := &fakeOAuthHost{items: []oauthItem{{ID: "oauth:ab12", Name: "Team"}, {ID: "oauth:cd34", Name: "Personal", BaseURL: "https://gw.example.com"}}}
	token := func() (string, error) { return "sk-ant-oat01-x", nil }
	baseURL := ""
	run := func(sub string, names ...string) (string, error) {
		var out bytes.Buffer
		err := runOAuth(host, &out, sub, names, baseURL, token)
		return out.String(), err
	}

	if out, err := run("ls"); err != nil || !strings.Contains(out, "oauth:ab12\tTeam") || strings.Contains(out, "sk-ant") {
		t.Fatal(out, err)
	}
	if _, err := run("rm", "team"); err != nil || host.calls[len(host.calls)-1] != "DELETE /api/profiles/oauth/ab12" {
		t.Fatal("rm by name, any case:", host.calls, err)
	}
	if _, err := run("rm", "oauth:cd34"); err != nil || host.calls[len(host.calls)-1] != "DELETE /api/profiles/oauth/cd34" {
		t.Fatal("rm by id:", host.calls, err)
	}
	if _, err := run("token", "Personal"); err != nil || host.last["token"] != "sk-ant-oat01-x" || host.calls[len(host.calls)-1] != "PATCH /api/profiles/oauth/cd34" {
		t.Fatal("token:", host.calls, host.last, err)
	}
	if _, err := run("rename", "Personal", "Home"); err != nil || host.last["name"] != "Home" {
		t.Fatal("rename:", host.last, err)
	}
	if out, err := run("add", "Work"); err != nil || !strings.Contains(out, "oauth:new1") || host.last["token"] != "sk-ant-oat01-x" {
		t.Fatal("add:", out, err)
	}
	if _, sent := host.last["baseUrl"]; sent {
		t.Fatal("no address given: none must be sent", host.last)
	}
	baseURL = "https://new.example.com"
	if _, err := run("add", "Gateway"); err != nil || host.last["baseUrl"] != baseURL {
		t.Fatal("add --base-url:", host.last, err)
	}
	if out, _ := run("ls"); !strings.Contains(out, "Personal\thttps://gw.example.com") {
		t.Fatal("ls shows the address:", out)
	}
	if _, err := run("url", "Team", "https://other.example.com"); err != nil || host.last["baseUrl"] != "https://other.example.com" || host.calls[len(host.calls)-1] != "PATCH /api/profiles/oauth/ab12" {
		t.Fatal("url:", host.calls, host.last, err)
	}
	if _, err := run("url", "Personal", "official"); err != nil {
		t.Fatal(err)
	} else if v, sent := host.last["baseUrl"]; !sent || v != "" {
		t.Fatal("official must clear the address:", host.last)
	}
	if _, err := run("rm", "missing"); err == nil {
		t.Fatal("unknown name must fail")
	}
	empty := func() (string, error) { return "", nil }
	before := len(host.calls)
	if err := runOAuth(host, &bytes.Buffer{}, "add", []string{"X"}, "", empty); err == nil || len(host.calls) != before+1 {
		t.Fatal("an empty token must be refused without a write request:", err, host.calls)
	}
}
