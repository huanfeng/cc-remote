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

// The terminal capability and the terminal form describe the same fact; they
// must not drift apart, and every engine has a managed form.
func TestFormsMatchCapabilities(t *testing.T) {
	for _, e := range All() {
		if !HasForm(e.ID, Managed) {
			t.Errorf("%s has no managed form", e.ID)
		}
		if HasForm(e.ID, Terminal) != e.Caps.Terminal {
			t.Errorf("%s: terminal form %v but capability %v", e.ID, HasForm(e.ID, Terminal), e.Caps.Terminal)
		}
		seen := map[Form]bool{}
		for _, f := range e.Forms {
			if seen[f.Form] || f.Channel == "" {
				t.Errorf("%s: bad form %+v", e.ID, f)
			}
			seen[f.Form] = true
		}
	}
	// A caller cannot change the registry through the copy it gets.
	all := All()
	all[0].Forms[0].Verified = false
	if !All()[0].Forms[0].Verified {
		t.Fatal("All() exposes the registry's own slices")
	}
}
