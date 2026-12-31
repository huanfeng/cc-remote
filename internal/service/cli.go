// Package service installs the host as a per-user background service
// (Task Scheduler on Windows, systemd --user on Linux, launchd on macOS).
package service

import (
	"bufio"
	"bytes"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"maps"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"sort"
	"strings"
	"time"

	"cc-remote/internal/config"
	"cc-remote/internal/i18n"
	"cc-remote/internal/identity"
	"cc-remote/internal/listen"
)

// ExitError carries a process exit code without an error message.
type ExitError struct{ Code int }

func (e ExitError) Error() string { return fmt.Sprintf("exit status %d", e.Code) }

// ExitConflict is the host's exit code when its data directory lock or a
// listen port is held by another process (EX_TEMPFAIL). The Windows
// supervisor stops restarting after a few such exits.
const ExitConflict = 75

// ExitRestart is the host's exit code when it stops so that the service
// manager starts it again, e.g. to run an update installed with --when-idle.
const ExitRestart = 76

type schedState struct {
	Installed, Enabled bool
	Detail             string
}

type multiFlag []string

func (m *multiFlag) String() string     { return strings.Join(*m, ",") }
func (m *multiFlag) Set(v string) error { *m = append(*m, v); return nil }

const serviceUsageZH = `用法：ccr service <命令> [参数]

命令：
  install    复制可执行文件，注册并启动后台服务
  config     查看或修改 listen/claude/env 等设置，并应用到运行中的宿主
  uninstall  停止并注销服务（--purge-binary 同时删除复制的可执行文件）
  start      启动服务并等待它响应
  stop       正常停止服务（失败时交给服务管理器）
  restart    先停止，再启动
  status     显示服务和宿主状态（--json；未运行时退出码为 3）
  logs       打印 host.log（-n 行数，-f 持续跟随）

运行 "ccr service <命令> -h" 查看参数。
`

func serviceUsage() string { return i18n.T(serviceUsageEN, serviceUsageZH) }

const serviceUsageEN = `usage: ccr service <command> [flags]

commands:
  install    copy the executable, register and start the background service
  config     show or change listen/claude/env settings and apply them to the running host
  uninstall  stop and unregister the service (--purge-binary removes the copy)
  start      start the service and wait until it answers
  stop       stop the service gracefully (falls back to the service manager)
  restart    stop, then start
  status     show service and host state (--json; exit 3 when not running)
  logs       print host.log (-n lines, -f follow)

Run "ccr service <command> -h" for flags.
`

// Main runs "ccr service ...".
func Main(args []string, version string) error {
	if len(args) == 0 || args[0] == "-h" || args[0] == "--help" || args[0] == "help" {
		fmt.Print(serviceUsage())
		return nil
	}
	cmd, rest := args[0], args[1:]
	switch cmd {
	case "install":
		return installCmd(rest, version)
	case "config":
		return configCmd(rest)
	case "uninstall":
		return uninstallCmd(rest)
	case "start", "stop", "restart":
		fs := flag.NewFlagSet("service "+cmd, flag.ContinueOnError)
		dataDir := fs.String("data-dir", "", dataDirHelp())
		if err := fs.Parse(rest); err != nil {
			return err
		}
		cfg, err := mustConfig(*dataDir)
		if err != nil {
			return err
		}
		switch cmd {
		case "start":
			return start(cfg, os.Stdout)
		case "stop":
			return stop(cfg, os.Stdout)
		}
		if err = stop(cfg, os.Stdout); err != nil {
			return err
		}
		return start(cfg, os.Stdout)
	case "status":
		return statusCmd(rest)
	case "logs":
		return logsCmd(rest)
	case "supervise":
		return Supervise(rest)
	}
	return i18n.Errorf("unknown service command %q\n\n%s", "未知的 service 命令 %q\n\n%s", cmd, serviceUsage())
}

// dataDirHelp is the --data-dir help of commands acting on an installation.
func dataDirHelp() string {
	return i18n.T("data directory of the installed service", "已安装服务的数据目录")
}

// dryRunHelp is the --dry-run help.
func dryRunHelp() string {
	return i18n.T("print what would be done without changing anything", "只打印将要执行的操作，不做任何改动")
}

func dryRunNoChanges() string {
	return i18n.T("[dry-run] no changes will be made", "[dry-run] 不会做任何改动")
}

// dryRunRemove, wrote and removed are the lines of a file written or removed.
func dryRunRemove(path string) string {
	return i18n.F("[dry-run] remove %s\n", "[dry-run] 删除 %s\n", path)
}

func wrote(path string) string { return i18n.F("Wrote %s\n", "已写入 %s\n", path) }

func removed(path string) string { return i18n.F("Removed %s\n", "已删除 %s\n", path) }

func mustConfig(dataDir string) (*Config, error) {
	cfg, err := LoadConfig(dataDir)
	if err != nil {
		return nil, err
	}
	if cfg == nil {
		return nil, errors.New(i18n.T("service is not installed (no service.json); run: ccr service install", "服务未安装（没有 service.json）；请运行：ccr service install"))
	}
	return cfg, nil
}

func validateListen(specs []string) error {
	if len(specs) == 0 {
		return errors.New(i18n.T("at least one --listen address is required", "至少需要一个 --listen 地址"))
	}
	for _, s := range specs {
		if _, port, err := net.SplitHostPort(s); err != nil || port == "" {
			return i18n.Errorf("invalid --listen %q: expected host:port, lan:PORT, all:PORT or localhost:PORT", "无效的 --listen %q：应为 host:port、lan:PORT、all:PORT 或 localhost:PORT", s)
		}
	}
	return nil
}

func resolveClaude(bin string, out io.Writer) string {
	if filepath.IsAbs(bin) {
		return bin
	}
	path, err := exec.LookPath(bin)
	if err != nil {
		fmt.Fprint(out, i18n.F("warning: %q not found on PATH; the service will try it as is\n", "警告：PATH 中找不到 %q；服务将按原样尝试运行它\n", bin))
		return bin
	}
	if abs, e := filepath.Abs(path); e == nil {
		return abs
	}
	return path
}

// identityFlags are --name, --color and --icon: how the browser tells this host apart.
type identityFlags struct{ name, color, icon *string }

