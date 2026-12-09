package engine

import (
	"encoding/json"
	"strings"
	"testing"
)

func TestRegistry(t *testing.T) {
	if !Valid(Claude) || !Valid(Codex) || Valid("") || Valid("agy-typo") {
		t.Fatal("Valid() does not match the registry")
	}
	if Name(Codex) != "Codex" || Name(Claude) != "Claude Code" || Name("unknown") != "Claude Code" {
		t.Fatal("unexpected display names")
	}
	if !Caps(Codex).Steer || Caps(Claude).Steer || Caps("unknown").Fork {
		t.Fatal("unexpected capabilities")
	}
	seen := map[ID]bool{}
	for _, e := range All() {
		if e.ID == "" || e.Name == "" || seen[e.ID] {
			t.Fatalf("bad or duplicate entry %+v", e)
		}
		seen[e.ID] = true
	}
	if ids := IDs(); len(ids) != len(All()) || ids[0] != Claude {
		t.Fatalf("IDs() = %v", ids)
	}
}

func TestInfoJSON(t *testing.T) {
	b, err := json.Marshal(All()[1])
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{`"id":"codex"`, `"name":"Codex"`, `"steer":true`, `"sendNow":false`, `"capabilities"`} {
		if !strings.Contains(string(b), want) {
			t.Fatalf("%s missing from %s", want, b)
		}
	}
}
