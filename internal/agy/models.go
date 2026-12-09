package agy

import (
	"bytes"
	"context"
	"fmt"
	"regexp"
	"strings"
)

// Model is a base model with the thought levels agy offers for it. `agy
// models` lists every model/level pair as its own ID (gemini-4-neon-high); the
// protocol and this program keep them apart.
type Model struct {
	ID            string
	Label         string
	Efforts       []string
	DefaultEffort string
}

var levelLabel = regexp.MustCompile(`\s*\((Low|Medium|High|XHigh)\)\s*$`)

// ParseModels groups the tab-separated output of `agy models`.
func ParseModels(out string) []Model {
	var models []Model
	index := map[string]int{}
	for _, line := range strings.Split(strings.ReplaceAll(out, "\r\n", "\n"), "\n") {
		id, label, ok := strings.Cut(line, "\t")
		id, label = strings.TrimSpace(id), strings.TrimSpace(label)
		if !ok || id == "" {
			continue // progress text such as "Fetching available models..."
		}
		base, effort := splitModel(id, "")
		label = levelLabel.ReplaceAllString(label, "")
		if label == "" {
			label = base
		}
		i, seen := index[base]
		if !seen {
			i = len(models)
			index[base] = i
			models = append(models, Model{ID: base, Label: label})
		}
		if effort != "" {
			models[i].Efforts = append(models[i].Efforts, effort)
		}
	}
	for i := range models {
		models[i].Efforts = sortEfforts(models[i].Efforts)
		models[i].DefaultEffort = defaultEffort(models[i].Efforts)
	}
	return models
}

var effortOrder = []string{"low", "medium", "high", "xhigh"}

func sortEfforts(in []string) []string {
	var out []string
	for _, e := range effortOrder {
		for _, have := range in {
			if have == e {
				out = append(out, e)
				break
			}
		}
	}
	return out
}

func defaultEffort(efforts []string) string {
	for _, e := range efforts {
		if e == "high" {
			return e
		}
	}
	if len(efforts) > 0 {
		return efforts[0]
	}
	return ""
}

// ListModels runs `agy models`.
func ListModels(ctx context.Context, executable string) ([]Model, error) {
	cmd, err := Command(executable, "models")
	if err != nil {
		return nil, err
	}
	var stdout, stderr bytes.Buffer
	cmd.Stdout, cmd.Stderr = &stdout, &stderr
	if err := cmd.Start(); err != nil {
		return nil, err
	}
	done := make(chan error, 1)
	go func() { done <- cmd.Wait() }()
	select {
	case err := <-done:
		if err != nil {
			return nil, fmt.Errorf("agy models: %w: %s", err, strings.TrimSpace(stderr.String()))
		}
	case <-ctx.Done():
		killProcessTree(cmd)
		<-done
		return nil, ctx.Err()
	}
	models := ParseModels(stdout.String())
	if len(models) == 0 {
		return nil, fmt.Errorf("agy models returned no models")
	}
	return models, nil
}