func addIdentityFlags(fs *flag.FlagSet) identityFlags {
	return identityFlags{
		name:  fs.String("name", "", i18n.T("host name shown in the browser tab, sidebar and login page (empty: the machine name)", "显示在浏览器标签页、侧栏和登录页的主机名称（留空：机器名）")),
		color: fs.String("color", "", i18n.F("host color of the tab icon and logo: %s, #rrggbb, or auto", "标签页图标和标志的主机颜色：%s、#rrggbb 或 auto", identity.Keys())),
		icon:  fs.String("icon", "", i18n.T("glyph of the tab icon and logo: a preset (server, laptop, desktop, home, cloud, terminal, database, flask, globe, package, shield, bolt, star, rocket, game), a few characters or an emoji, or auto (the logo)", "标签页图标和标志上的图案：预设（server、laptop、desktop、home、cloud、terminal、database、flask、globe、package、shield、bolt、star、rocket、game）、几个字符或一个 emoji，或 auto（默认标志）")),
	}
}

// apply saves --name, --color and --icon in the data directory; it reports whether any was given.
func (f identityFlags) apply(dataDir string, set map[string]bool, dryRun bool, out io.Writer) (bool, error) {
	if !set["name"] && !set["color"] && !set["icon"] {
		return false, nil
	}
	id, err := identity.Load(dataDir)
	if err != nil {
		return true, err
	}
	if set["name"] {
		id.Name = *f.name
	}
	if set["color"] {
		id.Color = *f.color
		if strings.EqualFold(strings.TrimSpace(id.Color), "auto") {
			id.Color = ""
		}
	}
	if set["icon"] {
		id.Icon = strings.TrimSpace(*f.icon)
		if strings.EqualFold(id.Icon, "auto") {
			id.Icon = ""
		}
	}
	if err = id.Validate(); err != nil {
		return true, err
	}
	if dryRun {
		fmt.Fprint(out, i18n.F("[dry-run] write identity.json: name %q, color %q, icon %q\n", "[dry-run] 写入 identity.json：名称 %q，颜色 %q，图标 %q\n", id.Name, id.Color, id.Icon))
		return true, nil
	}
	if err = identity.Save(dataDir, id); err != nil {
		return true, err
	}
	name, hex := id.Resolved()
	fmt.Fprint(out, i18n.F("Host name %s, color %s, icon %s; open pages pick it up when reloaded (no restart needed).\n", "主机名称 %s，颜色 %s，图标 %s；已打开的页面刷新后生效（无需重启）。\n", name, hex, identityValue(id.Icon, "logo")))
	return true, nil
}

// identityValue shows a setting, or its default marked as automatic.
func identityValue(setting, shown string) string {
	if setting != "" {
		return shown
	}
	return shown + i18n.T(" (auto)", "（自动）")
}

// applyLanguage stores --lang: zh or en, or empty for auto (the system language).
func applyLanguage(cfg *Config, set map[string]bool, value string) error {
	if !set["lang"] {
		return nil
	}
	l, ok := i18n.Parse(value)
	if !ok {
		return i18n.Errorf("--lang must be auto, zh or en (got %q)", "--lang 只能是 auto、zh 或 en（收到 %q）", value)
	}
	cfg.Language = ""
	if l != i18n.Auto {
		cfg.Language = string(l)
	}
	i18n.Set(l)
	return nil
}

// noteAutoLanguage records what "auto" stands for (see Config.AutoLanguage):
// the current language when first saved or when --lang is given, so a
// one-off CC_REMOTE_LANG on another change does not switch the service.
func noteAutoLanguage(cfg *Config, explicit bool) {
	if cfg.Language != "" {
		cfg.AutoLanguage = ""
	} else if explicit || cfg.AutoLanguage == "" {
		cfg.AutoLanguage = string(i18n.Current())
	}
}

// applySettings updates cfg from explicitly set flags and fills missing defaults.
func applySettings(cfg *Config, set map[string]bool, listenVals []string, claudeBin, configDir string, allowInsecure bool, out io.Writer) error {
	if set["allow-insecure-remote"] {
		cfg.AllowInsecureRemote = allowInsecure
	}
	if set["listen"] || len(cfg.Listen) == 0 {
		vals := listen.Split(listenVals)
		if len(vals) == 0 {
			vals = []string{"127.0.0.1:8787"}
		}
		if err := validateListen(vals); err != nil {
			return err
		}
		cfg.Listen, cfg.PreviousPort = vals, 0
	}
	if bad := listen.Insecure(cfg.Listen); len(bad) > 0 && !cfg.AllowInsecureRemote {
		return i18n.Errorf("%s binds every interface (plain HTTP, reachable beyond the LAN); use lan:PORT or a specific address, or pass --allow-insecure-remote if you really mean it", "%s 会监听所有网卡（明文 HTTP，局域网之外也可能访问到）；请改用 lan:PORT 或具体地址，确有需要时加 --allow-insecure-remote", strings.Join(bad, ", "))
	}
	if set["claude"] || cfg.Claude == "" {
		cfg.Claude = resolveClaude(claudeBin, out)
	}
	if set["claude-config-dir"] {
		cfg.ClaudeConfigDir = ""
		if configDir != "" {
			abs, err := filepath.Abs(configDir)
			if err != nil {
				return err
			}
			cfg.ClaudeConfigDir = abs
		}
	}
	return nil
}

// codexFlags mirror the Claude settings while leaving old service configs
// free to inherit CODEX_HOME from the host environment.
type codexFlags struct{ executable, home *string }

func addCodexFlags(fs *flag.FlagSet) codexFlags {
	bin := os.Getenv("CC_REMOTE_CODEX")
	if bin == "" {
		bin = "codex"
	}
	return codexFlags{
		executable: fs.String("codex", bin, i18n.T("Codex executable (resolved to an absolute path; or CC_REMOTE_CODEX)", "Codex 可执行文件（解析为绝对路径；或 CC_REMOTE_CODEX）")),
		home:       fs.String("codex-home", "", i18n.T("Codex home directory (defaults to CODEX_HOME or ~/.codex; empty to clear)", "Codex 主目录（默认取 CODEX_HOME 或 ~/.codex；留空表示清除）")),
	}
}

func (f codexFlags) apply(cfg *Config, set map[string]bool, out io.Writer) error {
	if set["codex"] || cfg.Codex == "" {
		cfg.Codex = resolveClaude(*f.executable, out)
	}
	if set["codex-home"] {
		cfg.CodexHome = ""
		if *f.home != "" {
			abs, err := filepath.Abs(*f.home)
			if err != nil {
				return err
			}
			cfg.CodexHome = abs
		}
	}
	return nil
}

