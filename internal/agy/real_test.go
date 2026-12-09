package agy

import (
	"os"
	"strings"
	"testing"

	"cc-remote/internal/engine"
)

// Runs against the installed agy and the real model. Opt in with
// CC_REMOTE_REAL_AGY=1; it spends a little quota.
func TestRealAgy(t *testing.T) {
	if os.Getenv("CC_REMOTE_REAL_AGY") != "1" {
		t.Skip("set CC_REMOTE_REAL_AGY=1 to run against the installed agy")
	}
	t.Setenv("AGY_FAKE", "")
	p, r, _ := start(t, func(o *engine.Options) { o.Executable = "agy"; o.Model = "gemini-4-neon-low" })
	if err := r.turn(t, p, "回复两个字：好的。不要调用任何工具"); err != nil {
		t.Fatal(err)
	}
	a := r.find("assistant")
	if len(a) == 0 || !strings.Contains(a[0].Text, "好的") {
		t.Fatalf("events %s", r.kinds())
	}
	if err := r.turn(t, p, "记住数字 4417，只回复收到"); err != nil {
		t.Fatal(err)
	}
	p.Close()
	// Resume the same session in a new process.
	sid := ""
	for _, e := range r.find("session") {
		if i := strings.Index(string(e.Payload), `"session_id":"`); i >= 0 {
			sid = strings.SplitN(string(e.Payload)[i+14:], `"`, 2)[0]
		}
	}
	if sid == "" {
		t.Fatal("no session id")
	}
	cwd := p.options.Cwd
	p2, r2, _ := start(t, func(o *engine.Options) { o.Executable, o.Cwd, o.Resume, o.SessionID = "agy", cwd, true, sid })
	if err := r2.turn(t, p2, "我让你记住的数字是多少？只回复数字"); err != nil {
		t.Fatal(err)
	}
	if got := r2.find("assistant"); len(got) == 0 || !strings.Contains(got[len(got)-1].Text, "4417") {
		t.Fatalf("resume lost context: %v", got)
	}
	for _, e := range r2.find("assistant_delta") {
		if strings.Contains(e.Text, "好的") {
			t.Fatal("history replay leaked into new events")
		}
	}
}
