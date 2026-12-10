package claude

import "testing"

// A thinking summary (shown by the terminal as "· summary") becomes a thinking
// event ahead of the reply; empty or redacted thinking gives nothing.
func TestTranscriptThinking(t *testing.T) {
	var session NativeSession
	line := []byte(`{"type":"assistant","message":{"role":"assistant","content":[{"type":"thinking","thinking":"这版有新功能，所以发 v0.6.0。\n","signature":"sig"},{"type":"text","text":"好的"}]}}`)
	events := transcriptEvents(line, &session)
	if len(events) != 2 || events[0].Kind != "thinking" || events[0].Text != "这版有新功能，所以发 v0.6.0。" || events[1].Kind != "assistant" || events[1].Text != "好的" {
		t.Fatalf("events = %+v", events)
	}
	if len(events[0].Payload) != 0 {
		t.Fatalf("thinking keeps its signature: %s", events[0].Payload)
	}
	for _, empty := range []string{
		`{"type":"assistant","message":{"content":[{"type":"thinking","thinking":"","signature":"sig"}]}}`,
		`{"type":"assistant","message":{"content":[{"type":"redacted_thinking","data":"x"}]}}`,
		`{"type":"user","message":{"content":[{"type":"thinking","thinking":"not the model's"}]}}`,
	} {
		if events := transcriptEvents([]byte(empty), &session); len(events) != 0 {
			t.Fatalf("%s gave %+v", empty, events)
		}
	}
	// The managed stream-json path parses the same blocks.
	parsed, _, err := parseEvent([]byte(`{"type":"assistant","message":{"content":[{"type":"thinking","thinking":"plan"},{"type":"tool_use","id":"t1","name":"Bash","input":{}}]}}`))
	if err != nil || len(parsed) != 2 || parsed[0].Kind != "thinking" || parsed[1].Kind != "tool" {
		t.Fatalf("parsed = %+v, %v", parsed, err)
	}
}