type envFlags struct {
	vals               multiFlag
	capture, noCapture *bool
}

func addEnvFlags(fs *flag.FlagSet, captureHelp string) *envFlags {
	e := &envFlags{}
	fs.Var(&e.vals, "env", i18n.T("service environment KEY=VALUE, repeatable; KEY= removes KEY (values are stored in service.json)", "服务环境变量 KEY=VALUE，可重复；KEY= 表示删除 KEY（值保存在 service.json 中）"))
	e.capture = fs.Bool("capture-env", false, captureHelp)
	e.noCapture = fs.Bool("no-capture-env", false, i18n.T("do not capture proxy variables from the current environment", "不从当前环境捕获代理变量"))
	return e
}

// shouldCapture resolves --capture-env/--no-capture-env against a default.
func (e *envFlags) shouldCapture(set map[string]bool, def bool) (bool, error) {
	if set["capture-env"] && set["no-capture-env"] && *e.capture && *e.noCapture {
		return false, errors.New(i18n.T("--capture-env and --no-capture-env are mutually exclusive", "--capture-env 与 --no-capture-env 不能同时使用"))
	}
	if set["no-capture-env"] && *e.noCapture {
		return false, nil
	}
	if set["capture-env"] {
		return *e.capture, nil
	}
	return def, nil
}

// redacted returns a copy of cfg for printing, with non-proxy environment
// values masked.
func redacted(cfg *Config) *Config {
	if cfg == nil || cfg.Env == nil {
		return cfg
	}
	c := *cfg
	c.Env = make(map[string]string, len(cfg.Env))
	for k, v := range cfg.Env {
		_, c.Env[k], _ = strings.Cut(envDisplay(k, v), "=")
	}
	return &c
}

func redactedJSON(cfg *Config) []byte {
	b, _ := json.MarshalIndent(redacted(cfg), "", "  ")
	return b
}

