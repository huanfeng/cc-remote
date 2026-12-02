package claude

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
)

func TestSupportsNativeRevertVersion(t *testing.T) {
	for version, want := range map[string]bool{
		"":                          false,
		"2.1.328 (Claude Code)":     false,
		"2.1.329 (Claude Code)\r\n": true,
		"2.1.332":                   true,
		"2.2.0":                     true,
		"3.0.0":                     true,
		"2.1.329-alpha.1":           false,
		"2.0.999":                   false,
	} {
		if got := SupportsNativeRevertVersion(version); got != want {
			t.Errorf("SupportsNativeRevertVersion(%q) = %v, want %v", version, got, want)
		}
	}
}

func TestClaudeRevertReply(t *testing.T) {
	tests := []struct {
		name, response string
		want           error
	}{
		{"success", `"subtype":"success","response":{"rewound":true,"targetMessageUuid":"intended"}`, nil},
		{"stale", `"subtype":"success","response":{"rewound":false,"reason":"unseen_later_turn"}`, ErrNativeRevertStale},
		{"queued", `"subtype":"success","response":{"rewound":false,"reason":"commands_queued"}`, ErrNativeRevertStale},
		{"not found", `"subtype":"success","response":{"rewound":false,"reason":"target_not_found"}`, ErrNativeRevertUnsupported},
		{"unsupported", `"subtype":"error","error":"Unsupported control request"`, ErrNativeRevertUnsupported},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			out := `{"type":"control_response","response":{"request_id":"other","subtype":"error"}}` + "\n" +
				`{"type":"control_response","response":{"request_id":"request",` + tc.response + "}}\n"
			reply, err := readClaudeRevertReply(strings.NewReader(out), "request")
			if err != nil {
				t.Fatal(err)
			}
			if err := reply.revertError("intended"); !errors.Is(err, tc.want) {
				t.Fatalf("got %v, want %v", err, tc.want)
			}
			if _, err := readClaudeRevertReply(strings.NewReader(out), "missing"); err == nil {
				t.Fatal("missing acknowledgement accepted")
			}
		})
	}
}

const (
	testClaudeRevertFirst    = "10000000-2222-4333-8444-555555555556"
	testClaudeRevertReplyID  = "20000000-2222-4333-8444-555555555557"
	testClaudeRevertExtra    = "30000000-2222-4333-8444-555555555560"
	testClaudeRevertMiddle   = "40000000-2222-4333-8444-555555555558"
	testClaudeRevertAnswer   = "50000000-2222-4333-8444-555555555561"
	testClaudeRevertQuestion = "60000000-2222-4333-8444-555555555562"
)

func TestClaudeRevertRefusesCollidingNativeTarget(t *testing.T) {
	const collidingUser = "40000000-2222-4333-8444-555555555559"
	configDir, cwd := t.TempDir(), t.TempDir()
	fixture := strings.ReplaceAll(claudeRevertFixture(t, cwd), testClaudeRevertFirst, collidingUser)
	writeNative(t, configDir, "test", fixture)
	options := Options{ConfigDir: configDir, Cwd: cwd, SessionID: testID, Executable: filepath.Join(cwd, "missing-claude")}
	err := RevertNativeSession(context.Background(), options, testClaudeRevertMiddle, testClaudeRevertQuestion, testClaudeRevertExtra, false)
	if !errors.Is(err, ErrNativeRevertUnsupported) {
		t.Fatalf("ambiguous target reached Claude: %v", err)
	}
	data, err := os.ReadFile(filepath.Join(configDir, "projects", "test", testID+".jsonl"))
	if err != nil || string(data) != fixture {
		t.Fatalf("ambiguous target changed the original transcript: %v", err)
	}
}

