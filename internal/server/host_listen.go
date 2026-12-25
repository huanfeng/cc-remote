package server

import (
	"errors"
	"net"
	"slices"
	"strconv"
	"strings"

	"cc-remote/internal/i18n"
	"cc-remote/internal/listen"
)

// hostListenReply is the saved listen setting the way the page edits it: one
// port for all addresses.
type hostListenReply struct {
	// Editable is false for what the page cannot express: several ports, host
	// names, or 0.0.0.0 next to single IPv6 addresses.
	Editable bool `json:"editable"`
	Port     int  `json:"port"`
	// Hosts holds "lan" (every private IPv4 address), "0.0.0.0", "::" or IP addresses.
	Hosts []string `json:"hosts"`
	// ActivePort is the port in use; it differs from Port after a start that
	// found Port taken and went back to the previous one.
	ActivePort int `json:"activePort"`
	// Retained are local addresses that stay until the host restarts, for the
	// terminals attached through them.
	Retained  []string         `json:"retained"`
	Addresses []listen.Address `json:"addresses"`
}

func listenReply(specs, bound []string) hostListenReply {
	reply := hostListenReply{Editable: true, Hosts: []string{}, Retained: []string{}, Addresses: listen.Addresses()}
	add := func(host string) {
		if !slices.Contains(reply.Hosts, host) {
			reply.Hosts = append(reply.Hosts, host)
		}
	}
	for _, spec := range specs {
		host, p, err := net.SplitHostPort(spec)
		port, e := strconv.Atoi(p)
		if err != nil || e != nil || port == 0 || reply.Port != 0 && port != reply.Port {
			reply.Editable = false
			continue
		}
		reply.Port = port
		switch host = strings.ToLower(host); host {
		case "lan":
			add(host)
		case "", "all":
			add("0.0.0.0")
		case "localhost":
			add("127.0.0.1")
		default:
			ip := net.ParseIP(host)
			if ip == nil {
				reply.Editable = false
				continue
			}
			add(ip.String())
		}
	}
	if slices.Contains(reply.Hosts, "::") {
		reply.Hosts = []string{"::"}
	} else if slices.Contains(reply.Hosts, "0.0.0.0") {
		for _, host := range reply.Hosts {
			if strings.Contains(host, ":") && !listen.IsLoopback(host) {
				reply.Editable = false
			}
		}
		if reply.Editable {
			reply.Hosts = []string{"0.0.0.0"}
		}
	}
	for _, addr := range bound {
		_, p, _ := net.SplitHostPort(addr)
		port, _ := strconv.Atoi(p)
		if reply.ActivePort == 0 || port == reply.Port {
			reply.ActivePort = port
		}
	}
	if reply.Editable && reply.ActivePort == reply.Port {
		for _, addr := range bound {
			if _, p, _ := net.SplitHostPort(addr); p != strconv.Itoa(reply.Port) && listen.IsLoopback(addr) {
				reply.Retained = append(reply.Retained, addr)
			}
		}
	}
	return reply
}

type hostListenRequest struct {
	Port  int      `json:"port"`
	Hosts []string `json:"hosts"`
	// ConfirmExposure is the user's agreement to be reachable beyond private networks.
	ConfirmExposure bool `json:"confirmExposure"`
}

// specs checks the request and returns it as --listen specifications, always
// with 127.0.0.1 for the tools on the host. exposed: it needs confirmation.
func (q hostListenRequest) specs(l i18n.Lang) (specs []string, exposed bool, err error) {
	if q.Port < 1 || q.Port > 65535 {
		return nil, false, errors.New(l.T("The port must be between 1 and 65535", "端口必须在 1 到 65535 之间"))
	}
	if len(q.Hosts) > 64 {
		return nil, false, errors.New(l.T("Too many addresses", "地址过多"))
	}
	hosts := []string{"127.0.0.1"}
	for _, host := range q.Hosts {
		if host != "lan" {
			ip := net.ParseIP(host)
			if ip == nil || ip.IsMulticast() || ip.IsLinkLocalUnicast() || ip.Equal(net.IPv4bcast) {
				return nil, false, errors.New(l.F("%q is not an address the host can listen on", "%q 不是可以监听的地址", host))
			}
			host = ip.String()
			exposed = exposed || !ip.IsLoopback() && listen.Kind(ip) == "public"
		}
		if !slices.Contains(hosts, host) {
			hosts = append(hosts, host)
		}
	}
	port := strconv.Itoa(q.Port)
	for _, wildcard := range []string{"::", "0.0.0.0"} {
		if slices.Contains(hosts, wildcard) {
			// It includes the others; IPv6 addresses next to 0.0.0.0 stay.
			hosts = slices.DeleteFunc(hosts, func(h string) bool {
				return h != wildcard && (h == "lan" || listen.Covers(net.JoinHostPort(wildcard, port), net.JoinHostPort(h, port)))
			})
			break
		}
	}
	for _, host := range hosts {
		specs = append(specs, net.JoinHostPort(host, port))
	}
	return specs, exposed, nil
}
