package service

import (
	"io"
	"net"
	"strconv"
	"syscall"
	"time"

	"cc-remote/internal/i18n"
	"cc-remote/internal/listen"
)

// Ports are per machine while installations are per user, so another user's
// host (or any other program) may already hold the default port.
const (
	defaultPort = 8787
	portTries   = 100
)

// portError reports why addr cannot be listened on, nil when it is free. It
// dials first: some systems allow binding 127.0.0.1 while another process holds
// 0.0.0.0 on the same port. Tests replace it.
var portError = func(addr string) error {
	host, port, err := net.SplitHostPort(addr)
	if err != nil {
		return err
	}
	if listen.IsWildcard(host) {
		host = "127.0.0.1"
	}
	if c, err := net.DialTimeout("tcp", net.JoinHostPort(host, port), 500*time.Millisecond); err == nil {
		c.Close()
		return syscall.EADDRINUSE
	}
	l, err := net.Listen("tcp", addr)
	if err != nil {
		return err
	}
	return l.Close()
}

// ownHost reports whether this data directory's host is what holds addr.
func ownHost(dataDir, addr string) bool {
	u, _ := findHost(&Config{DataDir: dataDir, Listen: []string{addr}})
	return u != ""
}

// freePort returns the first port from defaultPort that is free on loopback or
// held by this data directory's own host.
func freePort(dataDir string) (int, bool) {
	for port := defaultPort; port < defaultPort+portTries; port++ {
		addr := net.JoinHostPort("127.0.0.1", strconv.Itoa(port))
		if portError(addr) == nil || ownHost(dataDir, addr) {
			return port, true
		}
	}
	return 0, false
}

// claimPorts checks the ports an installation is about to take; prev is the
// existing installation, nil for a new one. A new installation without
// --listen moves to a free port. Otherwise the address was chosen by the user,
// so a taken port is an error rather than a silent change. Ports the existing
// installation already has are left alone: its own host may be on them.
func claimPorts(cfg, prev *Config, explicit bool, out io.Writer) error {
	if prev == nil && !explicit {
		port, ok := freePort(cfg.DataDir)
		if !ok {
			return i18n.Errorf("no free port between %d and %d; choose one with --listen", "%d 到 %d 之间没有可用端口；请用 --listen 指定", defaultPort, defaultPort+portTries-1)
		}
		cfg.Listen = []string{net.JoinHostPort("127.0.0.1", strconv.Itoa(port))}
		if port != defaultPort {
			io.WriteString(out, i18n.F("Port %d is in use by another program or user; this installation uses %s (change: ccr service config --listen ...)\n", "端口 %d 已被其它程序或用户占用；本次安装使用 %s（修改：ccr service config --listen ...）\n", defaultPort, cfg.Listen[0]))
		}
		return nil
	}
	held := map[string]bool{}
	if prev != nil {
		for _, spec := range prev.Listen {
			if _, port, err := net.SplitHostPort(spec); err == nil {
				held[port] = true
			}
		}
	}
	addrs, _, err := listen.Resolve(cfg.Listen, nil)
	if err != nil {
		return nil // e.g. lan: with no private address yet; the host reports it
	}
	for _, addr := range addrs {
		_, port, _ := net.SplitHostPort(addr)
		// Only "in use" blocks: an address that is down now (a VPN) may return.
		if held[port] || !listen.AddrInUse(portError(addr)) || ownHost(cfg.DataDir, addr) {
			continue
		}
		hint := ""
		if free, ok := freePort(cfg.DataDir); ok {
			hint = i18n.F(", for example port %d", "，例如端口 %d", free)
		}
		return i18n.Errorf("%s is already in use by another program or user; pass --listen with another port%s", "%s 已被其它程序或用户占用；请用 --listen 指定其它端口%s", addr, hint)
	}
	return nil
}
