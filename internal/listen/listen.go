// Package listen expands host --listen specifications into concrete bind addresses.
package listen

import (
	"errors"
	"net"
	"sort"
	"strings"
	"syscall"
	"time"

	"cc-remote/internal/i18n"
)

// Split flattens repeated and comma separated --listen values.
func Split(values []string) []string {
	var out []string
	for _, v := range values {
		for _, part := range strings.Split(v, ",") {
			if part = strings.TrimSpace(part); part != "" {
				out = append(out, part)
			}
		}
	}
	return out
}

// Resolve expands lan:PORT (all private IPv4 addresses), all:PORT (0.0.0.0)
// and localhost:PORT (127.0.0.1), removes duplicates, and drops addresses that
// would collide with a wildcard bind on the same port. 0.0.0.0 stands for every
// IPv4 address only; :: for every IPv6 and IPv4 address.
//
// Loopback must always be reachable (local tools, the ccr launcher and service
// commands only talk to loopback): when no resolved address is loopback or a
// wildcard, 127.0.0.1:<port of the first entry> is appended and returned as
// added so the caller can log it.
func Resolve(specs []string, lanIPs func() []net.IP) (addrs []string, added string, err error) {
	if lanIPs == nil {
		lanIPs = LANIPs
	}
	var expanded []string
	for _, spec := range specs {
		host, port, err := net.SplitHostPort(spec)
		if err != nil {
			return nil, "", i18n.Errorf("invalid listen address %q: %w", "无效的监听地址 %q：%w", spec, err)
		}
		if port == "" {
			return nil, "", i18n.Errorf("invalid listen address %q: missing port", "无效的监听地址 %q：缺少端口", spec)
		}
		switch strings.ToLower(host) {
		case "lan":
			ips := lanIPs()
			if len(ips) == 0 {
				return nil, "", i18n.Errorf("listen address %q: no private IPv4 address found on this machine", "监听地址 %q：本机没有私有 IPv4 地址", spec)
			}
			for _, ip := range ips {
				expanded = append(expanded, net.JoinHostPort(ip.String(), port))
			}
		case "all", "":
			expanded = append(expanded, net.JoinHostPort("0.0.0.0", port))
		case "localhost":
			expanded = append(expanded, net.JoinHostPort("127.0.0.1", port))
		default:
			if ip := net.ParseIP(host); ip != nil {
				host = ip.String()
			}
			expanded = append(expanded, net.JoinHostPort(host, port))
		}
	}
	seen := map[string]bool{}
	local := false
	for _, addr := range expanded {
		host, _, _ := net.SplitHostPort(addr)
		covered := false
		for _, other := range expanded {
			covered = covered || other != addr && Covers(other, addr)
		}
		if seen[addr] || covered {
			continue
		}
		seen[addr] = true
		local = local || IsWildcard(host) || IsLoopback(addr)
		addrs = append(addrs, addr)
	}
	if !local && len(addrs) > 0 {
		_, port, _ := net.SplitHostPort(addrs[0])
		added = net.JoinHostPort("127.0.0.1", port)
		addrs = append(addrs, added)
	}
	return addrs, added, nil
}

// Insecure returns the specs that bind every interface (all:PORT, :PORT,
// 0.0.0.0:PORT, [::]:PORT). They expose the host beyond the LAN and require
// the explicit --allow-insecure-remote opt-in.
func Insecure(specs []string) []string {
	var out []string
	for _, spec := range specs {
		host, _, err := net.SplitHostPort(spec)
		if err != nil {
			continue
		}
		if strings.EqualFold(host, "all") || IsWildcard(host) {
			out = append(out, spec)
		}
	}
	return out
}

// Covers reports whether a wildcard bind on wildcard already accepts what addr
// would: the same port, and the same address family unless wildcard is ::. A
// host name may be of either family and counts as covered.
func Covers(wildcard, addr string) bool {
	w, port, err := net.SplitHostPort(wildcard)
	host, p, e := net.SplitHostPort(addr)
	if err != nil || e != nil || port != p || !IsWildcard(w) {
		return false
	}
	if isIPv6(w) {
		return true
	}
	return !isIPv6(host)
}

func isIPv6(host string) bool {
	ip := net.ParseIP(host)
	return ip != nil && ip.To4() == nil
}

// Listen binds addr. An IPv4 address, 0.0.0.0 included, is bound for IPv4 only
// (Go's "tcp" would make 0.0.0.0 accept IPv6 too); :: accepts both families.
func Listen(addr string) (net.Listener, error) {
	network := "tcp"
	if host, _, err := net.SplitHostPort(addr); err == nil {
		if ip := net.ParseIP(host); ip != nil && ip.To4() != nil {
			network = "tcp4"
		}
	}
	return net.Listen(network, addr)
}

// Answers reports whether something accepts connections where addr would
// listen. Some systems let 127.0.0.1 be bound while another process holds
// 0.0.0.0 on the same port, so a successful bind alone does not prove it free.
func Answers(addr string) bool {
	host, port, err := net.SplitHostPort(addr)
	if err != nil {
		return false
	}
	if IsWildcard(host) {
		host = "127.0.0.1"
	}
	c, err := net.DialTimeout("tcp", net.JoinHostPort(host, port), 500*time.Millisecond)
	if err != nil {
		return false
	}
	c.Close()
	return true
}

// WithPort returns the specs with every port replaced.
func WithPort(specs []string, port string) []string {
	out := make([]string, 0, len(specs))
	for _, spec := range specs {
		if host, _, err := net.SplitHostPort(spec); err == nil {
			spec = net.JoinHostPort(host, port)
		}
		out = append(out, spec)
	}
	return out
}