func installCmd(args []string, version string) error {
	fs := flag.NewFlagSet("service install", flag.ContinueOnError)
	codexF := addCodexFlags(fs)
	var listenVals multiFlag
	fs.Var(&listenVals, "listen", i18n.T("listen address, repeatable or comma separated (default 127.0.0.1:8787; also lan:PORT, all:PORT, localhost:PORT)", "监听地址，可重复或用逗号分隔（默认 127.0.0.1:8787；也可用 lan:PORT、all:PORT、localhost:PORT）"))
	dataDir := fs.String("data-dir", "", i18n.F("host data directory (default: the existing installation's, else %s)", "宿主数据目录（默认沿用现有安装的，否则为 %s）", config.DefaultDataDir()))
	claudeBin := fs.String("claude", "claude", i18n.T("Claude Code executable (resolved to an absolute path)", "Claude Code 可执行文件（解析为绝对路径）"))
	configDir := fs.String("claude-config-dir", "", i18n.T("Claude config directory", "Claude 配置目录"))
	allowInsecure := fs.Bool("allow-insecure-remote", false, i18n.T("allow all:/0.0.0.0/:: listen addresses (plain HTTP on every interface)", "允许 all:/0.0.0.0/:: 监听地址（在所有网卡上提供明文 HTTP）"))
	lang := fs.String("lang", "", i18n.T("language of messages and the web UI: auto (system language, default), zh or en", "提示信息和 Web 界面的语言：auto（跟随系统，默认）、zh 或 en"))
	idF := addIdentityFlags(fs)
	noStart := fs.Bool("no-start", false, i18n.T("register without starting", "只注册，不启动"))
	force := fs.Bool("force", false, i18n.T("stop a running host right away, even with busy sessions (default: it keeps running and restarts itself once no session is busy)", "立即停止运行中的宿主，即使有忙碌的会话（默认：宿主继续运行，等没有忙碌的会话时自行重启）"))
	_ = fs.Bool("when-idle", false, i18n.T("the default now; accepted for older scripts", "现已是默认行为；为兼容旧脚本保留"))
	withAlias := fs.Bool("alias", false, i18n.T("also install the ccr alias", "同时安装 ccr 别名"))
	dryRun := fs.Bool("dry-run", false, dryRunHelp())
	envF := addEnvFlags(fs, i18n.T("capture HTTP_PROXY/HTTPS_PROXY/ALL_PROXY/NO_PROXY from the current environment (default when the installation has no environment configured yet)", "从当前环境捕获 HTTP_PROXY/HTTPS_PROXY/ALL_PROXY/NO_PROXY（安装尚未配置环境变量时默认捕获）"))
	if err := fs.Parse(args); err != nil {
		return err
	}
	set := map[string]bool{}
	fs.Visit(func(f *flag.Flag) { set[f.Name] = true })
	out := os.Stdout
	existing, absData, err := existingInstall(*dataDir)
	if err != nil {
		return err
	}
	cfg := &Config{DataDir: absData}
	if existing != nil {
		*cfg = *existing
		cfg.DataDir = absData
		fmt.Fprint(out, i18n.F("Existing installation found (data dir %s); updating it.\n", "发现已有安装（数据目录 %s），将更新它。\n", absData))
		// Installs from before --allow-insecure-remote existed may already
		// bind every interface; keep them working through "ccr update"
		// (the old binary cannot set the flag) but record the opt-in.
		if bad := listen.Insecure(cfg.Listen); len(bad) > 0 && !cfg.AllowInsecureRemote && !set["listen"] && !set["allow-insecure-remote"] {
			cfg.AllowInsecureRemote = true
			fmt.Fprint(out, i18n.F("warning: the existing installation listens on %s (every interface); keeping it and recording --allow-insecure-remote. Prefer: ccr service config --listen lan:PORT --allow-insecure-remote=false\n", "警告：现有安装监听 %s（所有网卡）；保持不变并记录 --allow-insecure-remote。建议改为：ccr service config --listen lan:PORT --allow-insecure-remote=false\n", strings.Join(bad, ", ")))
		}
	}
	if err = applySettings(cfg, set, listenVals, *claudeBin, *configDir, *allowInsecure, out); err != nil {
		return err
	}
	// Before anything is written or stopped: a taken port may be another user's.
	if err = claimPorts(cfg, existing, len(listen.Split(listenVals)) > 0, out); err != nil {
		return err
	}
	if err = codexF.apply(cfg, set, out); err != nil {
		return err
	}
	if err = applyLanguage(cfg, set, *lang); err != nil {
		return err
	}
	if _, err = idF.apply(absData, set, *dryRun, out); err != nil {
		return err
	}
	capture, err := envF.shouldCapture(set, cfg.Env == nil)
	if err != nil {
		return err
	}
	if err = applyEnv(cfg, capture, os.Environ(), envF.vals, foldEnvCase(), out); err != nil {
		return err
	}
	noteAutoLanguage(cfg, set["lang"])
	if cfg.Exe, err = InstalledExe(); err != nil {
		return err
	}
	cfg.LogFile = filepath.Join(absData, "host.log")
	cfg.InstalledAt = time.Now().UTC().Truncate(time.Second)
	cfg.Version = version
	self, err := os.Executable()
	if err != nil {
		return err
	}
	// A running service is left alone unless --force: the executable is
	// swapped (a running one is moved aside) and the host restarts itself
	// when idle. The running host listens where the old settings say.
	prev := cfg
	if existing != nil {
		c := *existing
		c.DataDir = absData
		prev = &c
	}
	hostURL, _ := findHost(prev)
	deferred := !*force && existing != nil && hostURL != "" && !*dryRun
	if *dryRun {
		fmt.Fprintln(out, dryRunNoChanges())
		if !*force && existing != nil && hostURL != "" {
			fmt.Fprint(out, i18n.F("[dry-run] leave the host at %s running and ask it to restart once idle\n", "[dry-run] 不停止 %s 上的宿主，请求它空闲后重启\n", hostURL))
		} else {
			fmt.Fprint(out, i18n.F("[dry-run] stop any host answering at %s\n", "[dry-run] 停止在 %s 响应的宿主\n", strings.Join(prev.ProbeURLs(), ", ")))
		}
	} else if deferred {
		fmt.Fprint(out, i18n.F("Host running at %s; installing without stopping it (to restart now: --force)\n", "宿主正在 %s 运行；安装时不停止它（立即重启：--force）\n", hostURL))
	} else if existing != nil || hostAnswering(cfg) {
		if err = stop(prev, out); err != nil {
			return err
		}
	}
	if err = installBinaries(self, *dryRun, out); err != nil {
		return i18n.Errorf("install executable: %w", "安装可执行文件失败：%w", err)
	}
	if *dryRun {
		fmt.Fprint(out, i18n.F("[dry-run] write %s and %s:\n%s\n", "[dry-run] 写入 %s 和 %s：\n%s\n", filepath.Join(absData, configName), filepath.Join(filepath.Dir(filepath.Dir(cfg.Exe)), configName), redactedJSON(cfg)))
	} else {
		if err = SaveConfig(cfg); err != nil {
			return err
		}
		fmt.Fprint(out, wrote(filepath.Join(absData, configName)))
		pathHint(cfg, out)
	}
	if deferred {
		// Re-registering could restart the service; the host reads its
		// settings from service.json, written above, when it starts again.
		if err = updateDefinition(cfg); err != nil {
			fmt.Fprint(out, warning(err))
		}
		if *withAlias || aliasInstalled() {
			if err = installAlias(aliasOptions{}, out); err != nil {
				return err
			}
		}
		busy, supported, err := requestRestart(hostURL, readToken(cfg.DataDir))
		if err == nil && !supported {
			err = errNoSelfRestart
		}
		switch {
		case errors.Is(err, errNotService), errors.Is(err, errNoSelfRestart):
			// A host started by hand, or one too old to restart itself,
			// holds the address: replace it as before.
			fmt.Fprintln(out, replacingHost(err))
			if err = stop(prev, out); err != nil {
				return err
			}
		case err != nil:
			return i18n.Errorf("new version installed, but asking the host to restart failed: %w (run: ccr service restart)", "新版本已安装，但请求宿主重启失败：%w（请运行：ccr service restart）", err)
		default:
			printRestart(out, busy, i18n.T("New version installed", "新版本已安装"))
			return nil
		}
	}
	if err = register(cfg, *dryRun, out); err != nil {
		return err
	}
	printExposure(cfg, out)
	// Reinstalls (and "ccr update") refresh an existing ccr alias too, so
	// its target and the Unix cc-remote link follow the new installation.
	if *withAlias || aliasInstalled() {
		if err = installAlias(aliasOptions{dryRun: *dryRun}, out); err != nil {
			return err
		}
	}
	if *noStart {
		fmt.Fprintln(out, i18n.T("Service registered; start it with: ccr service start", "服务已注册；用此命令启动：ccr service start"))
		return nil
	}
	if *dryRun {
		fmt.Fprintln(out, i18n.T("[dry-run] start the service and wait for /api/info", "[dry-run] 启动服务并等待 /api/info 响应"))
		return nil
	}
	return start(cfg, out)
}

// existingInstall locates the installation to update. An explicit --data-dir
// wins; otherwise the mirrored service.json in InstallRoot (then the default
// data dir) names the data dir, so "ccr update" and the install scripts
// keep a non-default data dir, listen addresses and Claude settings.
func existingInstall(dataDir string) (*Config, string, error) {
	if dataDir != "" {
		abs, err := filepath.Abs(dataDir)
		if err != nil {
			return nil, "", err
		}
		cfg, err := LoadConfig(abs)
		if err != nil {
			return nil, "", i18n.Errorf("read existing service.json: %w", "读取现有 service.json 失败：%w", err)
		}
		return cfg, abs, nil
	}
	cfg, err := LoadConfig("")
	if err != nil {
		return nil, "", i18n.Errorf("read existing service.json: %w", "读取现有 service.json 失败：%w", err)
	}
	dir := config.DefaultDataDir()
	if cfg != nil && cfg.DataDir != "" {
		dir = cfg.DataDir
	}
	abs, err := filepath.Abs(dir)
	if err != nil {
		return nil, "", err
	}
	return cfg, abs, nil
}

func hostAnswering(cfg *Config) bool {
	_, answering := findHost(cfg)
	return answering
}

