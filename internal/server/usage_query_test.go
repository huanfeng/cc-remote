package server

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"

	"cc-remote/internal/claude"
	"cc-remote/internal/codex"
)

func TestUsageQueryPace(t *testing.T) {
	for _, x := range []struct {
		q             usageQuery
		interval, gap int
	}{
		{usageQuery{Hosts: 1}, 10, 1},
		{usageQuery{Hosts: 2}, 20, 2},
		{usageQuery{Hosts: 4}, 60, 5},
		{usageQuery{Hosts: 30}, 60, 30},
		{usageQuery{Hosts: 3, IntervalMinutes: 10}, 10, 3},
		{usageQuery{Hosts: 1, IntervalMinutes: 10, MinGapMinutes: 30}, 10, 10},
	} {
		if p := x.q.pace(); p.IntervalMinutes != x.interval || p.MinGapMinutes != x.gap {
			t.Errorf("%+v: %+v", x.q, p)
		}
	}
}

func TestUsageQuerySettings(t *testing.T) {
	s, ts, _ := setup(t, nil)
	s.cfg.DataDir = t.TempDir()
	file := filepath.Join(s.cfg.DataDir, "usage-monitor.json")
	if err := os.WriteFile(file, []byte(`{"intervalMinutes":30}`), 0600); err != nil {
		t.Fatal(err)
	}
	put := func(body map[string]any) (int, monitorReply) {
		code, b := request(t, ts, "PUT", "/api/usage/monitor/settings", body, testToken)
		var v monitorReply
		_ = json.Unmarshal(b, &v)
		return code, v
	}
	// An earlier choice of 30 minutes stays a choice.
	if q := s.usageQuery(); q != (usageQuery{Hosts: 1, IntervalMinutes: 30}) {
		t.Fatal(q)
	}
	code, v := put(map[string]any{"hosts": 3, "intervalMinutes": 0})
	if code != 200 || v.IntervalMinutes != 30 || v.MinGapMinutes != 3 || v.Query.Hosts != 3 || v.Recommended.MinGapMinutes != 3 {
		t.Fatal(code, v)
	}
	if code, v = put(map[string]any{"intervalMinutes": 60}); code != 200 || v.IntervalMinutes != 60 || v.Query.Hosts != 3 {
		t.Fatal(code, v)
	}
	for _, bad := range []map[string]any{{}, {"hosts": 0}, {"hosts": 31}, {"intervalMinutes": 7}, {"minGapMinutes": -1}} {
		if code, _ = put(bad); code != 400 {
			t.Fatal(bad, code)
		}
	}
	// An older host accepts only 10 or 30 in this file.
	var saved struct{ IntervalMinutes int }
	data, _ := os.ReadFile(file)
	if json.Unmarshal(data, &saved) != nil || saved.IntervalMinutes != 30 {
		t.Fatal(string(data))
	}
	s.monitor.loaded = false
	if q := s.usageQuery(); q != (usageQuery{Hosts: 3, IntervalMinutes: 60}) {
		t.Fatal(q)
	}
}

