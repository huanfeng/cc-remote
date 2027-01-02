package agy

// displayTool shapes a tool call for the transcript, using the names and inputs
// the page has views for. It is lenient about extra arguments; approvals are
// not, see toolInput. A call it cannot shape keeps its own name and arguments.
func displayTool(name string, args map[string]any) (string, map[string]any) {
	if args == nil {
		args = map[string]any{}
	}
	str := func(m map[string]any, key string) (string, bool) { v, ok := m[key].(string); return v, ok }
	path, _ := str(args, "Path")
	switch name {
	case "run_command":
		if command, _ := str(args, "CommandLine"); command != "" {
			in := map[string]any{"command": command}
			if cwd, ok := str(args, "Cwd"); ok {
				in["cwd"] = cwd
			}
			return "Bash", in
		}
	case "read_file":
		if path != "" {
			in := map[string]any{"file_path": path}
			start, ok := args["StartLine"].(float64)
			if ok {
				in["offset"] = int(start)
			}
			if end, has := args["EndLine"].(float64); has && end >= max(start, 1) {
				in["limit"] = int(end-max(start, 1)) + 1
			}
			return "Read", in
		}
	case "write_file":
		// An append is not a Write: the content is not the whole file.
		if content, ok := str(args, "Content"); ok && path != "" && args["Append"] != true {
			return "Write", map[string]any{"file_path": path, "content": content}
		}
	case "edit_file":
		if path == "" {
			break
		}
		edit := func(m map[string]any) (map[string]any, bool) {
			old, a := str(m, "Target")
			replacement, b := str(m, "Replacement")
			return map[string]any{"old_string": old, "new_string": replacement}, a && b
		}
		if one, ok := edit(args); ok {
			one["file_path"] = path
			return "Edit", one
		}
		list, _ := args["Edits"].([]any)
		edits := make([]any, 0, len(list))
		for _, item := range list {
			m, _ := item.(map[string]any)
			if one, ok := edit(m); ok {
				edits = append(edits, one)
			}
		}
		if len(list) > 0 && len(edits) == len(list) {
			return "MultiEdit", map[string]any{"file_path": path, "edits": edits}
		}
	case "search_web":
		if query, _ := str(args, "query"); query != "" {
			return "WebSearch", args
		}
	case "update_steps":
		list, _ := args["steps"].([]any)
		todos := make([]any, 0, len(list))
		for _, item := range list {
			m, _ := item.(map[string]any)
			title, _ := str(m, "title")
			status, _ := str(m, "status")
			if title == "" {
				break
			}
			if status == "done" {
				status = "completed"
			}
			todos = append(todos, map[string]any{"content": title, "status": status})
		}
		if len(list) > 0 && len(todos) == len(list) {
			return "TodoWrite", map[string]any{"todos": todos}
		}
	case "invoke_subagent":
		if prompt, _ := str(args, "Prompt"); prompt != "" {
			role, _ := str(args, "Role")
			kind, _ := str(args, "TypeName")
			// The call only launches it; agy reports nothing of the subagent's own work.
			return "Agent", map[string]any{"description": role, "prompt": prompt, "subagent_type": kind, "run_in_background": true}
		}
	case "ask_question":
		if card, ok := askedQuestions(args); ok {
			return "AskUserQuestion", card
		}
	}
	return name, args
}