func configCmd(args []string) error {
	fs := flag.NewFlagSet("service config", flag.ContinueOnError)
	codexF := addCodexFlags(fs)
	var listenVals multiFlag
	fs.Var(&listenVals, "listen", i18n.T("listen address, repeatable or comma separated", "监听地址，可重复或用逗号分隔"))
	var originVals multiFlag
	fs.Var(&originVals, "allow-origin", i18n.T("standalone web frontend allowed to use the host, such as https://huanfeng.github.io; repeatable or comma separated, replaces the list (empty to clear); applies without a restart", "允许使用此宿主的独立网页前端，例如 https://huanfeng.github.io；可重复或用逗号分隔，整体替换（留空表示清除）；无需重启即生效"))
	dataDir := fs.String("data-dir", "", dataDirHelp())
	claudeBin := fs.String("claude", "claude", i18n.T("Claude Code executable", "Claude Code 可执行文件"))
	configDir := fs.String("claude-config-dir", "", i18n.T("Claude config directory (empty to clear)", "Claude 配置目录（留空表示清除）"))
	allowInsecure := fs.Bool("allow-insecure-remote", false, i18n.T("allow all:/0.0.0.0/:: listen addresses (=false to revoke)", "允许 all:/0.0.0.0/:: 监听地址（=false 撤销）"))
	lang := fs.String("lang", "", i18n.T("language of messages and the web UI: auto (system language), zh or en", "提示信息和 Web 界面的语言：auto（跟随系统）、zh 或 en"))
	projectShell := fs.Bool("project-shell", true, i18n.T("enable project terminals and ccr run (=false to disable)", "启用项目终端和 ccr run（=false 关闭）"))
	idF := addIdentityFlags(fs)
	noRestart := fs.Bool("no-restart", false, i18n.T("save only; a running host applies the settings when it next restarts", "只保存；运行中的宿主下次重启时生效"))
	force := fs.Bool("force", false, i18n.T("restart the host right away, even with busy sessions (default: listen addresses apply without a restart, other settings once no session is busy)", "立即重启宿主，即使有忙碌的会话（默认：监听地址无需重启即生效，其它设置等没有忙碌的会话时重启生效）"))
	dryRun := fs.Bool("dry-run", false, dryRunHelp())
	envF := addEnvFlags(fs, i18n.T("capture HTTP_PROXY/HTTPS_PROXY/ALL_PROXY/NO_PROXY from the current environment", "从当前环境捕获 HTTP_PROXY/HTTPS_PROXY/ALL_PROXY/NO_PROXY"))
	if err := fs.Parse(args); err != nil {
		return err
	}
	set := map[string]bool{}
	fs.Visit(func(f *flag.Flag) { set[f.Name] = true })
	cfg, err := mustConfig(*dataDir)
	if err != nil {
		return err
	}
	// The running host listens where the old settings say; they are saved
	// again if it cannot apply the new ones.
	prev := *cfg
	prev.Listen = slices.Clone(cfg.Listen)
	prev.Env = maps.Clone(cfg.Env)
	prev.EnvRemoved = slices.Clone(cfg.EnvRemoved)
	out := os.Stdout
	envChange := set["env"] || set["capture-env"] || set["no-capture-env"]
	// The host reads its name and colour on every page load: no restart.
	changed, err := idF.apply(cfg.DataDir, set, *dryRun, out)
	if err != nil {
		return err
	}
	if !set["listen"] && !set["allow-origin"] && !set["claude"] && !set["claude-config-dir"] && !set["codex"] && !set["codex-home"] && !set["allow-insecure-remote"] && !set["lang"] && !set["project-shell"] && !envChange {
		if !changed {
			printConfig(cfg, out)
		}
		return nil
	}
	if err = applySettings(cfg, set, listenVals, *claudeBin, *configDir, *allowInsecure, out); err != nil {
		return err
	}
	if err = codexF.apply(cfg, set, out); err != nil {
		return err
	}
	if set["allow-origin"] {
		origins, err := listen.Origins(originVals)
		if err != nil {
			return err
		}
		cfg.AllowOrigins = nil
		if len(origins) > 0 {
			cfg.AllowOrigins = origins
		}
	}
	if err = applyLanguage(cfg, set, *lang); err != nil {
		return err
	}
	if set["project-shell"] {
		cfg.DisableProjectShell = !*projectShell
	}
	if envChange {
		capture, err := envF.shouldCapture(set, false)
		if err != nil {
			return err
		}
		if err = applyEnv(cfg, capture, os.Environ(), envF.vals, foldEnvCase(), out); err != nil {
			return err
		}
	}
	noteAutoLanguage(cfg, set["lang"])
	if *dryRun {
		fmt.Fprintln(out, dryRunNoChanges())
		fmt.Fprint(out, i18n.F("[dry-run] write service.json:\n%s\n", "[dry-run] 写入 service.json：\n%s\n", redactedJSON(cfg)))
		printExposure(cfg, out)
		switch {
		case *noRestart:
		case *force:
			if err = register(cfg, true, out); err != nil {
				return err
			}
			fmt.Fprintln(out, i18n.T("[dry-run] restart the service", "[dry-run] 重启服务"))
		default:
			fmt.Fprintln(out, i18n.T("[dry-run] apply the settings to the running host; restart it once idle if needed", "[dry-run] 把设置应用到运行中的宿主；需要时等空闲后重启"))
		}
		return nil
	}
	if err = SaveConfig(cfg); err != nil {
		return err
	}
	hostURL, _ := findHost(&prev)
	restartNow := func() error {
		if err := register(cfg, false, out); err != nil {
			return err
		}
		printExposure(cfg, out)
		if *noRestart {
			fmt.Fprintln(out, i18n.T("Saved; restart with: ccr service restart", "已保存；用此命令重启生效：ccr service restart"))
			return nil
		}
		if hostURL != "" {
			if err := stop(&prev, out); err != nil {
				return err
			}
		}
		return start(cfg, out)
	}
	if *force || hostURL == "" {
		return restartNow()
	}
	// Re-registering could stop the running host; it reads service.json
	// when it starts again.
	if err = updateDefinition(cfg); err != nil {
		fmt.Fprint(out, warning(err))
	}
	printExposure(cfg, out)
	if *noRestart {
		fmt.Fprintln(out, i18n.T("Saved; the running host applies it when it next restarts (now: ccr service config --force).", "已保存；运行中的宿主下次重启时生效（立即生效：ccr service config --force）。"))
		return nil
	}
	err = applyToHost(hostURL, cfg, out)
	var failed reloadFailed
	switch {
	case errors.Is(err, errNotService), errors.Is(err, errNoSelfRestart):
		// A host started by hand, or one too old to restart itself, holds
		// the address: replace it as before.
		fmt.Fprintln(out, replacingHost(err))
		return restartNow()
	case errors.As(err, &failed):
		// Kept, the new settings would fail on the next start instead.
		if serr := SaveConfig(&prev); serr != nil {
			return i18n.Errorf("the running host could not apply the settings: %w; restoring the previous ones failed too: %v", "运行中的宿主无法应用新设置：%w；恢复原来的设置也失败了：%v", failed.error, serr)
		}
		if derr := updateDefinition(&prev); derr != nil {
			fmt.Fprint(out, warning(derr))
		}
		return i18n.Errorf("the running host could not apply the settings: %w; the previous settings are kept", "运行中的宿主无法应用新设置：%w；已恢复原来的设置", failed.error)
	}
	return err
}

