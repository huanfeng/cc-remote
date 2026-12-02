package codex

import (
	"context"
	"errors"
	"fmt"
	"os/exec"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"cc-remote/internal/claude"
)

var (
	ErrNativeRevertStale       = errors.New("Codex thread history changed before revert")
	ErrNativeRevertUnsupported = errors.New("Codex cannot revert this thread")
	ErrNativeRevertUncertain   = errors.New("could not confirm Codex thread revert")
)

var revertVersion struct {
	sync.Mutex
	executable string
	checked    time.Time
	supported  bool
}

// SupportsNativeRevert reports whether the persisted history and configured CLI support in-place edits.
func SupportsNativeRevert(ctx context.Context, executable string, session claude.NativeSession) bool {
	if session.CodexHistoryMode != "paginated" {
		return false
	}
	path, err := ResolveExecutable(executable)
	if err != nil {
		return false
	}
	revertVersion.Lock()
	defer revertVersion.Unlock()
	if revertVersion.executable == path && time.Since(revertVersion.checked) < time.Minute {
		return revertVersion.supported
	}
	command, err := Command(path, "--version")
	if err != nil {
		return false
	}
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, command.Path, command.Args[1:]...)
	configureProcess(cmd)
	cmd.WaitDelay = time.Second
	version, err := cmd.Output()
	if ctx.Err() != nil {
		return false
	}
	revertVersion.executable, revertVersion.checked = path, time.Now()
	revertVersion.supported = err == nil && supportsRevertVersion(string(version))
	return revertVersion.supported
}

var revertVersionPattern = regexp.MustCompile(`^(?:codex-cli\s+)?(\d+)\.(\d+)\.(\d+)(-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$`)

func supportsRevertVersion(version string) bool {
	parts := revertVersionPattern.FindStringSubmatch(strings.TrimSpace(version))
	if parts == nil {
		return false
	}
	major, majorErr := strconv.Atoi(parts[1])
	minor, minorErr := strconv.Atoi(parts[2])
	patch, patchErr := strconv.Atoi(parts[3])
	if majorErr != nil || minorErr != nil || patchErr != nil {
		return false
	}
	// This release stabilized thread/revert and its paginated history APIs.
	return major > 0 || minor > 151 || minor == 151 && (patch > 0 || parts[4] == "")
}

type revertThreadResponse struct {
	Thread struct {
		ID          string `json:"id"`
		HistoryMode string `json:"historyMode"`
		Ephemeral   bool   `json:"ephemeral"`
		Status      struct {
			Type string `json:"type"`
		} `json:"status"`
	} `json:"thread"`
}

type revertTurnPage struct {
	Data []struct {
		ID     string `json:"id"`
		Status string `json:"status"`
	} `json:"data"`
	NextCursor string `json:"nextCursor"`
}

