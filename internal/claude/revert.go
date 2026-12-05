package claude

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"
)

var (
	ErrNativeRevertStale       = errors.New("Claude conversation history changed before revert")
	ErrNativeRevertUnsupported = errors.New("Claude cannot revert this conversation")
	ErrNativeRevertUncertain   = errors.New("could not confirm Claude conversation revert")
)

var cliVersionPattern = regexp.MustCompile(`^(\d+)\.(\d+)\.(\d+)(?:\s+\(Claude Code\))?$`)

// SupportsNativeRevertVersion reports whether Claude includes the durable
// rewind control and the fix for rewind racing a queued command.
func SupportsNativeRevertVersion(version string) bool {
	return supportsCLIVersion(version, 329)
}

// SupportsSendNowVersion reports whether the interactive CLI has chat:sendNow.
func SupportsSendNowVersion(version string) bool {
	return supportsCLIVersion(version, 275)
}

func supportsCLIVersion(version string, minPatch int) bool {
	parts := cliVersionPattern.FindStringSubmatch(strings.TrimSpace(version))
	if parts == nil {
		return false
	}
	major, majorErr := strconv.Atoi(parts[1])
	minor, minorErr := strconv.Atoi(parts[2])
	patch, patchErr := strconv.Atoi(parts[3])
	return majorErr == nil && minorErr == nil && patchErr == nil &&
		(major > 2 || major == 2 && (minor > 1 || minor == 1 && patch >= minPatch))
}

