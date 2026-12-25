package main

import (
	"errors"
	"flag"
	"log"
	"net"
	"os"
	"os/exec"
	"strconv"

	"cc-remote/internal/i18n"
	"cc-remote/internal/listen"
	"cc-remote/internal/server"
	"cc-remote/internal/service"
)

// savedSettings reads and writes the part of service.json the web page edits.
// The server calls it with reloads locked out, so started has one user.
type savedSettings struct {
	dataDir string
	started *service.Config
	// Project terminals were turned off by the host's own flag or environment.
	shellLocked bool
	ls          *listenerSet
}

func (s savedSettings) load() (*service.Config, error) {
	c, err := service.LoadConfig(s.dataDir)
	if err == nil && c == nil {
		err = errors.New(i18n.T("service.json not found in the data directory", "数据目录中找不到 service.json"))
	}
	return c, err
}

func (s savedSettings) Load() (server.SavedHostSettings, error) {
	c, err := s.load()
	if err != nil {
		return server.SavedHostSettings{}, err
	}
	saved := server.SavedHostSettings{
		Revision: c.Revision(), HasProxy: c.HasProxy(), AllowOrigins: c.AllowOrigins, EnvNames: c.OtherEnvNames(),
		Language: c.Language, ProjectShell: !c.DisableProjectShell && !s.shellLocked, ProjectShellLocked: s.shellLocked,
		Restart: restartSettings(s.started, c, i18n.Current()),
		Listen:  listen.Split(c.Listen),
	}
	if saved.Language == "" {
		saved.Language = "auto"
	}
	return saved, nil
}

func (s savedSettings) Save(change server.HostSettingsChange) error {
	c, err := s.load()
	if err != nil {
		return err
	}
	if c.Revision() != change.Revision {
		return server.ErrHostSettingsChanged
	}
	previous := *c
	applyChange(c, change)
	if change.Listen != nil {
		// Bound before it is saved: a taken port changes nothing, neither the
		// addresses in use nor what the next start reads.
		if old := onlyPort(previous.Listen); !s.ls.usesPort(old) {
			c.PreviousPort = previous.PreviousPort // the saved port never worked
		}
		addrs, _, err := resolveListen(c)
		if err != nil {
			return &server.ListenError{Err: err}
		}
		if _, err = s.ls.apply(addrs); err != nil {
			return &server.ListenError{Err: err}
		}
	}
	if err = service.SaveConfig(c); err != nil {
		if change.Listen != nil {
			if addrs, _, e := resolveListen(&previous); e == nil {
				_, e = s.ls.apply(addrs)
				if e != nil {
					log.Printf("restore the listen addresses: %v", e)
				}
			}
		}
		return err
	}
	if change.Listen != nil {
		warnExposure(s.ls.bound())
	}
	// The host reads service.json when it starts, so a stale definition only matters to its first moments.
	if err = service.UpdateDefinition(c); err != nil {
		log.Printf("update the service definition: %v", err)
	}
	if change.Proxy != nil {
		service.ApplyProxy(s.started, c)
	}
	return nil
}

func applyChange(c *service.Config, change server.HostSettingsChange) {
	if change.Proxy != nil {
		c.SetProxy(*change.Proxy)
	}
	if change.AllowOrigins != nil {
		c.AllowOrigins = nil
		if len(*change.AllowOrigins) > 0 {
			c.AllowOrigins = *change.AllowOrigins
		}
	}
	if change.Language != nil {
		c.Language = *change.Language
		if c.Language == "auto" {
			c.Language = ""
		}
	}
	if change.ProjectShell != nil {
		c.DisableProjectShell = !*change.ProjectShell
	}
	if change.Listen != nil {
		if old := onlyPort(c.Listen); old != 0 && old != onlyPort(*change.Listen) {
			c.PreviousPort = old
		}
		c.Listen = *change.Listen
		// The page asked for confirmation of a wildcard; narrowing withdraws it.
		c.AllowInsecureRemote = len(listen.Insecure(c.Listen)) > 0
	}
	if change.Env != nil {
		c.EditEnv(change.Env.Set, change.Env.Remove)
	}
}

// onlyPort is the port all the specs share, 0 when they differ.
func onlyPort(specs []string) int {
	port := ""
	for _, spec := range listen.Split(specs) {
		_, p, err := net.SplitHostPort(spec)
		if err != nil || port != "" && p != port {
			return 0
		}
		port = p
	}
	n, _ := strconv.Atoi(port)
	return n
}

// hostFacts describes how the host was started, for display only.
func hostFacts(fs *flag.FlagSet, o *hostOptions, started *service.Config, dataDir, configDir, codexHome string, projectShell bool) []server.HostFact {
	visited := map[string]bool{}
	fs.Visit(func(f *flag.Flag) { visited[f.Name] = true })
	managed := started != nil
	if managed { // service.json replaces these even when it leaves them empty
		for _, name := range []string{"claude-config-dir", "codex-home", "allow-insecure-remote"} {
			delete(visited, name)
		}
	}
	source := func(flagName, env string, saved bool) string {
		switch {
		case saved:
			return "service"
		case visited[flagName]:
			return "flag"
		case env != "" && os.Getenv(env) != "":
			return "environment"
		}
		return "default"
	}
	c := started
	if c == nil {
		c = &service.Config{}
	}
	program := func(v string) string {
		if p, err := exec.LookPath(v); err == nil {
			return p
		}
		return v
	}
	facts := []server.HostFact{
		{Key: "dataDir", Value: dataDir, Source: source("data-dir", "CC_REMOTE_DATA_DIR", managed)},
		{Key: "claude", Value: program(*o.claudeBin), Source: source("claude", "", c.Claude != "")},
		{Key: "claudeConfigDir", Value: configDir, Source: source("claude-config-dir", "CLAUDE_CONFIG_DIR", c.ClaudeConfigDir != "")},
		{Key: "codex", Value: program(*o.codexBin), Source: source("codex", "CC_REMOTE_CODEX", c.Codex != "")},
		{Key: "codexHome", Value: codexHome, Source: source("codex-home", "CODEX_HOME", c.CodexHome != "")},
		{Key: "agy", Value: program(*o.agyBin), Source: source("agy", "CC_REMOTE_AGY", false)},
		{Key: "ccSwitchDb", Value: *o.ccSwitchDB, Source: source("cc-switch-db", "CC_REMOTE_CC_SWITCH_DB", false)},
		{Key: "language", Value: string(i18n.Current()), Source: source("lang", "CC_REMOTE_LANG", c.Language != "")},
		{Key: "projectShell", Value: map[bool]string{true: "on", false: "off"}[projectShell], Source: source("project-shell", "CC_REMOTE_PROJECT_SHELL", c.DisableProjectShell)},
		{Key: "allowInsecureRemote", Value: map[bool]string{true: "on", false: "off"}[*o.allowInsecureRemote], Source: source("allow-insecure-remote", "", c.AllowInsecureRemote)},
	}
	if *o.logFile != "" {
		facts = append(facts, server.HostFact{Key: "logFile", Value: *o.logFile, Source: source("log-file", "", managed)})
	}
	return facts
}
