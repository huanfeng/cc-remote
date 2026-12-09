package server

import (
	"encoding/json"
	"fmt"
	"strings"
	"unicode/utf8"

	"cc-remote/internal/store"
)

const (
	handoffDefaultRounds = 20
	handoffMaxRounds     = 200
	handoffTextLimit     = 3000  // per message
	handoffTotalLimit    = 60000 // whole summary, in bytes
	handoffToolLimit     = 120
)

// handoffTurn is one user message and everything the agent did in answer.
type handoffTurn struct {
	user  string
	lines []string // assistant text and one-line tool summaries, in order
}

// buildHandoff condenses the latest rounds of a conversation into a message the
// target engine reads as context. It works on stored events, which both
// engines and both session modes share, and never depends on a native format.
func buildHandoff(title, fromProvider, cwd string, events []store.Event, rounds int) string {
	if rounds <= 0 {
		rounds = handoffDefaultRounds
	}
	var turns []handoffTurn
	toolLine := map[string][2]int{} // tool id -> turn, line index
	compact := ""
	for _, ev := range events {
		switch ev.Kind {
		case "compact", "recap":
			if t := strings.TrimSpace(ev.Text); t != "" {
				compact = t
			}
		case "user":
			if t := strings.TrimSpace(ev.Text); t != "" {
				turns = append(turns, handoffTurn{user: t})
			}
		case "assistant":
			if len(turns) == 0 {
				turns = append(turns, handoffTurn{})
			}
			if t := strings.TrimSpace(ev.Text); t != "" {
				last := &turns[len(turns)-1]
				last.lines = append(last.lines, t)
			}
		case "tool":
			var p struct {
				ID    string          `json:"id"`
				Name  string          `json:"name"`
				Input json.RawMessage `json:"input"`
			}
			if json.Unmarshal(ev.Payload, &p) != nil || p.Name == "" {
				continue
			}
			if len(turns) == 0 {
				turns = append(turns, handoffTurn{})
			}
			last := &turns[len(turns)-1]
			last.lines = append(last.lines, "[工具] "+p.Name+toolTarget(p.Input))
			if p.ID != "" {
				toolLine[p.ID] = [2]int{len(turns) - 1, len(last.lines) - 1}
			}
		case "tool_result":
			var p struct {
				ToolUseID string `json:"tool_use_id"`
				IsError   bool   `json:"is_error"`
			}
			if json.Unmarshal(ev.Payload, &p) == nil && p.IsError {
				if at, ok := toolLine[p.ToolUseID]; ok {
					turns[at[0]].lines[at[1]] += "（失败）"
				}
			}
		}
	}
	omitted := 0
	if len(turns) > rounds {
		omitted = len(turns) - rounds
		turns = turns[omitted:]
	}
	var b strings.Builder
	fmt.Fprintf(&b, "以下是从 %s 会话「%s」转入的上下文，工作目录 %s。", engineName(fromProvider), title, cwd)
	b.WriteString("它只是对话记录的摘要，你没有经历过这些步骤；文件的当前状态请以磁盘为准。请阅读后简要确认你的理解，然后等待我的下一步指示，不要主动执行任何操作。\n\n")
	if compact != "" {
		b.WriteString("## 更早的内容摘要\n" + clip(compact, handoffTextLimit) + "\n\n")
	} else if omitted > 0 {
		fmt.Fprintf(&b, "（更早的 %d 轮对话已省略）\n\n", omitted)
	}
	b.WriteString("## 最近的对话\n")
	for i, t := range turns {
		fmt.Fprintf(&b, "\n### 第 %d 轮\n", i+1)
		if t.user != "" {
			b.WriteString("用户：" + clip(t.user, handoffTextLimit) + "\n")
		}
		for _, l := range t.lines {
			if strings.HasPrefix(l, "[工具]") {
				b.WriteString(l + "\n")
			} else {
				b.WriteString("助手：" + clip(l, handoffTextLimit) + "\n")
			}
		}
	}
	out := b.String()
	if len(out) > handoffTotalLimit {
		// Keep the instructions at the head and the newest rounds at the tail.
		head := out[:strings.Index(out, "## 最近的对话")]
		tail := out[len(out)-(handoffTotalLimit-len(head)-40):]
		tail = strings.ToValidUTF8(tail, "")
		out = head + "## 最近的对话\n（过长，较早部分已截断）\n…" + tail
	}
	return out
}

func engineName(provider string) string {
	if provider == "codex" {
		return "Codex"
	}
	return "Claude Code"
}

// toolTarget names what a tool call acted on, from the usual input fields.
func toolTarget(input json.RawMessage) string {
	var m map[string]any
	if json.Unmarshal(input, &m) != nil {
		return ""
	}
	for _, key := range []string{"command", "file_path", "path", "pattern", "query", "url", "description"} {
		if v, ok := m[key].(string); ok && strings.TrimSpace(v) != "" {
			return "：" + clip(strings.Join(strings.Fields(v), " "), handoffToolLimit)
		}
	}
	return ""
}

func clip(s string, limit int) string {
	if len(s) <= limit {
		return s
	}
	for limit > 0 && !utf8.RuneStart(s[limit]) {
		limit--
	}
	return s[:limit] + "…"
}