// errNoSelfRestart is a running host too old to restart itself (before v0.5).
var errNoSelfRestart = errors.New("the running host cannot restart itself")

// reloadFailed is a host that could not apply saved settings (a new listen
// address is in use, say); nothing changed on it.
type reloadFailed struct{ error }

// replacingHost explains why a running host is stopped after all.
func replacingHost(err error) string {
	if errors.Is(err, errNoSelfRestart) {
		return i18n.T("The running host is too old to restart itself; stopping it and starting the service.", "运行中的宿主版本较旧，不能自动重启；停止它并启动服务。")
	}
	return i18n.T("The host answering here was not started by the service; stopping it and starting the service.", "此地址上运行的宿主不是由服务启动的；停止它并启动服务。")
}

// applyToHost has the running host take the saved settings: what it can
// right away, the rest by restarting itself once no session is busy.
func applyToHost(hostURL string, cfg *Config, out io.Writer) error {
	token := readToken(cfg.DataDir)
	bound, restart, supported, err := requestReload(hostURL, token)
	if errors.Is(err, errNotService) {
		return err
	}
	if err != nil {
		return reloadFailed{err}
	}
	if supported && len(restart) == 0 {
		fmt.Fprint(out, i18n.F("Applied without a restart; listening at %s\n", "已生效，无需重启；正在监听 %s\n", strings.Join(bound, ", ")))
		return nil
	}
	if supported {
		names := make([]string, len(restart))
		for i, name := range restart {
			names[i] = name
			if name != "service.json" {
				names[i] = "--" + name
			}
		}
		fmt.Fprint(out, i18n.F("Listening at %s; %s take effect after a restart.\n", "正在监听 %s；%s 需要重启后生效。\n", strings.Join(bound, ", "), strings.Join(names, i18n.T(", ", "、"))))
		// The address found before may have been dropped by the reload.
		if u, _ := findHost(cfg); u != "" {
			hostURL = u
		}
	}
	busy, supported, err := requestRestart(hostURL, token)
	if errors.Is(err, errNotService) {
		return err
	}
	if err != nil {
		return i18n.Errorf("settings saved, but asking the host to restart failed: %w (run: ccr service restart)", "设置已保存，但请求宿主重启失败：%w（请运行：ccr service restart）", err)
	}
	if !supported {
		return errNoSelfRestart
	}
	printRestart(out, busy, i18n.T("Settings saved", "设置已保存"))
	return nil
}

// printRestart reports a requested restart after done ("New version installed").
func printRestart(out io.Writer, busy []string, done string) {
	switch {
	case len(busy) == 0:
		fmt.Fprint(out, i18n.F("%s; no session is busy, the host is restarting (terminal sessions come back by themselves).\n", "%s；没有忙碌的会话，宿主正在重启（终端会话会自动恢复）。\n", done))
	default:
		fmt.Fprint(out, i18n.F("%s. The host restarts by itself once these sessions are idle: %s (to restart now: --force)\n", "%s。宿主会在这些会话空闲后自动重启：%s（立即重启：--force）\n", done, strings.Join(busy, i18n.T(", ", "、"))))
	}
}

// field prints "Label:   value" with the value in column 16; East Asian
// characters count as two columns so Chinese labels line up too.
func field(out io.Writer, en, zh string, value any) {
	label := i18n.T(en+":", zh+"：")
	width := 0
	for _, r := range label {
		width++
		if r >= 0x1100 && (r <= 0x115f || r >= 0x2e80) {
			width++
		}
	}
	fmt.Fprintf(out, "%s%s%v\n", label, strings.Repeat(" ", max(15-width, 1)), value)
}

func printConfig(cfg *Config, out io.Writer) {
	if id, err := identity.Load(cfg.DataDir); err == nil {
		name, hex := id.Resolved()
		field(out, "Host name", "主机名称", identityValue(id.Name, name))
		field(out, "Host color", "主机颜色", identityValue(id.Color, hex))
		field(out, "Host icon", "主机图标", identityValue(id.Icon, "logo"))
	}
	field(out, "Listen", "监听地址", strings.Join(cfg.Listen, ", "))
	field(out, "Data dir", "数据目录", cfg.DataDir)
	field(out, "Claude", "Claude", cfg.Claude)
	if cfg.Codex != "" {
		field(out, "Codex", "Codex", cfg.Codex)
	}
	if cfg.CodexHome != "" {
		field(out, "Codex home", "Codex 主目录", cfg.CodexHome)
	}
	if cfg.ClaudeConfigDir != "" {
		field(out, "Claude config", "Claude 配置", cfg.ClaudeConfigDir)
	}
	if cfg.AllowInsecureRemote {
		field(out, "Insecure bind", "不安全监听", i18n.T("allowed (--allow-insecure-remote)", "已允许（--allow-insecure-remote）"))
	}
	if cfg.Language != "" {
		field(out, "Language", "语言", cfg.Language)
	}
	if len(cfg.AllowOrigins) > 0 {
		field(out, "Web frontends", "网页前端", strings.Join(cfg.AllowOrigins, ", "))
	}
	if len(cfg.Env) > 0 {
		field(out, "Env", "环境变量", EnvSummary(cfg.Env))
	}
	field(out, "Executable", "可执行文件", cfg.Exe)
	field(out, "Log file", "日志文件", cfg.LogFile)
	field(out, "Installed", "安装时间", i18n.F("%s (version %s)", "%s（版本 %s）", cfg.InstalledAt.Local().Format(time.DateTime), cfg.Version))
}

