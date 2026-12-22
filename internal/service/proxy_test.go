package service

import (
	"os"
	"reflect"
	"strings"
	"testing"

	"cc-remote/internal/netproxy"
)

func TestSetProxyKeepsSpellingsAndOtherVariables(t *testing.T) {
	old := map[string]string{"https_proxy": "http://old:1", "ALL_PROXY": "http://old:2", "MY_TOKEN": "abc"}
	c := &Config{Env: old}
	c.setProxy(netproxy.Settings{HTTPS: "http://new:1", HTTP: "http://new:1"}, false)
	want := map[string]string{"https_proxy": "http://new:1", "HTTP_PROXY": "http://new:1", "MY_TOKEN": "abc"}
	if !reflect.DeepEqual(c.Env, want) || old["https_proxy"] != "http://old:1" {
		t.Fatalf("env %v, previous %v", c.Env, old)
	}
	if want := []string{"ALL_PROXY", "HTTPS_PROXY", "NO_PROXY", "all_proxy", "http_proxy", "no_proxy"}; !reflect.DeepEqual(c.EnvRemoved, want) {
		t.Fatalf("removed %v", c.EnvRemoved)
	}
	c.setProxy(netproxy.Settings{}, false)
	if c.HasProxy() || !reflect.DeepEqual(c.OtherEnvNames(), []string{"MY_TOKEN"}) || len(c.EnvRemoved) != 8 {
		t.Fatalf("cleared: %v %v", c.Env, c.EnvRemoved)
	}
	c.setProxy(netproxy.Settings{HTTPS: "http://w:1"}, true)
	if c.Env["HTTPS_PROXY"] != "http://w:1" || strings.Contains(strings.ToUpper(strings.Join(c.EnvRemoved, " ")), "HTTPS_PROXY") {
		t.Fatalf("windows: %v %v", c.Env, c.EnvRemoved)
	}
}

func TestApplyProxyLeavesOtherVariablesForARestart(t *testing.T) {
	for _, n := range netproxy.Names {
		t.Setenv(n, "")
	}
	t.Setenv("HTTP_PROXY", "http://old:1")
	t.Setenv("ALL_PROXY", "http://inherited:1")
	started := &Config{Env: map[string]string{"HTTP_PROXY": "http://old:1", "OTHER": "1"}}
	saved := &Config{Env: map[string]string{"HTTPS_PROXY": "http://new:1", "OTHER": "2"}, EnvRemoved: []string{"ALL_PROXY"}}
	ApplyProxy(started, saved)
	if got := netproxy.Current(); got != (netproxy.Settings{HTTPS: "http://new:1"}) {
		t.Fatalf("%+v", got)
	}
	if !reflect.DeepEqual(started.Env, map[string]string{"HTTPS_PROXY": "http://new:1", "OTHER": "1"}) || os.Getenv("OTHER") == "2" {
		t.Fatalf("started %v", started.Env)
	}
}
