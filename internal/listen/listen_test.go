package listen

import (
	"net"
	"reflect"
	"testing"
)

func fakeLAN() []net.IP { return []net.IP{net.ParseIP("192.168.1.10"), net.ParseIP("10.0.0.5")} }

func TestSplit(t *testing.T) {
	got := Split([]string{"127.0.0.1:8787, 192.168.1.10:8787", "", "lan:9000"})
	want := []string{"127.0.0.1:8787", "192.168.1.10:8787", "lan:9000"}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("got %v", got)
	}
}

func TestResolveSpecialHosts(t *testing.T) {
	got, added, err := Resolve([]string{"localhost:8787", "lan:8787", "127.0.0.1:8787", "192.168.1.10:8787"}, fakeLAN)
	if err != nil || added != "" {
		t.Fatal(err)
	}
	want := []string{"127.0.0.1:8787", "192.168.1.10:8787", "10.0.0.5:8787"}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("got %v", got)
	}
}

func TestResolveWildcardWins(t *testing.T) {
	got, added, err := Resolve([]string{"127.0.0.1:8787", "all:8787", "0.0.0.0:8787", ":8787", "127.0.0.1:9000"}, fakeLAN)
	if err != nil || added != "" {
		t.Fatal(err)
	}
	want := []string{"0.0.0.0:8787", "127.0.0.1:9000"}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("got %v", got)
	}
}

// 0.0.0.0 is IPv4 only, so IPv6 addresses stay next to it; :: includes all.
func TestResolveWildcardFamilies(t *testing.T) {
	for _, c := range []struct{ specs, want []string }{
		{[]string{"0.0.0.0:1", "[fd00::5]:1", "10.0.0.5:1"}, []string{"0.0.0.0:1", "[fd00::5]:1"}},
		{[]string{"0.0.0.0:1", "[::]:1", "[fd00::5]:1", "127.0.0.1:1"}, []string{"[::]:1"}},
	} {
		if got, added, err := Resolve(c.specs, fakeLAN); err != nil || added != "" || !reflect.DeepEqual(got, c.want) {
			t.Errorf("%v: %v %q %v", c.specs, got, added, err)
		}
	}
}

func TestListenFamilies(t *testing.T) {
	probe, err := net.Listen("tcp6", "[::1]:0")
	if err != nil {
		t.Skip("no IPv6 here")
	}
	probe.Close()
	for host, v6 := range map[string]bool{"0.0.0.0": false, "::": true} {
		l, err := Listen(net.JoinHostPort(host, "0"))
		if err != nil {
			t.Fatal(err)
		}
		_, port, _ := net.SplitHostPort(l.Addr().String())
		if !Answers("127.0.0.1:"+port) || Answers("[::1]:"+port) != v6 {
			t.Errorf("%s: IPv4 %t, IPv6 %t", host, Answers("127.0.0.1:"+port), Answers("[::1]:"+port))
		}
		l.Close()
	}
}

func TestKind(t *testing.T) {
	for ip, want := range map[string]string{"192.168.1.5": "lan", "fd00::5": "lan", "100.64.0.7": "vpn", "100.128.0.1": "public", "203.0.113.5": "public", "2001:db8::5": "public"} {
		if got := Kind(net.ParseIP(ip)); got != want {
			t.Errorf("%s: %s", ip, got)
		}
	}
}

func TestResolveErrors(t *testing.T) {
	if _, _, err := Resolve([]string{"127.0.0.1"}, fakeLAN); err == nil {
		t.Fatal("missing port accepted")
	}
	if _, _, err := Resolve([]string{"lan:8787"}, func() []net.IP { return nil }); err == nil {
		t.Fatal("lan without addresses accepted")
	}
}

func TestResolveAddsLoopback(t *testing.T) {
	got, added, err := Resolve([]string{"lan:8787", "192.168.1.10:9000"}, fakeLAN)
	if err != nil {
		t.Fatal(err)
	}
	want := []string{"192.168.1.10:8787", "10.0.0.5:8787", "192.168.1.10:9000", "127.0.0.1:8787"}
	if !reflect.DeepEqual(got, want) || added != "127.0.0.1:8787" {
		t.Fatalf("got %v added %q", got, added)
	}
	// A wildcard or IPv6 loopback already covers local clients.
	for _, specs := range [][]string{{"[::]:8787"}, {"[::1]:8787", "192.168.1.10:8787"}} {
		if _, added, _ := Resolve(specs, fakeLAN); added != "" {
			t.Errorf("%v: unexpected %q", specs, added)
		}
	}
}

func TestProbeURLsOnlyLoopback(t *testing.T) {
	// The token is sent to probe URLs, so non-loopback binds never appear.
	got := ProbeURLs([]string{"192.168.1.10:8787", "127.0.0.1:8787"})
	if want := []string{"http://127.0.0.1:8787"}; !reflect.DeepEqual(got, want) {
		t.Fatalf("got %v", got)
	}
	if got := ProbeURLs([]string{"all:8787"}); !reflect.DeepEqual(got, []string{"http://127.0.0.1:8787"}) {
		t.Fatalf("got %v", got)
	}
	if got := ProbeURLs([]string{"192.168.1.10:9000"}); !reflect.DeepEqual(got, []string{"http://127.0.0.1:9000"}) {
		t.Fatalf("got %v", got)
	}
	if got := ProbeURLs([]string{"[::]:9000"}); !reflect.DeepEqual(got, []string{"http://[::1]:9000"}) {
		t.Fatalf("got %v", got)
	}
}

func TestInsecure(t *testing.T) {
	got := Insecure([]string{"127.0.0.1:1", "lan:2", "all:3", ":4", "0.0.0.0:5", "[::]:6", "192.168.1.2:7", "ALL:8"})
	want := []string{"all:3", ":4", "0.0.0.0:5", "[::]:6", "ALL:8"}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("got %v", got)
	}
}

func TestIsLoopback(t *testing.T) {
	for addr, want := range map[string]bool{"127.0.0.1:1": true, "localhost:1": true, "[::1]:1": true, "0.0.0.0:1": false, "192.168.1.2:1": false, "lan:1": false} {
		if IsLoopback(addr) != want {
			t.Errorf("%s: want %v", addr, want)
		}
	}
}
