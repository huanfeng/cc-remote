package engine

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"time"
)

// BridgeAnswer is the web user's reply to an approval or question.
type BridgeAnswer struct {
	Decision string            `json:"decision"`
	Answers  map[string]string `json:"answers"`
	Message  string            `json:"message"`
}

// ValidateBridge checks that an in-process adapter was given a loopback
// bridge endpoint and a credential before it starts asking for approvals.
func ValidateBridge(endpoint, token string) error {
	u, err := url.Parse(endpoint)
	if err != nil || u.Scheme != "http" || u.User != nil || (u.Hostname() != "localhost" && u.Hostname() != "127.0.0.1" && u.Hostname() != "::1") || token == "" {
		return errors.New("invalid local permission bridge configuration")
	}
	return nil
}

// AskBridge parks a request with the host's approval bridge and waits for the
// user's answer. kind is "approval" or "question"; name is the tool name the
// page shows; input is the tool input.
func AskBridge(ctx context.Context, o Options, kind, name string, input any) (BridgeAnswer, error) {
	var answer BridgeAnswer
	b, err := json.Marshal(map[string]any{"kind": kind, "toolName": name, "input": input})
	if err != nil {
		return answer, err
	}
	ctx, cancel := context.WithTimeout(ctx, 30*time.Minute)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, o.BridgeURL, bytes.NewReader(b))
	if err != nil {
		return answer, err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+o.BridgeToken)
	client := &http.Client{Transport: &http.Transport{Proxy: nil}, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	defer client.CloseIdleConnections()
	resp, err := client.Do(req)
	if err != nil {
		return answer, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return answer, fmt.Errorf("bridge returned HTTP %d", resp.StatusCode)
	}
	err = json.NewDecoder(io.LimitReader(resp.Body, 2<<20)).Decode(&answer)
	if err == nil && answer.Decision != "allow" && answer.Decision != "deny" {
		err = errors.New("invalid permission decision")
	}
	return answer, err
}
