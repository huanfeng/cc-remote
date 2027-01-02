package agy

import (
	"encoding/json"
	"testing"
)

func TestDisplayToolShapesAgyCalls(t *testing.T) {
	for _, c := range []struct{ name, args, shown, input string }{
		{"run_command", `{"CommandLine":"ls","BypassSandbox":true,"WaitMsBeforeAsync":5}`, "Bash", `{"command":"ls"}`},
		{"read_file", `{"Path":"a.txt","StartLine":3,"EndLine":7}`, "Read", `{"file_path":"a.txt","limit":5,"offset":3}`},
		{"read_file", `{"Path":"a.png","ImageOptions":{}}`, "Read", `{"file_path":"a.png"}`},
		{"write_file", `{"Path":"a.md","Content":"x","ArtifactMetadata":{}}`, "Write", `{"content":"x","file_path":"a.md"}`},
		{"write_file", `{"Path":"a.md","Content":"x","Append":true}`, "write_file", ""},
		{"edit_file", `{"Path":"a","Target":"x","Replacement":"y"}`, "Edit", `{"file_path":"a","new_string":"y","old_string":"x"}`},
		{"edit_file", `{"Path":"a","Edits":[{"Target":"x","Replacement":"y"}]}`, "MultiEdit", `{"edits":[{"new_string":"y","old_string":"x"}],"file_path":"a"}`},
		{"edit_file", `{"Path":"a","Edits":[{"Replacement":"y"}]}`, "edit_file", ""},
		{"update_steps", `{"steps":[{"title":"A","status":"done"},{"title":"B","status":"pending"}]}`, "TodoWrite", `{"todos":[{"content":"A","status":"completed"},{"content":"B","status":"pending"}]}`},
		{"invoke_subagent", `{"Prompt":"p","Role":"r","TypeName":"research"}`, "Agent", `{"description":"r","prompt":"p","run_in_background":true,"subagent_type":"research"}`},
		{"manage_task", `{"Action":"kill"}`, "manage_task", ""},
	} {
		var args map[string]any
		if err := json.Unmarshal([]byte(c.args), &args); err != nil {
			t.Fatal(err)
		}
		name, input := displayTool(c.name, args)
		got, _ := json.Marshal(input)
		want := c.input
		if want == "" { // unshaped calls keep their arguments
			same, _ := json.Marshal(args)
			want = string(same)
		}
		if name != c.shown || string(got) != want {
			t.Errorf("%s %s: %s %s", c.name, c.args, name, got)
		}
	}
}
