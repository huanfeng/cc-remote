package server

import (
	"encoding/json"
	"net/http"
	"testing"

	"cc-remote/internal/store"
)

func TestImageStorageSettings(t *testing.T) {
	_, ts, _ := setup(t, noRun)
	const path = "/api/settings/images"
	for _, c := range []struct{ method, path string }{{http.MethodGet, path}, {http.MethodPut, path}, {http.MethodPost, path + "/clean"}} {
		if code, _ := request(t, ts, c.method, c.path, map[string]int{}, ""); code != 401 {
			t.Fatalf("unauthenticated %s %s: %d", c.method, c.path, code)
		}
	}
	for _, invalid := range []any{map[string]int{}, map[string]int{"olderThanDays": -1}} {
		if code, _ := request(t, ts, http.MethodPost, path+"/clean", invalid, testToken); code != 400 {
			t.Fatalf("cleaned with %+v: %d", invalid, code)
		}
	}
	if code, _ := request(t, ts, http.MethodPut, path, map[string]int{"limitMiB": store.MinImageLimitMiB - 1}, testToken); code != 400 {
		t.Fatalf("accepted a limit below the minimum: %d", code)
	}
	if code, body := request(t, ts, http.MethodPut, path, map[string]int{"limitMiB": 512}, testToken); code != 200 {
		t.Fatalf("set limit: %d %s", code, body)
	}
	code, body := request(t, ts, http.MethodPost, path+"/clean", map[string]int{"olderThanDays": 0}, testToken)
	var got imageStorageSetting
	if code != 200 || json.Unmarshal(body, &got) != nil || got.LimitMiB != 512 || got.Count != 0 {
		t.Fatalf("clean: %d %s", code, body)
	}
}
