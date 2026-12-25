package server

import (
	"encoding/json"
	"errors"
	"slices"
	"testing"

	"cc-remote/internal/i18n"
)

func TestListenReply(t *testing.T) {
	v := listenReply([]string{"localhost:9000", "lan:9000"}, []string{"127.0.0.1:9000", "192.168.1.5:9000", "127.0.0.1:8787"})
	if !v.Editable || v.Port != 9000 || v.ActivePort != 9000 || !slices.Equal(v.Hosts, []string{"127.0.0.1", "lan"}) || !slices.Equal(v.Retained, []string{"127.0.0.1:8787"}) {
		t.Fatalf("%+v", v)
	}
	// The saved port was taken at the start.
	if v = listenReply([]string{"127.0.0.1:9000"}, []string{"127.0.0.1:8787"}); v.ActivePort != 8787 || len(v.Retained) != 0 {
		t.Fatalf("%+v", v)
	}
	if v = listenReply([]string{"127.0.0.1:1", "all:1"}, nil); !v.Editable || !slices.Equal(v.Hosts, []string{"0.0.0.0"}) {
		t.Fatalf("%+v", v)
	}
	for _, specs := range [][]string{{"127.0.0.1:1", "127.0.0.1:2"}, {"demo.lan:1"}, {"0.0.0.0:1", "[fd00::5]:1"}} {
		if listenReply(specs, nil).Editable {
			t.Errorf("%v is editable", specs)
		}
	}
}

func TestListenRequest(t *testing.T) {
	for _, c := range []struct {
		port    int
		hosts   []string
		want    []string
		exposed bool
	}{
		{9000, nil, []string{"127.0.0.1:9000"}, false},
		{9000, []string{"lan", "lan", "100.64.0.7", "fd00::5"}, []string{"127.0.0.1:9000", "lan:9000", "100.64.0.7:9000", "[fd00::5]:9000"}, false},
		{9000, []string{"lan", "0.0.0.0", "fd00::5"}, []string{"0.0.0.0:9000", "[fd00::5]:9000"}, true},
		{9000, []string{"::", "0.0.0.0", "lan"}, []string{"[::]:9000"}, true},
		{9000, []string{"203.0.113.5"}, []string{"127.0.0.1:9000", "203.0.113.5:9000"}, true},
		{0, nil, nil, false},
		{65536, nil, nil, false},
		{9000, []string{"demo.lan"}, nil, false},
		{9000, []string{"fe80::1"}, nil, false},
	} {
		got, exposed, err := hostListenRequest{Port: c.port, Hosts: c.hosts}.specs(i18n.EN)
		if (err != nil) != (c.want == nil) || !slices.Equal(got, c.want) || exposed != c.exposed {
			t.Errorf("%d %v: %v %t %v", c.port, c.hosts, got, exposed, err)
		}
	}
}

func TestSaveListen(t *testing.T) {
	clearProxyEnv(t)
	s, ts, _ := setup(t, nil)
	store := &fakeSettings{saved: SavedHostSettings{Revision: "r1", Listen: []string{"127.0.0.1:8787"}}}
	s.cfg.HostSettings = store
	put := func(port int, confirm bool, hosts ...string) (int, map[string]any) {
		code, b := request(t, ts, "PUT", "/api/host-settings", map[string]any{"revision": "r1", "listen": map[string]any{"port": port, "hosts": hosts, "confirmExposure": confirm}}, testToken)
		var v map[string]any
		if err := json.Unmarshal(b, &v); err != nil {
			t.Fatal(err)
		}
		return code, v
	}
	if code, v := put(9000, false, "0.0.0.0"); code != 400 || v["code"] != "confirm-exposure" || len(store.changes) != 0 {
		t.Fatal(code, v)
	}
	if code, v := put(9000, true, "0.0.0.0"); code != 200 || !slices.Equal(*store.changes[0].Listen, []string{"0.0.0.0:9000"}) {
		t.Fatal(code, v)
	}
	store.fail = &ListenError{Err: errors.New("in use")}
	if code, v := put(9001, false); code != 409 {
		t.Fatal(code, v)
	}
}
