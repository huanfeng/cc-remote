package main

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"cc-remote/internal/i18n"
	"cc-remote/internal/netproxy"
	"cc-remote/internal/server"
	"cc-remote/internal/service"
)

func TestReloadAppliesProxyWithoutRestart(t *testing.T) {
	for _, n := range netproxy.Names {
		t.Setenv(n, "")
		t.Setenv(strings.ToLower(n), "")
	}
	dir := t.TempDir()
	ls := newListenerSet(nil, make(chan error, 1))
	l, err := listenOn("127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	addr := l.Addr().String()
	ls.add(addr, l)
	write := func(body string) {
		if err := os.WriteFile(filepath.Join(dir, "service.json"), []byte(body), 0600); err != nil {
			t.Fatal(err)
		}
	}
	started := &service.Config{Listen: []string{addr}, Claude: "claude", Env: map[string]string{}}
	write(`{"listen":["` + addr + `"],"claude":"claude","env":{"HTTPS_PROXY":"http://p:1"}}`)
	res, err := reloadSettings(dir, started, i18n.EN, ls)
	if err != nil || len(res.Restart) != 0 || netproxy.Current().HTTPS != "http://p:1" {
		t.Fatalf("%+v %v %+v", res, err, netproxy.Current())
	}
	write(`{"listen":["` + addr + `"],"claude":"claude","env":{"OTHER":"1"},"envRemoved":["HTTPS_PROXY"]}`)
	if res, err = reloadSettings(dir, started, i18n.EN, ls); err != nil || len(res.Restart) != 1 || res.Restart[0] != "env" || netproxy.Current().Active() {
		t.Fatalf("%+v %v %+v", res, err, netproxy.Current())
	}
	store := savedSettings{dataDir: dir, started: started}
	if err = store.Save(server.HostSettingsChange{Revision: "stale"}); !errors.Is(err, server.ErrHostSettingsChanged) {
		t.Fatal(err)
	}
	if v, err := store.Load(); err != nil || v.HasProxy || len(v.EnvNames) != 1 || v.Revision == "" {
		t.Fatalf("%+v %v", v, err)
	}
}

func TestHostFactsNameTheSourceInUse(t *testing.T) {
	for _, n := range []string{"CLAUDE_CONFIG_DIR", "CODEX_HOME", "CC_REMOTE_AGY"} {
		t.Setenv(n, "")
	}
	sources := func(started *service.Config) map[string]string {
		fs, o := hostFlags()
		if err := fs.Parse([]string{"--claude-config-dir", "a", "--codex-home", "b", "--agy", "c"}); err != nil {
			t.Fatal(err)
		}
		if started != nil {
			applyServiceConfig(o, started)
		}
		m := map[string]string{}
		for _, f := range hostFacts(fs, o, started, "data", "cfg", "codex", true) {
			m[f.Key] = f.Source
		}
		return m
	}
	if m := sources(nil); m["claudeConfigDir"] != "flag" || m["codexHome"] != "flag" || m["agy"] != "flag" || m["dataDir"] == "service" {
		t.Fatal(m)
	}
	// service.json replaces the first two even when empty; it has no agy setting.
	if m := sources(&service.Config{ClaudeConfigDir: "x"}); m["claudeConfigDir"] != "service" || m["codexHome"] != "default" || m["agy"] != "flag" || m["dataDir"] != "service" {
		t.Fatal(m)
	}
}

func TestSavedSettingsThatNeedARestart(t *testing.T) {
	// SaveConfig mirrors into the install root.
	root := t.TempDir()
	for _, n := range []string{"LOCALAPPDATA", "XDG_DATA_HOME", "HOME"} {
		t.Setenv(n, root)
	}
	dir := t.TempDir()
	started := &service.Config{Listen: []string{"127.0.0.1:1"}, Language: string(i18n.Current()), Env: map[string]string{"KEEP": "1", "OLD": "2"}, DataDir: dir}
	if err := service.SaveConfig(started); err != nil {
		t.Fatal(err)
	}
	store := savedSettings{dataDir: dir, started: started}
	v, err := store.Load()
	if err != nil || len(v.Restart) != 0 || !v.ProjectShell || v.Language != string(i18n.Current()) {
		t.Fatalf("%+v %v", v, err)
	}
	auto, off := "auto", false
	change := server.HostSettingsChange{Revision: v.Revision, Language: &auto, ProjectShell: &off, Env: &server.HostEnvChange{Set: map[string]string{"NEW": "fixture-value"}, Remove: []string{"OLD"}}}
	c, _ := store.load()
	// The service definition is not touched in a test: apply the change as Save does.
	applyChange(c, change)
	if err = service.SaveConfig(c); err != nil {
		t.Fatal(err)
	}
	if v, err = store.Load(); err != nil || strings.Join(v.Restart, " ") != "lang project-shell env" || v.ProjectShell || v.Language != "auto" || strings.Join(v.EnvNames, " ") != "KEEP NEW" {
		t.Fatalf("%+v %v", v, err)
	}
	if strings.Join(c.EnvRemoved, " ") != "OLD" || started.Env["OLD"] != "2" {
		t.Fatal(c.EnvRemoved, started.Env)
	}
	store.shellLocked = true
	if v, _ = store.Load(); v.ProjectShell || !v.ProjectShellLocked {
		t.Fatalf("%+v", v)
	}
}