// printExposure warns about non-loopback listen addresses.
func printExposure(cfg *Config, out io.Writer) {
	var exposed []string
	for _, l := range cfg.Listen {
		if !listen.IsLoopback(l) {
			exposed = append(exposed, l)
		}
	}
	if len(exposed) == 0 {
		return
	}
	fmt.Fprint(out, i18n.F("WARNING: %s is reachable from other machines over plain HTTP. Anyone holding the access token can run code as you; use it only on a trusted LAN or behind HTTPS / a tunnel.\n", "警告：%s 可被其它机器以明文 HTTP 访问；持有访问令牌即可以你的身份执行代码，仅在可信局域网使用，或置于 HTTPS 反代 / 隧道之后。\n", strings.Join(exposed, ", ")))
	firewallHint(exposed, out)
}

// warning formats a "warning: ..." line.
func warning(v any) string { return i18n.F("warning: %v\n", "警告：%v\n", v) }

func start(cfg *Config, out io.Writer) error {
	if u, _ := findHost(cfg); u != "" {
		fmt.Fprint(out, i18n.F("Host already running at %s\n", "宿主已在 %s 运行\n", u))
		return nil
	}
	if err := schedulerStart(); err != nil {
		return i18n.Errorf("start service: %w", "启动服务失败：%w", err)
	}
	// The first start after an upgrade may rewrite a large database before the
	// host listens. It returns as soon as the host answers.
	u, ok := waitReady(cfg, 2*time.Minute)
	if !ok {
		return errors.New(i18n.T("service started but the host did not answer within 2 minutes; see: ccr service logs", "服务已启动，但宿主 2 分钟内没有响应；请查看：ccr service logs"))
	}
	fmt.Fprint(out, i18n.F("Host running at %s\n", "宿主正在 %s 运行\n", u))
	return nil
}

func stop(cfg *Config, out io.Writer) error {
	u, answering := findHost(cfg)
	if u != "" {
		if err := gracefulShutdown(u, readToken(cfg.DataDir)); err != nil {
			fmt.Fprint(out, i18n.F("Graceful shutdown failed (%v); using the service manager\n", "正常停止失败（%v）；改用服务管理器\n", err))
		} else if waitStopped(cfg, 15*time.Second) {
			_ = schedulerStop()
			fmt.Fprintln(out, i18n.T("Host stopped", "宿主已停止"))
			return nil
		} else {
			fmt.Fprintln(out, i18n.T("Host did not exit within 15s; using the service manager", "宿主 15 秒内没有退出；改用服务管理器"))
		}
	} else if answering {
		fmt.Fprint(out, warning(i18n.T("a service answers the listen address but rejects this data directory's token", "监听地址上有服务响应，但它不接受此数据目录的令牌")))
	}
	if err := schedulerStop(); err != nil && schedulerState().Installed {
		return i18n.Errorf("stop service: %w", "停止服务失败：%w", err)
	}
	if !waitStopped(cfg, 5*time.Second) {
		return errors.New(i18n.T("host is still answering; it may not be managed by the service (stop it manually)", "宿主仍在响应；它可能不受服务管理（请手动停止）"))
	}
	fmt.Fprintln(out, i18n.T("Service stopped", "服务已停止"))
	return nil
}

func uninstallCmd(args []string) error {
	fs := flag.NewFlagSet("service uninstall", flag.ContinueOnError)
	dataDir := fs.String("data-dir", "", dataDirHelp())
	purge := fs.Bool("purge-binary", false, i18n.T("also remove the installed executable copy", "同时删除安装时复制的可执行文件"))
	dryRun := fs.Bool("dry-run", false, dryRunHelp())
	if err := fs.Parse(args); err != nil {
		return err
	}
	out := os.Stdout
	cfg, err := LoadConfig(*dataDir)
	if err != nil {
		return err
	}
	if *dryRun {
		fmt.Fprintln(out, dryRunNoChanges())
		if cfg != nil {
			fmt.Fprint(out, i18n.F("[dry-run] stop the host at %s\n", "[dry-run] 停止 %s 上的宿主\n", strings.Join(cfg.ProbeURLs(), ", ")))
		}
	} else if cfg != nil {
		if err = stop(cfg, out); err != nil {
			fmt.Fprint(out, warning(err))
		}
	}
	if err = unregister(*dryRun, out); err != nil {
		return err
	}
	root, err := InstallRoot()
	if err != nil {
		return err
	}
	if *dryRun {
		fmt.Fprint(out, i18n.F("[dry-run] remove %s (data directory is kept)\n", "[dry-run] 删除 %s（保留数据目录）\n", filepath.Join(root, configName)))
	} else {
		removeConfigMirror()
	}
	if *purge {
		bin := filepath.Join(root, "bin")
		if *dryRun {
			fmt.Fprint(out, dryRunRemove(bin))
		} else {
			if err = os.RemoveAll(bin); err != nil {
				return err
			}
			fmt.Fprint(out, removed(bin))
		}
		// On Windows the ccr launcher and its user PATH entry live in bin.
		if err = removeFromPath(bin, *dryRun, out); err != nil {
			fmt.Fprint(out, warning(i18n.F("remove %s from PATH: %v", "从 PATH 中移除 %s 失败：%v", bin, err)))
		}
	}
	if !*dryRun {
		fmt.Fprintln(out, i18n.T("Service uninstalled; data directory kept.", "服务已卸载，数据目录已保留。"))
	}
	return nil
}

func statusCmd(args []string) error {
	fs := flag.NewFlagSet("service status", flag.ContinueOnError)
	dataDir := fs.String("data-dir", "", dataDirHelp())
	asJSON := fs.Bool("json", false, i18n.T("print machine-readable JSON", "输出机器可读的 JSON"))
	if err := fs.Parse(args); err != nil {
		return err
	}
	cfg, err := LoadConfig(*dataDir)
	if err != nil {
		return err
	}
	state := schedulerState()
	var url, endpoint string
	var status map[string]any
	var statusErr error
	if cfg != nil {
		url, _ = findHost(cfg)
		if url != "" {
			status, endpoint, statusErr = fetchStatus(url, readToken(cfg.DataDir))
		}
	}
	running := url != ""
	if *asJSON {
		v := map[string]any{"installed": state.Installed, "enabled": state.Enabled, "scheduler": state.Detail, "manager": managerName, "config": redacted(cfg), "running": running, "url": url, "status": status}
		if statusErr != nil {
			v["statusError"] = statusErr.Error()
		}
		enc := json.NewEncoder(os.Stdout)
		enc.SetIndent("", "  ")
		if err = enc.Encode(v); err != nil {
			return err
		}
	} else {
		printStatus(os.Stdout, cfg, state, url, endpoint, status, statusErr)
	}
	if !running {
		return ExitError{Code: 3}
	}
	return nil
}