// RevertNativeSession retains the original thread and removes beforeTurnID and its successors.
// A retry accepts an already-pruned thread if it ends at the expected predecessor.
func RevertNativeSession(ctx context.Context, o claude.Options, beforeTurnID, expectedLatestTurnID, expectedPredecessorTurnID string, retry bool) error {
	if !nativeUUID.MatchString(o.SessionID) || !nativeUUID.MatchString(beforeTurnID) || !nativeUUID.MatchString(expectedLatestTurnID) ||
		(expectedPredecessorTurnID != "" && !nativeUUID.MatchString(expectedPredecessorTurnID)) ||
		expectedPredecessorTurnID == beforeTurnID || expectedPredecessorTurnID == expectedLatestTurnID {
		return errors.New("invalid Codex revert boundary")
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	r, err := startRPC(o.Executable, o.ConfigDir, o.Cwd, nil, nil, o)
	if err != nil {
		return err
	}
	defer r.close()
	ctx, cancel := context.WithTimeout(ctx, startupTimeout)
	defer cancel()
	if err := r.initialize(ctx); err != nil {
		return fmt.Errorf("initialize Codex: %w", err)
	}
	params := threadOptions(o)
	params["threadId"], params["excludeTurns"], params["deferGoalContinuation"] = o.SessionID, true, true
	var resumed revertThreadResponse
	if err := r.call(ctx, "thread/resume", params, &resumed); err != nil {
		return fmt.Errorf("resume Codex thread for revert: %w", err)
	}
	if resumed.Thread.ID != o.SessionID {
		return errors.New("Codex resumed a different thread for revert")
	}
	if resumed.Thread.HistoryMode != "paginated" || resumed.Thread.Ephemeral {
		return ErrNativeRevertUnsupported
	}
	if resumed.Thread.Status.Type == "active" {
		return ErrNativeRevertStale
	}
	page, err := listRevertTurns(ctx, r, o.SessionID, "", 100)
	if err != nil {
		return err
	}
	latest := ""
	if len(page.Data) > 0 {
		latest = page.Data[0].ID
		if latest == "" || page.Data[0].Status == "inProgress" {
			return ErrNativeRevertStale
		}
	}
	if retry && latest == expectedPredecessorTurnID {
		return nil
	}
	if latest != expectedLatestTurnID {
		return ErrNativeRevertStale
	}
	if err := checkRevertPredecessor(ctx, r, o.SessionID, page, beforeTurnID, expectedPredecessorTurnID); err != nil {
		return err
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	var reverted revertThreadResponse
	if err := r.call(ctx, "thread/revert", map[string]any{"threadId": o.SessionID, "beforeTurnId": beforeTurnID}, &reverted); err != nil {
		var failure *rpcError
		if errors.As(err, &failure) && failure.Code == -32601 {
			return ErrNativeRevertUnsupported
		}
		return fmt.Errorf("%w: %w", ErrNativeRevertUncertain, err)
	}
	if reverted.Thread.ID != o.SessionID {
		return fmt.Errorf("%w: Codex returned a different thread", ErrNativeRevertUncertain)
	}
	page, err = listRevertTurns(ctx, r, o.SessionID, "", 1)
	if err != nil {
		return fmt.Errorf("%w: %w", ErrNativeRevertUncertain, err)
	}
	if len(page.Data) == 0 && expectedPredecessorTurnID == "" ||
		len(page.Data) == 1 && expectedPredecessorTurnID != "" && page.Data[0].ID == expectedPredecessorTurnID {
		return nil
	}
	return fmt.Errorf("%w: Codex did not retain the expected history prefix", ErrNativeRevertUncertain)
}

func listRevertTurns(ctx context.Context, r *rpcClient, threadID, cursor string, limit int) (revertTurnPage, error) {
	params := map[string]any{"threadId": threadID, "sortDirection": "desc", "limit": limit}
	if cursor != "" {
		params["cursor"] = cursor
	}
	var page revertTurnPage
	if err := r.call(ctx, "thread/turns/list", params, &page); err != nil {
		return page, fmt.Errorf("read Codex thread turns for revert: %w", err)
	}
	if page.Data == nil || (len(page.Data) == 0 && page.NextCursor != "") {
		return page, errors.New("Codex returned invalid turn history for revert")
	}
	return page, nil
}

func checkRevertPredecessor(ctx context.Context, r *rpcClient, threadID string, page revertTurnPage, beforeTurnID, expectedPredecessorTurnID string) error {
	found := false
	seen := map[string]bool{}
	for {
		for _, turn := range page.Data {
			if found {
				if turn.ID == expectedPredecessorTurnID && turn.ID != "" {
					return nil
				}
				return ErrNativeRevertStale
			}
			found = turn.ID == beforeTurnID
		}
		cursor := page.NextCursor
		if cursor == "" {
			if found && expectedPredecessorTurnID == "" {
				return nil
			}
			return ErrNativeRevertStale
		}
		if seen[cursor] {
			return errors.New("Codex returned a repeated turn cursor for revert")
		}
		seen[cursor] = true
		var err error
		page, err = listRevertTurns(ctx, r, threadID, cursor, 100)
		if err != nil {
			return err
		}
	}
}
