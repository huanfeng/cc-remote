package agy

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
)

// Usage is the account quota `agy usage --json` reports, in the JSON shape the
// page already reads for subscription quotas. It holds no account identity.
type Usage struct {
	Available bool          `json:"available"`
	Reason    string        `json:"reason,omitempty"`
	Provider  string        `json:"provider,omitempty"`
	Usage     *UsageWindows `json:"usage,omitempty"`
}

type UsageWindows struct {
	Windows []QuotaWindow `json:"windows"`
}

// QuotaWindow is one limit. Name is the model group it applies to; models in a
// group share a weekly and a 5-hour limit.
type QuotaWindow struct {
	Name          string  `json:"name"`
	Percent       float64 `json:"percent"`
	WindowMinutes int64   `json:"windowMinutes,omitempty"`
	ResetsAt      string  `json:"resetsAt,omitempty"`
}

var windowMinutes = map[string]int64{"5h": 300, "weekly": 10080}

// ParseUsage reads the output of `agy usage --json`. Percent is the share
// already used, the complement of agy's remaining fraction.
func ParseUsage(out []byte) (Usage, error) {
	var v struct {
		Status  string `json:"status"`
		Command struct {
			Data struct {
				Groups []struct {
					Name    string `json:"name"`
					Buckets []struct {
						Window            string   `json:"window"`
						RemainingFraction *float64 `json:"remaining_fraction"`
						ResetTime         string   `json:"reset_time"`
					} `json:"buckets"`
				} `json:"groups"`
			} `json:"data"`
		} `json:"command"`
	}
	if err := json.Unmarshal(bytes.TrimSpace(out), &v); err != nil {
		return Usage{}, fmt.Errorf("unreadable agy usage: %w", err)
	}
	if v.Status != "" && !strings.EqualFold(v.Status, "SUCCESS") {
		return Usage{}, fmt.Errorf("agy usage: %s", v.Status)
	}
	var windows []QuotaWindow
	for _, g := range v.Command.Data.Groups {
		for _, b := range g.Buckets {
			minutes, known := windowMinutes[b.Window]
			if !known || b.RemainingFraction == nil {
				continue
			}
			used := (1 - *b.RemainingFraction) * 100
			windows = append(windows, QuotaWindow{Name: groupName(g.Name), Percent: clamp(used), WindowMinutes: minutes, ResetsAt: b.ResetTime})
		}
	}
	if len(windows) == 0 {
		return Usage{}, errors.New("agy usage reported no limits")
	}
	return Usage{Available: true, Provider: "agy", Usage: &UsageWindows{Windows: windows}}, nil
}

func clamp(p float64) float64 { return min(100, max(0, p)) }

// groupName shortens agy's group titles ("Gemini Models", "Claude and GPT models").
func groupName(name string) string {
	name = strings.TrimSpace(name)
	switch strings.ToLower(name) {
	case "gemini models":
		return "Gemini"
	case "claude and gpt models":
		return "Claude/GPT"
	}
	return strings.TrimSpace(strings.TrimSuffix(strings.TrimSuffix(name, " Models"), " models"))
}

// ReadUsage runs `agy usage --json`. It asks the service, so it takes seconds.
func ReadUsage(ctx context.Context, executable string) (Usage, error) {
	cmd, err := Command(executable, "usage", "--json")
	if err != nil {
		return Usage{}, err
	}
	var stdout, stderr bytes.Buffer
	cmd.Stdout, cmd.Stderr = &stdout, &stderr
	if err := cmd.Start(); err != nil {
		return Usage{}, err
	}
	done := make(chan error, 1)
	go func() { done <- cmd.Wait() }()
	select {
	case err := <-done:
		if err != nil {
			return Usage{}, fmt.Errorf("agy usage: %w: %s", err, strings.TrimSpace(stderr.String()))
		}
	case <-ctx.Done():
		killProcessTree(cmd)
		<-done
		return Usage{}, ctx.Err()
	}
	return ParseUsage(stdout.Bytes())
}