func yesNo(b bool) string {
	if b {
		return i18n.T("yes", "是")
	}
	return i18n.T("no", "否")
}

func printStatus(out io.Writer, cfg *Config, state schedState, url, endpoint string, status map[string]any, statusErr error) {
	fmt.Fprint(out, i18n.F("Service (%s): installed=%s enabled=%s\n", "服务（%s）：已安装=%s 已启用=%s\n", managerName, yesNo(state.Installed), yesNo(state.Enabled)))
	if state.Detail != "" {
		field(out, "Scheduler", "计划任务", state.Detail)
	}
	notRunning := i18n.T("not running", "未运行")
	if cfg == nil {
		field(out, "service.json", "service.json", i18n.T("not found", "未找到"))
		field(out, "Host", "宿主", notRunning)
		return
	}
	printConfig(cfg, out)
	for _, l := range cfg.Listen {
		if !listen.IsLoopback(l) {
			fmt.Fprint(out, i18n.F("  %s: reachable from other machines over plain HTTP; the token grants code execution\n", "  %s：其它机器可明文访问，令牌即执行权限\n", l))
		}
	}
	if url == "" {
		field(out, "Host", "宿主", notRunning)
		return
	}
	field(out, "Host", "宿主", i18n.F("running at %s", "正在 %s 运行", url))
	if statusErr != nil {
		field(out, "Status error", "状态错误", statusErr)
		return
	}
	if endpoint == "/api/info" {
		field(out, "Claude", "Claude", i18n.F("%v (host has no /api/status)", "%v（宿主没有 /api/status）", status["claudeVersion"]))
		return
	}
	value := func(en, zh, key string) {
		if v, ok := status[key]; ok && v != nil && v != "" {
			field(out, en, zh, v)
		}
	}
	value("Version", "版本", "version")
	if v, ok := status["pid"].(float64); ok {
		field(out, "PID", "PID", int64(v))
	}
	if v, ok := status["uptimeSeconds"].(float64); ok {
		field(out, "Uptime", "运行时长", (time.Duration(v) * time.Second).String())
	}
	value("Bound", "已监听", "listen")
	if c, ok := status["claude"].(map[string]any); ok {
		if c["error"] != nil && c["error"] != "" {
			field(out, "Claude", "Claude", i18n.F("%v (error: %v)", "%v（错误：%v）", c["executable"], c["error"]))
		} else {
			field(out, "Claude", "Claude", fmt.Sprintf("%v %v", c["executable"], c["version"]))
		}
	}
	if s, ok := status["service"].(map[string]any); ok {
		field(out, "Managed", "托管", fmt.Sprintf("managed=%v manager=%v", s["managed"], s["manager"]))
	}
	printMap(out, "Sessions", "会话", status["sessions"])
	if v, ok := status["pendingRequests"].(float64); ok {
		field(out, "Pending", "待处理请求", int64(v))
	}
	printMap(out, "Totals", "累计", status["totals"])
}

func printMap(out io.Writer, en, zh string, v any) {
	m, ok := v.(map[string]any)
	if !ok || len(m) == 0 {
		return
	}
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	parts := make([]string, 0, len(keys))
	for _, k := range keys {
		val := m[k]
		if val == nil || val == "" {
			continue
		}
		if f, ok := val.(float64); ok && f == float64(int64(f)) {
			val = int64(f)
		}
		parts = append(parts, fmt.Sprintf("%s=%v", k, val))
	}
	field(out, en, zh, strings.Join(parts, " "))
}

func logsCmd(args []string) error {
	fs := flag.NewFlagSet("service logs", flag.ContinueOnError)
	dataDir := fs.String("data-dir", "", i18n.T("data directory (defaults to the installed service's)", "数据目录（默认为已安装服务的）"))
	lines := fs.Int("n", 100, i18n.T("number of lines to print", "打印的行数"))
	follow := fs.Bool("f", false, i18n.T("follow the log", "持续跟随日志"))
	if err := fs.Parse(args); err != nil {
		return err
	}
	cfg, err := LoadConfig(*dataDir)
	if err != nil {
		return err
	}
	var path string
	switch {
	case cfg != nil && cfg.LogFile != "":
		path = cfg.LogFile
	case *dataDir != "":
		path = filepath.Join(*dataDir, "host.log")
	default:
		path = filepath.Join(config.DefaultDataDir(), "host.log")
	}
	return tailLog(os.Stdout, path, *lines, *follow, nil)
}

// lastLines returns the final n lines of b, newline terminated.
func lastLines(b []byte, n int) []byte {
	if n <= 0 || len(b) == 0 {
		return nil
	}
	b = bytes.TrimRight(b, "\n")
	idx := len(b)
	for i := 0; i < n; i++ {
		j := bytes.LastIndexByte(b[:idx], '\n')
		if j < 0 {
			return append(b, '\n')
		}
		idx = j
	}
	return append(b[idx+1:], '\n')
}

// tailLog prints the last n lines and optionally follows the file, starting
// over after rotation. Closing stop ends following (used by tests).
func tailLog(out io.Writer, path string, n int, follow bool, stop <-chan struct{}) error {
	b, err := os.ReadFile(path)
	if err != nil && !(follow && errors.Is(err, os.ErrNotExist)) {
		return err
	}
	out.Write(lastLines(b, n))
	if !follow {
		return nil
	}
	offset := int64(len(b))
	ticker := time.NewTicker(500 * time.Millisecond)
	defer ticker.Stop()
	for {
		select {
		case <-stop:
			return nil
		case <-ticker.C:
		}
		info, err := os.Stat(path)
		if err != nil {
			continue
		}
		if info.Size() < offset {
			offset = 0 // rotated or truncated
		}
		if info.Size() == offset {
			continue
		}
		f, err := os.Open(path)
		if err != nil {
			continue
		}
		if _, err = f.Seek(offset, io.SeekStart); err == nil {
			n, _ := io.Copy(out, bufio.NewReader(f))
			offset += n
		}
		f.Close()
	}
}
