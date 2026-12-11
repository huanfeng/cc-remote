package server

import (
	"testing"
	"time"

	"cc-remote/internal/codex"
	"cc-remote/internal/store"
)

func TestDecorateCodexTerminal(t *testing.T) {
	x := store.Session{Status: "completed"}
	decorateCodexTerminal(&x, &codex.NativeLive{Running: true, Model: "m", Effort: "low", ContextTokens: 50, ContextSize: 200})
	if x.Status != "running" || x.Live == nil || x.Live.ContextPercent != 25 || x.Live.Model != "m" {
		t.Fatalf("running terminal: %+v live %+v", x, x.Live)
	}
	decorateCodexTerminal(&x, &codex.NativeLive{})
	if x.Status != "completed" {
		t.Fatalf("an idle terminal must not stay running: %q", x.Status)
	}
	y := store.Session{Status: "interrupted"}
	decorateCodexTerminal(&y, nil)
	if y.Status != "interrupted" || y.Live != nil {
		t.Fatalf("no rollout data must leave the session alone: %+v", y)
	}
}

func TestPruneCodexSending(t *testing.T) {
	now := time.Now()
	ts := &terminalSession{codexLive: &codex.NativeLive{TurnID: "t1"}, queued: []terminalQueued{
		{text: "fresh", dispatchedAt: now, turnAtSend: "t0"},                         // new turn, but too soon to trust the rollout
		{text: "taken", dispatchedAt: now.Add(-5 * time.Second), turnAtSend: "t0"},   // the TUI started a turn for it
		{text: "waiting", dispatchedAt: now.Add(-5 * time.Second), turnAtSend: "t1"}, // still the same turn
		{text: "stale", dispatchedAt: now.Add(-time.Minute), turnAtSend: "t1"},
	}}
	ts.pruneCodexSendingLocked()
	var got []string
	for _, q := range ts.queued {
		got = append(got, q.text)
	}
	if len(got) != 2 || got[0] != "fresh" || got[1] != "waiting" {
		t.Fatalf("kept %v, want [fresh waiting]", got)
	}
}
