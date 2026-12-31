package store

import (
	"path/filepath"
	"testing"
)

func TestForkMessages(t *testing.T) {
	st, err := Open(filepath.Join(t.TempDir(), "fork.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	x, err := st.Create("session", t.TempDir(), ID(), false)
	if err != nil {
		t.Fatal(err)
	}
	for _, kind := range []string{"user", "tool", "tool_result", "assistant", "compact"} {
		if _, err := st.Append(x.ID, kind, kind, nil); err != nil {
			t.Fatal(err)
		}
	}
	out, over, err := st.ForkMessages(x.ID, 5)
	if err != nil || over || len(out) != 3 || out[0].Kind != "user" || out[1].Kind != "assistant" || out[2].Kind != "compact" {
		t.Fatalf("messages: %+v over=%v err=%v", out, over, err)
	}
	if out, over, err = st.ForkMessages(x.ID, 4); err != nil || !over || out != nil {
		t.Fatalf("over limit: %+v over=%v err=%v", out, over, err)
	}
}
