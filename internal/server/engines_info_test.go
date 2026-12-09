package server

import (
	"encoding/json"
	"testing"
)

// /api/info tells pages which engines the host has and what each can do, so
// they branch on capabilities rather than engine names.
func TestInfoDeclaresEngineCapabilities(t *testing.T) {
	_, ts, _ := setup(t, nil)
	_, b := request(t, ts, "GET", "/api/info", nil, testToken)
	var info struct {
		Providers []string `json:"providers"`
		Engines   []struct {
			ID           string          `json:"id"`
			Name         string          `json:"name"`
			Capabilities map[string]bool `json:"capabilities"`
		} `json:"engines"`
	}
	if err := json.Unmarshal(b, &info); err != nil {
		t.Fatal(err)
	}
	if len(info.Engines) != len(info.Providers) || len(info.Engines) < 2 {
		t.Fatalf("providers %v engines %+v", info.Providers, info.Engines)
	}
	for i, e := range info.Engines {
		if e.ID != info.Providers[i] || e.Name == "" || len(e.Capabilities) == 0 {
			t.Fatalf("engine %d: %+v", i, e)
		}
		if e.ID == "codex" && !e.Capabilities["steer"] {
			t.Fatal("codex should declare steer")
		}
		if e.ID == "claude" && e.Capabilities["steer"] {
			t.Fatal("claude must not declare steer")
		}
	}
}
