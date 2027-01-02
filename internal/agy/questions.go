package agy

import (
	"context"
	"encoding/json"
	"fmt"
	"slices"
	"strings"

	"cc-remote/internal/engine"
)

// agy's ask_question reaches a client that declares form elicitation as an
// elicitation/create request; without that it writes the questions out as text
// and ends the turn. Question i is the property "q<i>" (a string, or an array
// for multiple choice) with its free-form twin "q<i>_other".

type choice struct {
	Const string `json:"const"`
	Title string `json:"title"`
}

type field struct {
	Type  string   `json:"type"`
	Title string   `json:"title"`
	OneOf []choice `json:"oneOf"`
	Items struct {
		AnyOf []choice `json:"anyOf"`
	} `json:"items"`
}

type question struct {
	key, text string
	multi     bool
	choices   []choice
}

// outcome is what the user did with a question, for the tool call's result.
type outcome struct {
	text     string
	declined bool
}

// formQuestions reads the questions of a form. ok is false for any other form:
// it must not be answered.
func formQuestions(fields map[string]field) (out []question, ok bool) {
	for i := 1; ; i++ {
		key := fmt.Sprintf("q%d", i)
		f, found := fields[key]
		if !found {
			break
		}
		q := question{key: key, text: f.Title, multi: f.Type == "array", choices: f.OneOf}
		if q.multi {
			q.choices = f.Items.AnyOf
		}
		if q.text == "" || f.Type != "string" && f.Type != "array" {
			return nil, false
		}
		out = append(out, q)
	}
	for key := range fields {
		base := strings.TrimSuffix(key, "_other")
		if !slices.ContainsFunc(out, func(q question) bool { return q.key == base }) {
			return nil, false
		}
	}
	return out, len(out) > 0
}

// questionCard is the page's AskUserQuestion input.
func questionCard(questions []question) map[string]any {
	list := make([]any, 0, len(questions))
	for _, q := range questions {
		options := make([]any, 0, len(q.choices))
		for _, c := range q.choices {
			options = append(options, map[string]any{"label": c.Title})
		}
		list = append(list, map[string]any{"question": q.text, "options": options, "multiSelect": q.multi})
	}
	return map[string]any{"questions": list}
}

// askedQuestions maps the arguments of an ask_question tool call onto the same
// input, so the page pairs the call with its pending question.
func askedQuestions(args map[string]any) (map[string]any, bool) {
	raw, err := json.Marshal(args["questions"])
	if err != nil {
		return nil, false
	}
	var encoded string // transcripts hold the list as a JSON string
	if json.Unmarshal(raw, &encoded) == nil {
		raw = []byte(encoded)
	}
	var list []struct {
		Question string   `json:"question"`
		Options  []string `json:"options"`
		Multi    bool     `json:"is_multi_select"`
	}
	if json.Unmarshal(raw, &list) != nil || len(list) == 0 {
		return nil, false
	}
	questions := make([]question, 0, len(list))
	for _, item := range list {
		if item.Question == "" {
			return nil, false
		}
		q := question{text: item.Question, multi: item.Multi}
		for _, o := range item.Options {
			q.choices = append(q.choices, choice{Title: o})
		}
		questions = append(questions, q)
	}
	return questionCard(questions), true
}

// picked splits the page's ", "-joined answer into option values. Options may
// themselves hold commas, so it matches whole titles.
func picked(answer string, choices []choice) ([]string, bool) {
	for _, c := range choices {
		if c.Title == answer {
			return []string{c.Const}, true
		}
		if rest, found := strings.CutPrefix(answer, c.Title+", "); found {
			if values, ok := picked(rest, choices); ok {
				return append([]string{c.Const}, values...), true
			}
		}
	}
	return nil, false
}

// formContent encodes the answers. An answer that is not made of options goes
// in the free-form field; agy joins both when both are filled.
func formContent(questions []question, answers map[string]string) map[string]any {
	content := map[string]any{}
	for _, q := range questions {
		answer := strings.TrimSpace(answers[q.text])
		if answer == "" {
			continue
		}
		values, ok := picked(answer, q.choices)
		switch {
		case ok && q.multi:
			content[q.key] = values
		case ok && len(values) == 1:
			content[q.key] = values[0]
		default:
			content[q.key+"_other"] = answer
		}
	}
	return content
}

// answerText is the result format the page reads the picked options from.
func answerText(questions []question, answers map[string]string) string {
	escape := strings.NewReplacer(`\`, `\\`, `"`, `\"`)
	var pairs []string
	for _, q := range questions {
		if a := strings.TrimSpace(answers[q.text]); a != "" {
			pairs = append(pairs, `"`+escape.Replace(q.text)+`"="`+escape.Replace(a)+`"`)
		}
	}
	return strings.Join(pairs, ", ")
}

// handleElicitation asks the web user agy's questions and returns the answers.
func (p *Process) handleElicitation(m message) {
	var req struct {
		ToolCallID string `json:"toolCallId"`
		Schema     struct {
			Properties map[string]field `json:"properties"`
		} `json:"requestedSchema"`
	}
	var questions []question
	ok := json.Unmarshal(m.Params, &req) == nil
	if ok {
		questions, ok = formQuestions(req.Schema.Properties)
	}
	if !ok {
		_ = p.rpc.respond(m.ID, map[string]any{"action": "decline"})
		return
	}
	ctx, cancel := context.WithCancel(p.rpc.ctx)
	defer cancel()
	key := string(m.ID)
	p.mu.Lock()
	p.requests[key] = cancel
	p.mu.Unlock()
	answer, err := engine.AskBridge(ctx, p.options, "question", "AskUserQuestion", questionCard(questions))

	reply := map[string]any{"action": "cancel"}
	var done outcome
	p.mu.Lock()
	_, pending := p.requests[key]
	delete(p.requests, key)
	if pending && err == nil { // not cancelled by an interrupt or shutdown
		switch {
		case answer.Decision == "allow":
			reply = map[string]any{"action": "accept", "content": formContent(questions, answer.Answers)}
			done.text = answerText(questions, answer.Answers)
		case answer.Message != "":
			// A declined form carries no text; "chat about this" has to reach agy as an answer.
			reply = map[string]any{"action": "accept", "content": map[string]any{questions[0].key + "_other": answer.Message}}
			done = outcome{text: answer.Message, declined: true}
		default:
			reply = map[string]any{"action": "decline"}
			done.declined = true
		}
		// Recorded before the reply: agy completes the call as soon as it has it.
		p.answers[req.ToolCallID] = done
	}
	p.mu.Unlock()
	_ = p.rpc.respond(m.ID, reply)
}
