package asr

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestPolishCallsChatCompletions(t *testing.T) {
	var got struct {
		Model    string `json:"model"`
		Messages []struct{ Role, Content string }
		Thinking any `json:"thinking"`
	}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/chat/completions" || r.Header.Get("Authorization") != "Bearer fixture-key-not-real" {
			http.Error(w, `{"error":{"message":"bad path or key"}}`, http.StatusUnauthorized)
			return
		}
		_ = json.NewDecoder(r.Body).Decode(&got)
		_, _ = w.Write([]byte(`{"choices":[{"message":{"content":"<think>hm</think>\n<text>打开 Claude Code。</text>"}}]}`))
	}))
	defer srv.Close()

	cfg := PolishConfig{BaseURL: srv.URL + "/v1/", Model: "m", APIKey: " fixture-key-not-real "}
	out, err := Polish(context.Background(), srv.Client(), cfg, "打开cloud code", "Claude Code")
	if err != nil {
		t.Fatal(err)
	}
	if out != "打开 Claude Code。" {
		t.Fatalf("out %q", out)
	}
	if got.Model != "m" || len(got.Messages) != 2 || !strings.Contains(got.Messages[0].Content, "术语表：Claude Code") || !strings.Contains(got.Messages[1].Content, "打开cloud code") {
		t.Fatalf("request %+v", got)
	}
	if got.Thinking != nil {
		t.Fatal("thinking sent to a non-GLM provider")
	}

	cfg.APIKey = "wrong"
	if _, err := Polish(context.Background(), srv.Client(), cfg, "x", ""); err == nil || !strings.Contains(err.Error(), "bad path or key") {
		t.Fatalf("error %v", err)
	}
}

func TestPolishConfigEndpoint(t *testing.T) {
	for in, want := range map[string]string{
		"https://api.deepseek.com":                "https://api.deepseek.com/chat/completions",
		"https://open.bigmodel.cn/api/paas/v4/":   "https://open.bigmodel.cn/api/paas/v4/chat/completions",
		"https://example.com/v1/chat/completions": "https://example.com/v1/chat/completions",
	} {
		if got := (PolishConfig{BaseURL: in}).Endpoint(); got != want {
			t.Errorf("%s → %s", in, got)
		}
	}
}