func TestClaudeRevertWithInstalledCLI(t *testing.T) {
	executable := os.Getenv("CC_REMOTE_TEST_CLAUDE_REVERT")
	if executable == "" {
		t.Skip("set CC_REMOTE_TEST_CLAUDE_REVERT to Claude Code v2.1.329 or newer")
	}
	ctx := context.Background()
	for _, tc := range []struct {
		name, target, parent, expectedLeaf string
		wantEvents                         int
	}{
		{"middle", testClaudeRevertMiddle, testClaudeRevertExtra, testClaudeRevertReplyID, 2},
		{"latest", testClaudeRevertQuestion, testClaudeRevertAnswer, testClaudeRevertAnswer, 4},
		{"first", testClaudeRevertFirst, "", "", 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			configDir, cwd := t.TempDir(), t.TempDir()
			project := regexp.MustCompile(`[^a-zA-Z0-9]`).ReplaceAllString(cwd, "-")
			fixture := claudeRevertFixture(t, cwd)
			writeNative(t, configDir, project, fixture)
			options := Options{ConfigDir: configDir, Cwd: cwd, SessionID: testID, Executable: executable}

			if err := RevertNativeSession(ctx, options, tc.target, testClaudeRevertFirst, tc.parent, false); !errors.Is(err, ErrNativeRevertStale) {
				t.Fatalf("stale latest user guard: %v", err)
			}
			if err := RevertNativeSession(ctx, options, tc.target, testClaudeRevertQuestion, testClaudeRevertReplyID, false); !errors.Is(err, ErrNativeRevertStale) {
				t.Fatalf("stale parent guard: %v", err)
			}
			if err := RevertNativeSession(ctx, options, tc.target, testClaudeRevertQuestion, tc.parent, false); err != nil {
				t.Fatal(err)
			}
			history, events, err := NativeHistory(configDir, testID)
			if err != nil || history.ID != testID || !hasClaudeRevertHead(history, tc.target) ||
				history.ClaudeRewindParentID != tc.expectedLeaf || len(events) != tc.wantEvents {
				t.Fatalf("unexpected retained history: %+v %d events, %v", history, len(events), err)
			}
			if err := RevertNativeSession(ctx, options, tc.target, testClaudeRevertQuestion, tc.parent, true); err != nil {
				t.Fatalf("retry after verified cut: %v", err)
			}
			data, err := os.ReadFile(filepath.Join(configDir, "projects", project, testID+".jsonl"))
			if err != nil || !strings.HasPrefix(string(data), fixture) {
				t.Fatalf("Claude did not leave historical rows in the original transcript: %v", err)
			}
		})
	}
}

func claudeRevertFixture(t *testing.T, cwd string) string {
	t.Helper()
	var fixture strings.Builder
	var parent any
	for _, entry := range []struct {
		id, role, text string
	}{
		{testClaudeRevertFirst, "user", "original first question"},
		{testClaudeRevertReplyID, "assistant", "original first response"},
		{testClaudeRevertExtra, "attachment", ""},
		{testClaudeRevertMiddle, "user", "original middle question"},
		{testClaudeRevertAnswer, "assistant", "original middle response"},
		{testClaudeRevertQuestion, "user", "original final question"},
	} {
		row := map[string]any{
			"type": entry.role, "uuid": entry.id, "parentUuid": parent, "cwd": cwd, "sessionId": testID,
			"version": "2.1.332", "timestamp": "2026-11-26T10:00:00Z",
		}
		switch entry.role {
		case "attachment":
			row["attachment"] = map[string]any{"type": "session_context", "context": map[string]any{}}
		default:
			message := map[string]any{"id": "msg_" + entry.id, "role": entry.role, "content": entry.text}
			if entry.role == "assistant" {
				message["type"] = "message"
				message["model"] = "claude-sonnet-4-6"
				message["content"] = []map[string]string{{"type": "text", "text": entry.text}}
				message["stop_reason"] = "end_turn"
				message["usage"] = map[string]int{"input_tokens": 1, "output_tokens": 1}
			}
			row["message"] = message
		}
		data, err := json.Marshal(row)
		if err != nil {
			t.Fatal(err)
		}
		fixture.Write(data)
		fixture.WriteByte('\n')
		parent = entry.id
	}
	return fixture.String()
}