// NotAvailable reports EADDRNOTAVAIL (WSAEADDRNOTAVAIL = 10049 on Windows):
// this machine does not have the address right now.
func NotAvailable(err error) bool {
	var errno syscall.Errno
	return errors.Is(err, syscall.EADDRNOTAVAIL) || (errors.As(err, &errno) && errno == 10049)
}

// AddrInUse reports EADDRINUSE (WSAEADDRINUSE = 10048 on Windows).
func AddrInUse(err error) bool {
	var errno syscall.Errno
	return errors.Is(err, syscall.EADDRINUSE) || (errors.As(err, &errno) && errno == 10048)
}

// IsWildcard reports whether host binds every interface.
func IsWildcard(host string) bool {
	ip := net.ParseIP(host)
	return host == "" || (ip != nil && ip.IsUnspecified())
}

// IsLoopback reports whether addr (host:port or a listen spec) only accepts local connections.
func IsLoopback(addr string) bool {
	host, _, err := net.SplitHostPort(addr)
	if err != nil {
		host = addr
	}
	if strings.EqualFold(host, "localhost") {
		return true
	}
	ip := net.ParseIP(host)
	return ip != nil && ip.IsLoopback()
}

// LocalURL returns the URL a local client should use for one bind address:
// loopback and wildcard binds are reached through loopback.
func LocalURL(addr string) string {
	host, port, err := net.SplitHostPort(addr)
	if err != nil {
		return "http://" + addr
	}
	switch strings.ToLower(host) {
	case "", "all", "0.0.0.0", "localhost":
		host = "127.0.0.1"
	case "::":
		host = "::1"
	}
	return "http://" + net.JoinHostPort(host, port)
}

// ProbeURLs returns the loopback URLs at which a local client reaches a host
// configured with specs. Only loopback URLs are returned so the access token
// is never sent to another machine; the host always binds loopback (see
// Resolve), falling back to 127.0.0.1 on the first entry's port.
func ProbeURLs(specs []string) []string {
	resolved, _, err := Resolve(specs, nil)
	if err != nil {
		// e.g. lan: with no private address right now; probe the loopback
		// fallback the host would have added for the first entry.
		resolved = nil
		for _, spec := range specs {
			host, port, e := net.SplitHostPort(spec)
			if e != nil || port == "" {
				continue
			}
			if strings.EqualFold(host, "all") || IsWildcard(host) || IsLoopback(spec) {
				resolved = append(resolved, spec)
			} else if len(resolved) == 0 {
				resolved = append(resolved, net.JoinHostPort("127.0.0.1", port))
			}
		}
	}
	var out []string
	seen := map[string]bool{}
	for _, addr := range resolved {
		host, _, _ := net.SplitHostPort(addr)
		if !IsLoopback(addr) && !IsWildcard(host) && !strings.EqualFold(host, "all") {
			continue
		}
		if u := LocalURL(addr); !seen[u] {
			seen[u] = true
			out = append(out, u)
		}
	}
	return out
}

// Address is an address of a network interface the host can listen on.
type Address struct {
	Interface string `json:"interface"`
	IP        string `json:"ip"`
	// Kind is "lan" (private), "vpn" (100.64.0.0/10, as Tailscale uses) or "public".
	Kind string `json:"kind"`
}

var cgnat = net.IPNet{IP: net.IPv4(100, 64, 0, 0).To4(), Mask: net.CIDRMask(10, 32)}

// Kind classifies ip as Address.Kind does.
func Kind(ip net.IP) string {
	switch {
	case ip.IsPrivate():
		return "lan"
	case cgnat.Contains(ip):
		return "vpn"
	}
	return "public"
}

// Addresses lists the addresses of interfaces that are up, IPv4 first within
// each. Loopback is left out, as are link-local addresses: they only work
// together with an interface name.
func Addresses() []Address {
	out := []Address{}
	ifaces, _ := net.Interfaces()
	for _, iface := range ifaces {
		if iface.Flags&net.FlagUp == 0 || iface.Flags&net.FlagLoopback != 0 {
			continue
		}
		addrs, err := iface.Addrs()
		if err != nil {
			continue
		}
		var v4, v6 []Address
		for _, a := range addrs {
			ipnet, ok := a.(*net.IPNet)
			if !ok || !ipnet.IP.IsGlobalUnicast() {
				continue
			}
			x := Address{Interface: iface.Name, IP: ipnet.IP.String(), Kind: Kind(ipnet.IP)}
			if ipnet.IP.To4() != nil {
				v4 = append(v4, x)
			} else {
				v6 = append(v6, x)
			}
		}
		out = append(append(out, v4...), v6...)
	}
	return out
}

// LANIPs lists private (RFC 1918) IPv4 addresses of interfaces that are up.
func LANIPs() []net.IP {
	ifaces, err := net.Interfaces()
	if err != nil {
		return nil
	}
	var ips []net.IP
	for _, iface := range ifaces {
		if iface.Flags&net.FlagUp == 0 || iface.Flags&net.FlagLoopback != 0 {
			continue
		}
		addrs, err := iface.Addrs()
		if err != nil {
			continue
		}
		for _, a := range addrs {
			ipnet, ok := a.(*net.IPNet)
			if !ok {
				continue
			}
			if ip := ipnet.IP.To4(); ip != nil && ip.IsPrivate() {
				ips = append(ips, ip)
			}
		}
	}
	sort.Slice(ips, func(i, j int) bool { return ips[i].String() < ips[j].String() })
	return ips
}
