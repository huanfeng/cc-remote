package netproxy

import (
	"net/http"
	"net/url"
	"strings"
	"testing"

	"cc-remote/internal/i18n"
)

func clearEnv(t *testing.T) {
	for _, n := range Names {
		t.Setenv(n, "")
		t.Setenv(strings.ToLower(n), "")
	}
}

func TestFromEnvironmentFollowsChanges(t *testing.T) {
	clearEnv(t)
	req, _ := http.NewRequest("GET", "https://api.example.com/", nil)
	via := func() string {
		u, err := FromEnvironment(req)
		if err != nil {
			t.Fatal(err)
		}
		if u == nil {
			return ""
		}
		return u.String()
	}
	if via() != "" {
		t.Fatal("no proxy expected")
	}
	t.Setenv("ALL_PROXY", "socks5://127.0.0.1:1")
	if via() != "socks5://127.0.0.1:1" {
		t.Fatal(via())
	}
	t.Setenv("ALL_PROXY", "socks://127.0.0.1:3")
	if via() != "socks5://127.0.0.1:3" {
		t.Fatal(via())
	}
	t.Setenv("HTTPS_PROXY", "http://127.0.0.1:2")
	if via() != "http://127.0.0.1:2" {
		t.Fatal(via())
	}
	t.Setenv("NO_PROXY", ".example.com")
	if via() != "" {
		t.Fatal("exception ignored")
	}
	local, _ := url.Parse("http://127.0.0.1:8787/")
	if u, _ := (Settings{All: "http://p:1"}).For(local); u != nil {
		t.Fatal("loopback must stay direct")
	}
}

func TestNormalize(t *testing.T) {
	got, err := Settings{HTTPS: " 127.0.0.1:7890 ", HTTP: "socks5://h:1/", No: "10.0.0.0/8 ; localhost"}.Normalize(i18n.EN)
	if err != nil || got.HTTPS != "http://127.0.0.1:7890" || got.HTTP != "socks5://h:1" || got.No != "10.0.0.0/8,localhost,127.0.0.1,::1" {
		t.Fatalf("%+v %v", got, err)
	}
	if got, err = (Settings{All: "socks://h:1"}).Normalize(i18n.EN); err != nil || got.All != "socks5://h:1" {
		t.Fatalf("socks: %+v %v", got, err)
	}
	if got, err = (Settings{}).Normalize(i18n.EN); err != nil || got != (Settings{}) {
		t.Fatalf("empty: %+v %v", got, err)
	}
	for _, bad := range []string{"ftp://h:1", "http://", "http://h:1/path", "http://u:secret@h:1?x=y", "http://h:1\nX=y", "http://u:secret@h:bad"} {
		if _, err := (Settings{HTTPS: bad}).Normalize(i18n.EN); err == nil || strings.Contains(err.Error(), "secret") {
			t.Fatalf("%q: %v", bad, err)
		}
	}
	if _, err := (Settings{No: "a\nb"}).Normalize(i18n.EN); err == nil {
		t.Fatal("newline accepted")
	}
}

func TestPasswordsReturnOnlyToTheirServer(t *testing.T) {
	saved := Settings{HTTPS: "http://me:s3cret@proxy.example.com:1"}
	shown := saved.Redacted()
	if strings.Contains(shown.HTTPS, "s3cret") {
		t.Fatal(shown)
	}
	shown.HTTP = shown.HTTPS
	got, err := shown.WithPasswords(i18n.EN, saved)
	if err != nil || got.HTTPS != saved.HTTPS || got.HTTP != saved.HTTPS {
		t.Fatalf("%+v %v", got, err)
	}
	for _, v := range []string{"http://me:xxxxx@evil.example.com:1", "http://you:xxxxx@proxy.example.com:1", "https://me:xxxxx@proxy.example.com:1"} {
		if got, err := (Settings{HTTPS: v}).WithPasswords(i18n.EN, saved); err == nil || strings.Contains(got.HTTPS, "s3cret") {
			t.Fatalf("%s: %+v %v", v, got, err)
		}
	}
}

func TestRedactAddress(t *testing.T) {
	for v, want := range map[string]string{
		"":                         "",
		"127.0.0.1:7890":           "127.0.0.1:7890",
		"http://h:1":               "http://h:1",
		"me:s3cret@127.0.0.1:7890": "http://me:xxxxx@127.0.0.1:7890",
		"socks5://me:s3cret@h:1":   "socks5://me:xxxxx@h:1",
		"http://me:12/s3cret@h:1":  "(invalid)",
		"me:s3cret/x@h:1":          "(invalid)",
		"http://me:s3cret@h:bad":   "(invalid)",
	} {
		if got := RedactAddress(v); got != want {
			t.Errorf("%q: %q, want %q", v, got, want)
		}
	}
	// From the environment, without a scheme: the hidden password still finds its way back.
	saved := Settings{HTTPS: "me:s3cret@127.0.0.1:7890"}
	got, err := saved.Redacted().WithPasswords(i18n.EN, saved)
	if err != nil || got.HTTPS != saved.HTTPS {
		t.Fatalf("%+v %v", got, err)
	}
}