func TestUsageViewsOfOneTokenShareAQuery(t *testing.T) {
	clearProviderEnv(t)
	s, _, _ := setup(t, nil)
	s.cfg.DataDir = t.TempDir()
	calls, status := 0, 200
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls++
		if status == 429 {
			w.Header().Set("Retry-After", "7200")
			w.WriteHeader(429)
			return
		}
		_, _ = w.Write([]byte(`{"five_hour":{"utilization":12}}`))
	}))
	defer ts.Close()
	oldURL, oldMessages := claude.UsageURL, claude.MessagesURL
	claude.UsageURL, claude.MessagesURL = ts.URL, ts.URL
	defer func() { claude.UsageURL, claude.MessagesURL = oldURL, oldMessages }()

	token := claude.OAuthToken{AccessToken: "fixture-key-not-real"}
	page, monitor := &usageCache{}, &usageCache{}
	a := s.readUsageOf("page", page, token, s.usageGap())
	b := s.readUsageOf("monitor", monitor, token, s.usageGap())
	if calls != 1 || a.Usage == nil || b.Usage == nil || !a.FetchedAt.Equal(*b.FetchedAt) {
		t.Fatal(calls, a, b)
	}
	if rows, err := s.usageSamples("monitor", time.Now().Add(-time.Hour)); err != nil || len(rows) != 1 {
		t.Fatal("shared reading missing from the history", rows, err)
	}
	// With three hosts a reading two minutes old is still good enough.
	s.monitor.state.Query.Hosts = 3
	r := s.usageReadings.get(page.tokenKey, time.Now())
	old := time.Now().Add(-2 * time.Minute)
	page.fetchedAt, monitor.fetchedAt, r.fetchedAt = old, old, old
	if s.readUsageOf("page", page, token, s.usageGap()); calls != 1 {
		t.Fatal(calls)
	}
	// A 429 holds every view off for as long as the service asks.
	status = 429
	old = time.Now().Add(-4 * time.Minute)
	page.fetchedAt, monitor.fetchedAt, r.fetchedAt = old, old, old
	a = s.readUsageOf("page", page, token, s.usageGap())
	refused := calls
	b = s.readUsageOf("monitor", monitor, token, s.usageGap())
	if a.Error != "rate-limited" || b.Error != "rate-limited" || a.Usage == nil || calls != refused || time.Until(monitor.retryAt) < 119*time.Minute {
		t.Fatal(calls, refused, a, b, monitor.retryAt)
	}
	// Another login is not held off by it.
	status = 200
	if v := s.readUsageOf("other", &usageCache{}, claude.OAuthToken{AccessToken: "fixture-other-not-real"}, s.usageGap()); v.Error != "" || calls != refused+1 {
		t.Fatal(calls, v)
	}
}

func TestUsageHeadersStandInWithoutAskingAgain(t *testing.T) {
	clearProviderEnv(t)
	s, _, _ := setup(t, nil)
	usage, probes := 0, 0
	mux := http.NewServeMux()
	mux.HandleFunc("/usage", func(w http.ResponseWriter, r *http.Request) { usage++; w.WriteHeader(429) })
	mux.HandleFunc("/messages", func(w http.ResponseWriter, r *http.Request) {
		probes++
		w.Header().Set("anthropic-ratelimit-unified-5h-utilization", "0.5")
	})
	ts := httptest.NewServer(mux)
	defer ts.Close()
	oldURL, oldMessages := claude.UsageURL, claude.MessagesURL
	claude.UsageURL, claude.MessagesURL = ts.URL+"/usage", ts.URL+"/messages"
	defer func() { claude.UsageURL, claude.MessagesURL = oldURL, oldMessages }()
	c, token := &usageCache{}, claude.OAuthToken{AccessToken: "fixture-key-not-real"}
	for range 2 {
		if v := s.readUsageOf("x", c, token, 0); v.Stale || v.Usage == nil || v.Usage.FiveHour.Percent != 50 {
			t.Fatalf("%+v", v)
		}
	}
	if usage != 1 || probes != 1 {
		t.Fatal(usage, probes)
	}
}

func TestCodexUsageSharedAcrossFolders(t *testing.T) {
	s, _, _ := setup(t, nil)
	calls := 0
	s.codexUsageCache.fetch = func(context.Context, claude.Options) (codex.SubscriptionUsage, error) {
		calls++
		return codex.SubscriptionUsage{Available: true}, nil
	}
	for range 2 {
		for _, o := range []claude.Options{{ConfigDir: "a", Cwd: "x"}, {ConfigDir: "a", Cwd: "y"}, {ConfigDir: "b", Cwd: "x"}} {
			s.readCodexUsage(context.Background(), o)
		}
	}
	if calls != 2 {
		t.Fatal(calls)
	}
}
