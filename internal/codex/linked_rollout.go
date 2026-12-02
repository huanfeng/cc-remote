package codex

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"cc-remote/internal/claude"
)

type rolloutReadBounds struct {
	before *uint64
	read   int64
}

type rolloutSegment struct {
	path   string
	before *uint64
}

// Paginated forks and reverts reference an immutable prefix of an older rollout.
type rolloutLineage struct {
	root  *os.Root
	seen  map[string]bool
	files []string
}

func nativeRolloutLineage(root *os.Root, path string, metadata claude.NativeSession) ([]rolloutSegment, error) {
	lineage := rolloutLineage{root: root, seen: map[string]bool{}}
	return lineage.resolve(path, metadata, nil)
}

func (r *rolloutLineage) resolve(path string, metadata claude.NativeSession, before *uint64) ([]rolloutSegment, error) {
	if r.seen[path] || len(r.seen) >= 64 {
		return nil, errors.New("invalid Codex history chain")
	}
	r.seen[path] = true
	var lineage []rolloutSegment
	parentID, cutoff := metadata.CodexHistoryBaseID, metadata.CodexHistoryBaseOrdinal
	legacy := cutoff == nil
	if legacy && metadata.ForkedFromID != "" && metadata.ForkedFromOrdinal != nil && *metadata.ForkedFromOrdinal > 0 {
		parentID, cutoff = metadata.ForkedFromID, metadata.ForkedFromOrdinal
	}
	if cutoff != nil {
		if !nativeUUID.MatchString(parentID) || *cutoff == 0 {
			return nil, errors.New("invalid Codex history base")
		}
		parentPath, parentMeta, err := r.rollout(parentID, legacy)
		if err != nil {
			return nil, fmt.Errorf("read Codex history base: %w", err)
		}
		if before != nil && *before < *cutoff {
			cutoff = before
		}
		lineage, err = r.resolve(parentPath, parentMeta, cutoff)
		if err != nil {
			return nil, err
		}
	}
	return append(lineage, rolloutSegment{path, before}), nil
}

func readLinkedRollout(root *os.Root, path string, metadata claude.NativeSession) (claude.NativeSession, []claude.Event, error) {
	lineage, err := nativeRolloutLineage(root, path, metadata)
	if err != nil {
		return claude.NativeSession{}, nil, err
	}
	var session claude.NativeSession
	var events []claude.Event
	remaining := nativeHistoryLimit
	turn := nativeForkTurn{priorKnown: true}
	for _, segment := range lineage {
		if remaining <= 0 {
			metadata.Truncated = true
			return metadata, events, nil
		}
		// A fork may cut through a turn. Its child cannot finish that turn.
		if turn.active != "" {
			turn.active, turn.priorKnown = "", false
		}
		bounds := rolloutReadBounds{before: segment.before}
		part, rows, err := readRolloutSegment(root, segment.path, remaining, &turn, &bounds)
		if err != nil {
			return claude.NativeSession{}, nil, err
		}
		remaining -= bounds.read
		if part.ID == "" {
			// The cutoff can lie entirely in an ancestor of this segment.
			continue
		}
		part.Truncated = part.Truncated || session.Truncated
		if part.LastConversationAt == "" {
			part.LastConversationAt, part.ConversationTimeEstimated = session.LastConversationAt, session.ConversationTimeEstimated
			if part.Title == "Codex session" && session.Title != "" {
				part.Title = session.Title
			}
		}
		session, events = part, append(events, rows...)
	}
	return session, events, nil
}

func readRolloutSegment(root *os.Root, path string, limit int64, turn *nativeForkTurn, bounds *rolloutReadBounds) (claude.NativeSession, []claude.Event, error) {
	f, err := openNative(root, path)
	if err != nil {
		return claude.NativeSession{}, nil, err
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return claude.NativeSession{}, nil, err
	}
	return parseNativeFrom(f, info, true, limit, newNativeSession(info), 0, turn, bounds)
}

func (r *rolloutLineage) rollout(id string, legacy bool) (string, claude.NativeSession, error) {
	if r.files == nil {
		active, err := nativeFiles(r.root)
		if err != nil {
			return "", claude.NativeSession{}, err
		}
		archived, err := nativeFilesIn(r.root, "archived_sessions")
		if err != nil {
			return "", claude.NativeSession{}, err
		}
		r.files = append(active, archived...)
	}
	for _, path := range r.files {
		ids := nativeRolloutIDs.FindStringSubmatch(filepath.Base(path))
		if ids == nil {
			continue
		}
		physicalID := ids[1]
		if ids[2] != "" {
			physicalID = ids[2]
		}
		if strings.EqualFold(physicalID, id) {
			metadata, err := nativeMetadataCache.metadata(r.root, path)
			if err == nil && strings.EqualFold(metadata.ID, ids[1]) {
				return path, metadata, nil
			}
		}
	}
	if legacy {
		// Older fork records identify the parent thread rather than its rollout.
		return nativeHistoryPath(context.Background(), r.root, id)
	}
	return "", claude.NativeSession{}, os.ErrNotExist
}