// RevertNativeSession rewinds the conversation before the selected user
// message. Claude keeps the original session ID and writes its own resume
// anchor. No replacement prompt or file rewind is sent by this process.
func RevertNativeSession(ctx context.Context, o Options, beforeUserID, latestUserID, predecessorID string, retry bool) error {
	if !uuidPattern.MatchString(o.SessionID) || !uuidPattern.MatchString(beforeUserID) || !uuidPattern.MatchString(latestUserID) ||
		(predecessorID != "" && !uuidPattern.MatchString(predecessorID)) ||
		predecessorID == beforeUserID || predecessorID == latestUserID {
		return errors.New("invalid Claude revert boundary")
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	projects, err := projectsDir(o.ConfigDir)
	if err != nil {
		return err
	}
	projects, err = filepath.Abs(projects)
	if err != nil {
		return err
	}
	configDir := filepath.Dir(projects)
	source, metadata, err := openNativeSearch(configDir, o.SessionID)
	if err != nil {
		return fmt.Errorf("read source Claude session: %w", err)
	}
	defer source.Close()
	cwd := o.Cwd
	if cwd == "" {
		cwd = metadata.Cwd
	}
	if !sameForkDirectory(cwd, metadata.Cwd) {
		return errors.New("Claude revert source has a different working directory")
	}
	history, events, err := NativeHistory(configDir, o.SessionID)
	if err != nil {
		return fmt.Errorf("read Claude history before revert: %w", err)
	}
	if retry && hasClaudeRevertHead(history, beforeUserID) {
		return nil
	}
	if history.ClaudeLatestUserID != latestUserID {
		return ErrNativeRevertStale
	}
	if err := checkClaudeRevertBoundary(events, beforeUserID, predecessorID); err != nil {
		return err
	}
	if err := checkNativeRevertTargets(ctx, source, beforeUserID, latestUserID); err != nil {
		return err
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	started, controlErr := runClaudeRevert(ctx, o.Executable, configDir, cwd, source.Name(), beforeUserID, latestUserID)
	if !started {
		return controlErr
	}
	history, _, verifyErr := NativeHistory(configDir, o.SessionID)
	confirmed := verifyErr == nil && hasClaudeRevertHead(history, beforeUserID)
	if errors.Is(controlErr, ErrNativeRevertStale) || errors.Is(controlErr, ErrNativeRevertUnsupported) {
		if verifyErr == nil && !confirmed {
			return controlErr
		}
		return fmt.Errorf("%w: %v", ErrNativeRevertUncertain, controlErr)
	}
	if confirmed {
		return nil
	}
	if controlErr != nil {
		return fmt.Errorf("%w: %w", ErrNativeRevertUncertain, controlErr)
	}
	if verifyErr != nil {
		return fmt.Errorf("%w: %w", ErrNativeRevertUncertain, verifyErr)
	}
	return fmt.Errorf("%w: Claude did not retain the expected history prefix", ErrNativeRevertUncertain)
}

func checkClaudeRevertBoundary(events []Event, beforeUserID, predecessorID string) error {
	for _, event := range events {
		if event.Kind == "user" && event.NativeAnchor == beforeUserID {
			if !event.NativeParentKnown {
				return ErrNativeRevertUnsupported
			}
			if event.NativeParentAnchor == predecessorID {
				return nil
			}
			break
		}
	}
	return ErrNativeRevertStale
}

// Claude uses the part before the final hyphen when comparing message IDs.
// It may reassign the suffix when splitting a message into its content blocks.
const claudeRevertUUIDPrefix = 24

func checkNativeRevertTargets(ctx context.Context, transcript *os.File, beforeUserID, latestUserID string) error {
	info, err := transcript.Stat()
	if err != nil {
		return err
	}
	beforePrefix, latestPrefix := beforeUserID[:claudeRevertUUIDPrefix], latestUserID[:claudeRevertUUIDPrefix]
	beforeSeen, latestSeen := false, false
	err = scanNativeRewindRows(ctx, transcript, 0, info.Size(), func(line []byte, _ int64) error {
		if !bytes.Contains(line, []byte(beforePrefix)) && !bytes.Contains(line, []byte(latestPrefix)) {
			return nil
		}
		var row struct {
			Type, UUID, SubmitUUID, SentAsUUID string
			SourceUUID                         string `json:"source_uuid"`
			IsSidechain                        bool   `json:"isSidechain"`
			StackedExpansion                   json.RawMessage
			Attachment                         struct {
				Type, UUID, SubmitUUID, SentAsUUID string
			}
		}
		if json.Unmarshal(line, &row) != nil || row.IsSidechain {
			return nil
		}
		if row.Type == "user" && row.UUID == beforeUserID {
			if beforeSeen || len(row.StackedExpansion) > 0 &&
				string(row.StackedExpansion) != "false" && string(row.StackedExpansion) != "null" {
				return ErrNativeRevertUnsupported
			}
			beforeSeen = true
		}
		if row.Type == "user" && row.UUID == latestUserID {
			if latestSeen {
				return ErrNativeRevertUnsupported
			}
			latestSeen = true
		}
		var aliases []string
		switch row.Type {
		case "user":
			aliases = []string{row.UUID, row.SubmitUUID, row.SentAsUUID}
		case "system":
			aliases = []string{row.SubmitUUID, row.SourceUUID}
		case "attachment":
			if row.Attachment.Type == "queued_command" {
				aliases = []string{row.UUID, row.SubmitUUID, row.SentAsUUID, row.Attachment.UUID, row.Attachment.SubmitUUID, row.Attachment.SentAsUUID}
			}
		}
		for _, alias := range aliases {
			if (strings.HasPrefix(alias, beforePrefix) && (row.Type != "user" || row.UUID != beforeUserID)) ||
				(strings.HasPrefix(alias, latestPrefix) && (row.Type != "user" || row.UUID != latestUserID)) {
				return ErrNativeRevertUnsupported
			}
		}
		return nil
	})
	if err != nil {
		return err
	}
	if !beforeSeen || !latestSeen {
		return ErrNativeRevertStale
	}
	return nil
}

func hasClaudeRevertHead(history NativeSession, beforeUserID string) bool {
	// Claude can skip attachment and bookkeeping rows between the last
	// retained message and the selected user message. The durable marker
	// identifies the original target even when its leaf differs from the raw
	// parent validated before the cut.
	return history.ClaudeRewindHead && history.ClaudeRewindCutID == beforeUserID
}

type claudeRevertReply struct {
	Subtype string `json:"subtype"`
	ID      string `json:"request_id"`
	Error   string `json:"error"`
	Result  struct {
		Rewound    bool   `json:"rewound"`
		TargetUUID string `json:"targetMessageUuid"`
		Reason     string `json:"reason"`
	} `json:"response"`
}

func runClaudeRevert(ctx context.Context, executable, configDir, cwd, source, beforeUserID, latestUserID string) (bool, error) {
	if executable == "" {
		executable = "claude"
	}
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	requestID := forkSessionID()
	request, err := json.Marshal(map[string]any{
		"type": "control_request", "request_id": requestID,
		"request": map[string]string{
			"subtype": "rewind_conversation", "target_message_uuid": beforeUserID, "last_seen_user_message_uuid": latestUserID,
		},
	})
	if err != nil {
		return false, err
	}
	cmd := exec.CommandContext(ctx, executable, "--bare", "-p", "--verbose", "--input-format", "stream-json",
		"--output-format", "stream-json", "--resume", source)
	cmd.Dir = cwd
	cmd.Env = append(forkEnvironment(os.Environ(), configDir), "CLAUDE_CODE_DISABLE_DEFERRED_TOOL_RESUME=1")
	cmd.Stdin = bytes.NewReader(append(request, '\n'))
	configureProcess(cmd)
	cmd.Cancel = func() error {
		killProcessTree(cmd)
		return nil
	}
	cmd.WaitDelay = time.Second
	var stderr limitedBuffer
	cmd.Stderr = &stderr
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return false, err
	}
	if err := cmd.Start(); err != nil {
		stdout.Close()
		return false, fmt.Errorf("start Claude rewind: %w", err)
	}
	reply, readErr := readClaudeRevertReply(stdout, requestID)
	waitErr := cmd.Wait()
	if ctx.Err() != nil {
		return true, ctx.Err()
	}
	if waitErr != nil {
		return true, fmt.Errorf("Claude rewind exited: %w: %s", waitErr, strings.TrimSpace(stderr.String()))
	}
	if readErr != nil {
		return true, readErr
	}
	return true, reply.revertError(beforeUserID)
}

func readClaudeRevertReply(stdout io.Reader, requestID string) (claudeRevertReply, error) {
	scanner := bufio.NewScanner(stdout)
	scanner.Buffer(make([]byte, 16<<10), 16<<20)
	var found claudeRevertReply
	for scanner.Scan() {
		var line struct {
			Type     string            `json:"type"`
			Response claudeRevertReply `json:"response"`
		}
		if json.Unmarshal(scanner.Bytes(), &line) == nil && line.Type == "control_response" && line.Response.ID == requestID {
			found = line.Response
		}
	}
	if err := scanner.Err(); err != nil {
		// Keep draining stdout so a child completing its durable write can exit.
		_, _ = io.Copy(io.Discard, stdout)
		return found, err
	}
	if found.ID == "" {
		return found, errors.New("Claude did not acknowledge the rewind request")
	}
	return found, nil
}

func (reply claudeRevertReply) revertError(beforeUserID string) error {
	if reply.Subtype != "success" {
		detail := strings.ToLower(reply.Error)
		if strings.Contains(detail, "unsupported") || strings.Contains(detail, "unknown control request") {
			return ErrNativeRevertUnsupported
		}
		return errors.New("Claude did not accept the rewind control request")
	}
	if reply.Result.Rewound {
		if reply.Result.TargetUUID != beforeUserID {
			return errors.New("Claude acknowledged a different rewind target")
		}
		return nil
	}
	switch reply.Result.Reason {
	case "target_not_found":
		return ErrNativeRevertUnsupported
	case "stale_target", "unseen_later_turn", "turn_running", "commands_queued", "state_changed":
		return ErrNativeRevertStale
	default:
		return errors.New("Claude refused to rewind the conversation")
	}
}
