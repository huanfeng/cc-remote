package server

import (
	"context"
	"encoding/json"
	"errors"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"cc-remote/internal/agy"
	"cc-remote/internal/claude"
	"cc-remote/internal/engine"
	"cc-remote/internal/store"
)

func createAgySession(t *testing.T, ts *httptest.Server) store.Session {
	t.Helper()
	code, body := request(t, ts, "POST", "/api/sessions", map[string]any{"provider": "agy", "cwd": t.TempDir()}, testToken)
	if code != 201 {
		t.Fatalf("create agy: %d %s", code, body)
	}
	var x store.Session
	if err := json.Unmarshal(body, &x); err != nil {
		t.Fatal(err)
	}
	return x
}

// An agy session runs on its own starter and options, reports its native
// session id like Codex does, and keeps its events.
func TestAgySessionRunsAndRecordsNativeID(t *testing.T) {
	s, ts, st := setup(t, nil)
	s.cfg.AgyExecutable = "agy-fixture"
	var p *fakeProc
	var opts claude.Options
	s.cfg.StartAgyProcess = func(o claude.Options, h claude.ProcessHooks) (engine.Process, error) {
		opts = o
		p = &fakeProc{hooks: h, done: make(chan struct{})}
		return p, nil
	}
	x := createAgySession(t, ts)
	if x.Provider != "agy" {
		t.Fatalf("provider %q", x.Provider)
	}
	if code, b := request(t, ts, "POST", "/api/sessions/"+x.ID+"/messages", map[string]string{"text": "hello"}, testToken); code != 202 {
		t.Fatalf("send %d %s", code, b)
	}
	await(t, func() bool {
		s.mu.Lock()
		defer s.mu.Unlock()
		return s.procs[x.ID] != nil && s.procs[x.ID].proc != nil
	})
	if opts.Executable != "agy-fixture" || opts.Provider != "agy" {
		t.Fatalf("options %+v", opts)
	}
	_ = p.hooks.Event(claude.Event{Kind: "session", Payload: json.RawMessage(`{"session_id":"agy-native-1","provider":"agy","model":"gemini-4-neon","effort":"high","permissionMode":"default"}`)})
	p.replay("hello")
	p.output("assistant")
	p.result(nil)
	await(t, func() bool { got, _ := st.Get(x.ID); return got.ClaudeSessionID == "agy-native-1" && got.Resume })
	// A session event of another engine must not overwrite the native id.
	_ = p.hooks.Event(claude.Event{Kind: "session", Payload: json.RawMessage(`{"session_id":"other","provider":"codex"}`)})
	if got, _ := st.Get(x.ID); got.ClaudeSessionID != "agy-native-1" {
		t.Fatalf("native id overwritten: %q", got.ClaudeSessionID)
	}
	await(t, func() bool { s.mu.Lock(); defer s.mu.Unlock(); return s.procs[x.ID].run == nil })
	events, _ := st.Events(x.ID, 0)
	var kinds []string
	for _, e := range events {
		kinds = append(kinds, e.Kind)
	}
	if !strings.Contains(strings.Join(kinds, ","), "user") || !strings.Contains(strings.Join(kinds, ","), "assistant") {
		t.Fatalf("events %v", kinds)
	}
}

func TestAgyRefusesWhatItCannotDo(t *testing.T) {
	s, ts, _ := setup(t, nil)
	s.cfg.DataDir = t.TempDir()
	for name, body := range map[string]map[string]any{
		"terminal":    {"provider": "agy", "mode": "terminal", "cwd": t.TempDir()},
		"resume":      {"provider": "agy", "resume": "some-native-id", "cwd": t.TempDir()},
		"claude args": {"provider": "agy", "claudeArgs": []string{"--verbose"}, "cwd": t.TempDir()},
		"bad mode":    {"provider": "agy", "permissionMode": "bypassPermissions", "cwd": t.TempDir()},
	} {
		if code, b := request(t, ts, "POST", "/api/sessions", body, testToken); code != 400 {
			t.Errorf("%s: %d %s", name, code, b)
		}
	}
	x := createAgySession(t, ts)
	for _, path := range []string{"/api/native?provider=agy", "/api/sessions/" + x.ID + "/fork"} {
		code, _ := request(t, ts, "GET", path, nil, testToken)
		if code < 400 {
			t.Errorf("%s was accepted (%d)", path, code)
		}
	}
	// Control: the same request is fine for an engine that has suppliers.
	if code, b := request(t, ts, "PUT", "/api/profiles/default", map[string]any{"app": "codex", "profileId": "@native"}, testToken); code != 200 {
		t.Fatalf("control request failed, the next check proves nothing: %d %s", code, b)
	}
	if code, b := request(t, ts, "PUT", "/api/profiles/default", map[string]any{"app": "agy", "profileId": "@native"}, testToken); code != 400 {
		t.Errorf("suppliers are not offered for agy: %d %s", code, b)
	}
}

func TestInfoListsAgy(t *testing.T) {
	_, ts, _ := setup(t, nil)
	_, b := request(t, ts, "GET", "/api/info", nil, testToken)
	var info struct {
		Providers    []string `json:"providers"`
		AgyAvailable *bool    `json:"agyAvailable"`
	}
	if json.Unmarshal(b, &info) != nil || !strings.Contains(strings.Join(info.Providers, ","), "agy") || info.AgyAvailable == nil {
		t.Fatalf("info %s", b)
	}
}

func TestAgyUsageIsCachedAndKeptWhenARefreshFails(t *testing.T) {
	s, ts, _ := setup(t, nil)
	calls := 0
	var fail bool
	s.agyUsageCache.fetch = func(context.Context, string) (agy.Usage, error) {
		calls++
		if fail {
			return agy.Usage{}, errors.New("offline")
		}
		return agy.Usage{Available: true, Provider: "agy", Usage: &agy.UsageWindows{Windows: []agy.QuotaWindow{{Name: "Gemini", Percent: 25, WindowMinutes: 300}}}}, nil
	}
	read := func() agyUsageReply {
		t.Helper()
		code, b := request(t, ts, "GET", "/api/usage?provider=agy", nil, testToken)
		var r agyUsageReply
		if code != 200 || json.Unmarshal(b, &r) != nil {
			t.Fatalf("usage %d %s", code, b)
		}
		return r
	}
	first := read()
	if !first.Available || first.Usage.Usage.Windows[0].Percent != 25 || first.FetchedAt == nil || first.Stale {
		t.Fatalf("first %+v", first)
	}
	read()
	if calls != 1 {
		t.Fatalf("agy ran %d times for two reads within the freshness window", calls)
	}
	s.agyUsageCache.mu.Lock()
	s.agyUsageCache.retryAt = time.Time{}
	s.agyUsageCache.mu.Unlock()
	fail = true
	stale := read()
	if !stale.Stale || stale.Error == "" || stale.Usage.Usage == nil || stale.Usage.Usage.Windows[0].Percent != 25 {
		t.Fatalf("a failed refresh must keep the last numbers, marked stale: %+v", stale)
	}
}
