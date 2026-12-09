package server

import (
	"context"
	"errors"
	"testing"

	"cc-remote/internal/claude"
	"cc-remote/internal/engine"
)

func startTitled(t *testing.T, gen TitleGenerator) (*Server, *fakeProc, string, func() string) {
	t.Helper()
	s, ts, st := setup(t, nil)
	s.cfg.TitleGenerator = gen
	var p *fakeProc
	s.startProcess = func(o claude.Options, h claude.ProcessHooks) (engine.Process, error) {
		p = &fakeProc{hooks: h, done: make(chan struct{})}
		return p, nil
	}
	x := createSession(t, ts)
	if code, b := request(t, ts, "POST", "/api/sessions/"+x.ID+"/messages", map[string]string{"text": "帮我排查登录失败"}, testToken); code != 202 {
		t.Fatalf("send %d %s", code, b)
	}
	await(t, func() bool { s.mu.Lock(); defer s.mu.Unlock(); return s.procs[x.ID] != nil && s.procs[x.ID].proc != nil })
	title := func() string { got, _ := st.Get(x.ID); return got.Title }
	return s, p, x.ID, title
}

func finishTurn(p *fakeProc) {
	p.replay("帮我排查登录失败")
	p.output("assistant")
	_ = p.hooks.Event(claude.Event{Kind: "result"})
	p.result(nil)
}

func TestManagedClaudeSessionGetsGeneratedTitle(t *testing.T) {
	var gotUser string
	_, p, _, title := startTitled(t, func(_ context.Context, _ claude.Options, user, _ string) (string, error) {
		gotUser = user
		return "登录失败排查", nil
	})
	finishTurn(p)
	await(t, func() bool { return title() == "登录失败排查" })
	if gotUser != "帮我排查登录失败" {
		t.Fatalf("generator saw %q", gotUser)
	}
}

func TestTitleFallsBackToFirstMessageWhenGenerationFails(t *testing.T) {
	_, p, _, title := startTitled(t, func(context.Context, claude.Options, string, string) (string, error) {
		return "", errors.New("no model")
	})
	finishTurn(p)
	await(t, func() bool { return title() == "帮我排查登录失败" })
}

func TestEngineTitleEventRespectsManualTitle(t *testing.T) {
	s, p, id, title := startTitled(t, func(context.Context, claude.Options, string, string) (string, error) {
		return "", errors.New("unused")
	})
	_ = p.hooks.Event(claude.Event{Kind: "title", Text: "Engine title"})
	if title() != "Engine title" {
		t.Fatalf("title %q", title())
	}
	x, _ := s.store.Get(id)
	if err := s.store.UpdateSessionSettings(x, ptr("Mine"), nil, nil); err != nil {
		t.Fatal(err)
	}
	_ = p.hooks.Event(claude.Event{Kind: "title", Text: "Later engine title"})
	if title() != "Mine" {
		t.Fatalf("manual title overwritten: %q", title())
	}
}

func ptr[T any](v T) *T { return &v }

func TestManagedSessionIsWarmWhileItsProcessLives(t *testing.T) {
	s, _, id, _ := startTitled(t, func(context.Context, claude.Options, string, string) (string, error) {
		return "", errors.New("unused")
	})
	x, _ := s.store.Get(id)
	s.mu.Lock()
	s.decorate(&x)
	s.mu.Unlock()
	if !x.Warm {
		t.Fatal("a managed session with a live process should be warm")
	}
	y, _ := s.store.Get(id)
	s.mu.Lock()
	rt := s.procs[id]
	proc := rt.proc
	rt.proc = nil // still starting, or gone
	s.decorate(&y)
	rt.proc = proc
	s.mu.Unlock()
	if y.Warm {
		t.Fatal("no process, not warm")
	}
}
