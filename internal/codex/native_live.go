package codex

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
	"strings"
	"time"
)

// nativeLiveTail bounds how much of a rollout's end is read for live status.
// token_count and turn_context are written every turn, so the tail holds them.
const nativeLiveTail = 1 << 20

// NativeLive is what a rollout says about the thread's current state. A
// terminal session has no other structured channel to Codex, so the host reads
// it from the file the TUI appends to.
type NativeLive struct {
	Model         string
	Effort        string
	ContextTokens int
	ContextSize   int
	// Running is true while the latest turn has started and neither completed
	// nor been aborted. A killed Codex leaves it set; callers gate on liveness.
	Running bool
	TurnID  string
	// UpdatedAt is the rollout's modification time.
	UpdatedAt time.Time
}

type liveRecord struct {
	Type    string `json:"type"`
	Payload struct {
		Type          string `json:"type"`
		TurnID        string `json:"turn_id"`
		RootTurnID    string `json:"root_turn_id"`
		Model         string `json:"model"`
		Effort        string `json:"effort"`
		ContextWindow int    `json:"model_context_window"`
		Info          *struct {
			Last struct {
				Total int `json:"total_tokens"`
			} `json:"last_token_usage"`
			ContextWindow int `json:"model_context_window"`
		} `json:"info"`
	} `json:"payload"`
}

// NativeLiveStatus reads the state of a recorded thread without parsing its conversation.
func NativeLiveStatus(ctx context.Context, configDir, id string) (NativeLive, error) {
	if !nativeUUID.MatchString(id) {
		return NativeLive{}, os.ErrNotExist
	}
	root, err := nativeRoot(configDir)
	if err != nil {
		return NativeLive{}, err
	}
	defer root.Close()
	path, _, err := nativeHistoryPath(ctx, root, id)
	if err != nil {
		return NativeLive{}, err
	}
	f, err := openNative(root, path)
	if err != nil {
		return NativeLive{}, err
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return NativeLive{}, err
	}
	live, err := readNativeLive(f, info.Size())
	live.UpdatedAt = info.ModTime()
	return live, err
}

func readNativeLive(f io.ReadSeeker, size int64) (NativeLive, error) {
	skipFirst := false
	if size > nativeLiveTail {
		if _, err := f.Seek(size-nativeLiveTail, io.SeekStart); err != nil {
			return NativeLive{}, err
		}
		skipFirst = true // starts mid-line
	}
	reader := bufio.NewReaderSize(f, 64<<10)
	var live NativeLive
	for {
		line, err := reader.ReadBytes('\n')
		if skipFirst {
			skipFirst = false
			if err != nil {
				break
			}
			continue
		}
		if len(bytes.TrimSpace(line)) > 0 {
			applyLive(&live, line)
		}
		if err != nil {
			if errors.Is(err, io.EOF) {
				break
			}
			return live, err
		}
	}
	return live, nil
}

func applyLive(live *NativeLive, line []byte) {
	var r liveRecord
	if json.Unmarshal(line, &r) != nil {
		return
	}
	p := r.Payload
	// Sub-agent turns carry their own turn IDs under the root turn's; only the
	// root turn says whether the thread is busy.
	root := p.RootTurnID == "" || p.RootTurnID == p.TurnID
	switch r.Type {
	case "turn_context":
		if root && p.Model != "" {
			live.Model, live.Effort = p.Model, p.Effort
		}
	case "event_msg":
		switch p.Type {
		case "task_started":
			if root {
				live.Running, live.TurnID = true, p.TurnID
			}
			if p.ContextWindow > 0 {
				live.ContextSize = p.ContextWindow
			}
		case "task_complete", "turn_aborted":
			if root {
				live.Running = false
			}
		case "token_count":
			if p.Info != nil && p.Info.Last.Total > 0 {
				live.ContextTokens = p.Info.Last.Total
				if p.Info.ContextWindow > 0 {
					live.ContextSize = p.Info.ContextWindow
				}
			}
		}
	}
}

// NativeTitle is the name Codex gives a recorded thread, empty when it has none yet.
func NativeTitle(configDir, id string) string {
	if !nativeUUID.MatchString(id) {
		return ""
	}
	root, err := nativeRoot(configDir)
	if err != nil {
		return ""
	}
	defer root.Close()
	return nativeTitles(root)[strings.ToLower(id)]
}
