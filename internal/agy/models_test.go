package agy

import (
	"reflect"
	"testing"
)

func TestParseModelsGroupsThoughtLevels(t *testing.T) {
	out := "Fetching available models...\r\n" +
		"gemini-4-neon-high\tGemini 4 Neon (High)\r\n" +
		"gemini-4-neon-xhigh\tGemini 4 Neon (XHigh)\r\n" +
		"gemini-4-neon-low\tGemini 4 Neon (Low)\r\n" +
		"gemini-pro-orchestrator-neon\tOrchestrator (Neon)\r\n" +
		"claude-sonnet-5-5-medium\tClaude Sonnet 5.5 (Medium)\r\n" +
		"\r\n"
	got := ParseModels(out)
	want := []Model{
		{ID: "gemini-4-neon", Label: "Gemini 4 Neon", Efforts: []string{"low", "high", "xhigh"}, DefaultEffort: "high"},
		{ID: "gemini-pro-orchestrator-neon", Label: "Orchestrator (Neon)"}, // "neon" is a model, not a level
		{ID: "claude-sonnet-5-5", Label: "Claude Sonnet 5.5", Efforts: []string{"medium"}, DefaultEffort: "medium"},
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("got %+v\nwant %+v", got, want)
	}
}
