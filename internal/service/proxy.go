package service

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"os"
	"slices"
	"strings"

	"cc-remote/internal/netproxy"
)

// Revision identifies the saved settings, so that the web page does not
// overwrite what "service config" changed meanwhile (and vice versa).
func (c *Config) Revision() string {
	b, _ := json.Marshal(c)
	sum := sha256.Sum256(b)
	return hex.EncodeToString(sum[:8])
}

// HasProxy reports whether the service environment sets a proxy variable.
func (c *Config) HasProxy() bool {
	for k := range c.Env {
		if isProxyEnv(k) {
			return true
		}
	}
	return false
}

// OtherEnvNames lists the service environment without the proxy variables.
func (c *Config) OtherEnvNames() []string {
	names := []string{}
	for _, k := range sortedKeys(c.Env) {
		if !isProxyEnv(k) {
			names = append(names, k)
		}
	}
	return names
}

// SetProxy makes p the whole proxy configuration. A spelling already saved is
// kept (some tools read only the lower case); every other one is recorded as
// removed, so a value inherited from elsewhere does not win.
func (c *Config) SetProxy(p netproxy.Settings) { c.setProxy(p, foldEnvCase()) }

func (c *Config) setProxy(p netproxy.Settings, foldCase bool) {
	// Copies: the caller may still hold the previous settings.
	env := map[string]string{}
	for k, v := range c.Env {
		env[k] = v
	}
	removed := slices.Clone(c.EnvRemoved)
	for name, value := range p.Values() {
		spellings := []string{name}
		if !foldCase {
			spellings = append(spellings, strings.ToLower(name))
		}
		for k := range env {
			if strings.EqualFold(k, name) && !slices.Contains(spellings, k) {
				spellings = append(spellings, k)
			}
		}
		used := slices.DeleteFunc(slices.Clone(spellings), func(k string) bool { _, ok := env[k]; return !ok })
		if len(used) == 0 {
			used = []string{name}
		}
		for _, k := range spellings {
			delete(env, k)
			removed = withoutKey(removed, k, foldCase)
		}
		for _, k := range spellings {
			if value != "" && slices.Contains(used, k) {
				env[k] = value
			} else if value == "" || !foldCase {
				removed = append(removed, k)
			}
		}
	}
	slices.Sort(removed)
	c.Env, c.EnvRemoved = env, slices.Compact(removed)
}

// EditEnv sets and removes service variables, as "service config --env" does.
// The names are checked by the caller; they apply when the host restarts.
func (c *Config) EditEnv(set map[string]string, remove []string) {
	c.editEnv(set, remove, foldEnvCase())
}

func (c *Config) editEnv(set map[string]string, remove []string, foldCase bool) {
	env := map[string]string{}
	for k, v := range c.Env {
		env[k] = v
	}
	removed := slices.Clone(c.EnvRemoved)
	for _, k := range remove {
		if deleteEnv(env, k, foldCase) {
			removed = append(withoutKey(removed, k, foldCase), k)
		}
	}
	for _, k := range sortedKeys(set) {
		setEnv(env, k, set[k], foldCase)
		removed = withoutKey(removed, k, foldCase)
	}
	c.Env, c.EnvRemoved = env, removed
}

// ApplyProxy brings the proxy variables of this process (and of the processes
// it starts from now on) in line with the saved settings, and records them in
// started, the settings the process runs with. Other variables wait for a restart.
func ApplyProxy(started, saved *Config) {
	env := map[string]string{}
	for k, v := range started.Env {
		if isProxyEnv(k) {
			if _, ok := saved.Env[k]; !ok {
				os.Unsetenv(k)
			}
			continue
		}
		env[k] = v
	}
	for _, k := range saved.EnvRemoved {
		if isProxyEnv(k) {
			os.Unsetenv(k)
		}
	}
	for k, v := range saved.Env {
		if isProxyEnv(k) {
			os.Setenv(k, v)
			env[k] = v
		}
	}
	started.Env = env
}

// UpdateDefinition rewrites the service definition from the saved settings
// without restarting the host.
func UpdateDefinition(cfg *Config) error { return updateDefinition(cfg) }
