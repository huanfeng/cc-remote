package server

import (
	"encoding/json"
	"net/url"
	"os"
	"testing"

	"cc-remote/internal/claude"
	"cc-remote/internal/engine"
)

func TestAgyEngineHasNativeHistory(t *testing.T) {
	if !engine.Caps(engine.Agy).NativeHistory || engine.Caps(engine.Agy).Fork {
		t.Fatalf("agy caps %+v", engine.Caps(engine.Agy))
	}
}

// Against the real agy: its stored conversations are listed and read through
// the same native endpoints as the other engines, and the ones it cannot do
// (branching, searching its records) are refused.
func TestRealAgyNativeHistory(t *testing.T) {
	if os.Getenv("CC_REMOTE_REAL_AGY") != "1" {
		t.Skip("set CC_REMOTE_REAL_AGY=1 to run against the real agy")
	}
	_, ts, _ := setup(t, nil)
	code, body := request(t, ts, "GET", "/api/native/sessions?provider=agy", nil, testToken)
	if code != 200 {
		t.Fatalf("list %d %s", code, body)
	}
	var list []claude.NativeSession
	if err := json.Unmarshal(body, &list); err != nil {
		t.Fatal(err)
	}
	if len(list) == 0 {
		t.Skip("this host has no agy conversations")
	}
	if list[0].Provider != "agy" || list[0].ID == "" || list[0].Title == "" {
		t.Fatalf("first item %+v", list[0])
	}
	code, body = request(t, ts, "GET", "/api/native/sessions/"+url.PathEscape(list[0].ID)+"?provider=agy&tail=50", nil, testToken)
	if code != 200 {
		t.Fatalf("get %d %s", code, body)
	}
	var got struct {
		Events []struct{ Kind string } `json:"events"`
	}
	if err := json.Unmarshal(body, &got); err != nil || len(got.Events) == 0 || got.Events[0].Kind != "user" {
		t.Fatalf("events %s (%v)", body, err)
	}
	if code, _ = request(t, ts, "POST", "/api/native/sessions/"+url.PathEscape(list[0].ID)+"/fork?provider=agy", map[string]any{}, testToken); code != 400 {
		t.Fatalf("fork %d", code)
	}
	if code, _ = request(t, ts, "GET", "/api/search/messages?q=a&native=agy&sessionId="+url.QueryEscape(list[0].ID), nil, testToken); code != 400 {
		t.Fatalf("search %d", code)
	}
}
