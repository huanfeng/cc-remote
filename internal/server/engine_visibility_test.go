package server

import (
	"encoding/json"
	"net/http"
	"slices"
	"testing"
)

func TestEngineVisibility(t *testing.T) {
	_, ts, _ := setup(t, noRun)
	const path = "/api/settings/engines"
	check := func(want ...string) {
		t.Helper()
		_, b := request(t, ts, http.MethodGet, "/api/info", nil, testToken)
		var info struct {
			Hidden   []string `json:"hiddenEngines"`
			Features []string `json:"features"`
		}
		if json.Unmarshal(b, &info) != nil || info.Hidden == nil || !slices.Equal(info.Hidden, want) || !slices.Contains(info.Features, "engine-visibility") {
			t.Fatalf("info %s, want hidden %v", b, want)
		}
	}
	check()
	if code, _ := request(t, ts, http.MethodPut, path, map[string]any{"engine": "codex", "hidden": true}, ""); code != 401 {
		t.Fatalf("unauthenticated: %d", code)
	}
	for _, bad := range []any{map[string]any{"engine": "other", "hidden": true}, map[string]any{"engine": "codex"}} {
		if code, _ := request(t, ts, http.MethodPut, path, bad, testToken); code != 400 {
			t.Fatalf("accepted %v: %d", bad, code)
		}
	}
	check()
	set := func(id string, hidden bool) {
		t.Helper()
		if code, b := request(t, ts, http.MethodPut, path, map[string]any{"engine": id, "hidden": hidden}, testToken); code != 200 {
			t.Fatalf("%s: %d %s", id, code, b)
		}
	}
	set("codex", true)
	set("agy", true)
	check("codex", "agy")
	set("codex", false)
	check("agy")
}
