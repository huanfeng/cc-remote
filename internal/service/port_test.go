package service

import (
	"io"
	"net"
	"reflect"
	"slices"
	"strings"
	"syscall"
	"testing"
)

// takenPorts makes exactly the given ports look used by someone else.
func takenPorts(t *testing.T, ports ...string) {
	t.Helper()
	old := portError
	t.Cleanup(func() { portError = old })
	portError = func(addr string) error {
		_, port, _ := net.SplitHostPort(addr)
		if slices.Contains(ports, port) {
			return syscall.EADDRINUSE
		}
		return nil
	}
}

func TestClaimPorts(t *testing.T) {
	dir := t.TempDir()
	claim := func(prev *Config, explicit bool, specs ...string) ([]string, error) {
		cfg := &Config{DataDir: dir, Listen: specs}
		err := claimPorts(cfg, prev, explicit, io.Discard)
		return cfg.Listen, err
	}
	takenPorts(t, "8787", "8788")

	// A new installation without --listen moves past taken ports.
	got, err := claim(nil, false, "127.0.0.1:8787")
	if want := []string{"127.0.0.1:8789"}; err != nil || !reflect.DeepEqual(got, want) {
		t.Fatalf("auto: %v %v", got, err)
	}
	// A chosen address is never changed.
	got, err = claim(nil, true, "127.0.0.1:8787")
	if err == nil || !strings.Contains(err.Error(), "8789") || got[0] != "127.0.0.1:8787" {
		t.Fatalf("explicit: %v %v", got, err)
	}
	// An update keeps its ports, but a newly added one must be free.
	prev := &Config{Listen: []string{"127.0.0.1:8787"}}
	if _, err = claim(prev, false, "127.0.0.1:8787"); err != nil {
		t.Fatalf("kept port: %v", err)
	}
	if _, err = claim(prev, true, "127.0.0.1:8787", "127.0.0.1:8788"); err == nil {
		t.Fatal("new taken port accepted")
	}
}

func TestPortError(t *testing.T) {
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	addr := l.Addr().String()
	if err := portError(addr); err == nil {
		t.Errorf("%s: listening port reported free", addr)
	}
	l.Close()
	if err := portError(addr); err != nil {
		t.Errorf("%s: closed port reported taken: %v", addr, err)
	}
}
