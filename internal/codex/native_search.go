package codex

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"

	"cc-remote/internal/claude"
)

// SearchNative scans user and assistant messages across the whole rollout.
func SearchNative(ctx context.Context, configDir, id string, visit func(claude.Event, string) bool) (claude.NativeSession, error) {
	root, path, session, err := openNativeSearch(ctx, configDir, id)
	if err != nil {
		return claude.NativeSession{}, err
	}
	defer root.Close()
	return session, scanNativeRolloutMessages(ctx, root, path, session, visit)
}

// NativeSearchContext returns messages around a search hit and its index.
func NativeSearchContext(ctx context.Context, configDir, id, cursor string) (claude.NativeSession, []claude.Event, int, error) {
	root, path, session, err := openNativeSearch(ctx, configDir, id)
	if err != nil {
		return claude.NativeSession{}, nil, 0, err
	}
	defer root.Close()
	lineage, err := nativeRolloutLineage(root, path, session)
	if err != nil {
		return session, nil, 0, err
	}
	segment := lineage[len(lineage)-1]
	if index, token, ok := strings.Cut(cursor, ":"); ok {
		i, err := strconv.Atoi(index)
		if err != nil || i < 0 || i >= len(lineage)-1 {
			return session, nil, 0, os.ErrNotExist
		}
		segment, cursor = lineage[i], token
	}
	f, err := openNative(root, segment.path)
	if err != nil {
		return session, nil, 0, err
	}
	defer f.Close()
	events, focus, err := claude.ReadNativeMessageContext(ctx, f, decodeCodexSearchMessages(segment.before), cursor)
	return session, events, focus, err
}

func openNativeSearch(ctx context.Context, configDir, id string) (*os.Root, string, claude.NativeSession, error) {
	if err := ctx.Err(); err != nil {
		return nil, "", claude.NativeSession{}, err
	}
	if !nativeUUID.MatchString(id) {
		return nil, "", claude.NativeSession{}, errors.New("invalid Codex session UUID")
	}
	root, err := nativeRoot(configDir)
	if err != nil {
		return nil, "", claude.NativeSession{}, err
	}
	path, session, err := nativeHistoryPath(ctx, root, id)
	if err != nil {
		root.Close()
		return nil, "", claude.NativeSession{}, err
	}
	if title := nativeTitles(root)[strings.ToLower(session.ID)]; title != "" {
		session.Title = title
	}
	return root, path, session, nil
}

// SearchNativeAll resolves each eligible rollout once for a host-wide search.
func SearchNativeAll(ctx context.Context, configDir string, include func(claude.NativeSession) bool, visit func(claude.NativeSession, claude.Event, string) bool) error {
	root, err := nativeRoot(configDir)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	defer root.Close()
	paths, err := nativeFiles(root)
	if err != nil {
		return err
	}
	type candidate struct {
		path         string
		session      claude.NativeSession
		matchingName bool
	}
	titles := nativeTitles(root)
	active := nativeActiveRollouts(ctx, root)
	revised := revisedNativeThreads(paths)
	candidates := make([]candidate, 0, len(paths))
	seen := make(map[string]int, len(paths))
	for _, path := range paths {
		if err := ctx.Err(); err != nil {
			return err
		}
		session, err := nativeMetadataCache.metadata(root, path)
		if err != nil || !nativeUUID.MatchString(session.ID) {
			continue
		}
		id := strings.ToLower(session.ID)
		if !isSelectedNativeRollout(path, id, active, revised) {
			continue
		}
		if title := titles[id]; title != "" {
			session.Title = title
		}
		next := candidate{path, session, strings.Contains(strings.ToLower(filepath.Base(path)), id)}
		if index, duplicate := seen[id]; duplicate {
			if next.matchingName && !candidates[index].matchingName {
				candidates[index] = next
			}
		} else {
			seen[id] = len(candidates)
			candidates = append(candidates, next)
		}
	}
	sort.SliceStable(candidates, func(i, j int) bool {
		return nativeSessionTime(candidates[i].session).After(nativeSessionTime(candidates[j].session))
	})
	var scanError error
	for _, item := range candidates {
		if err := ctx.Err(); err != nil {
			return err
		}
		if !include(item.session) {
			continue
		}
		keepGoing := true
		err = scanNativeRolloutMessages(ctx, root, item.path, item.session, func(event claude.Event, cursor string) bool {
			keepGoing = visit(item.session, event, cursor)
			return keepGoing
		})
		if err != nil && !errors.Is(err, os.ErrNotExist) {
			scanError = errors.Join(scanError, err)
		}
		if !keepGoing {
			return scanError
		}
	}
	return scanError
}

func scanNativeRolloutMessages(ctx context.Context, root *os.Root, path string, session claude.NativeSession, visit func(claude.Event, string) bool) error {
	lineage, err := nativeRolloutLineage(root, path, session)
	if err != nil {
		return err
	}
	for index, segment := range lineage {
		f, err := openNative(root, segment.path)
		if err != nil {
			return err
		}
		prefix := ""
		if index < len(lineage)-1 {
			prefix = strconv.Itoa(index) + ":"
		}
		keepGoing := true
		err = claude.ScanNativeMessages(ctx, f, decodeCodexSearchMessages(segment.before), func(event claude.Event, token string) bool {
			keepGoing = visit(event, prefix+token)
			return keepGoing
		})
		f.Close()
		if err != nil || !keepGoing {
			return err
		}
	}
	return nil
}

func decodeCodexSearchMessages(before *uint64) func([]byte) []claude.Event {
	return func(line []byte) []claude.Event {
		var r rolloutRecord
		if json.Unmarshal(line, &r) != nil || r.Type != "response_item" || r.Payload.Type != "message" ||
			before != nil && (r.Ordinal == nil || *r.Ordinal >= *before) {
			return nil
		}
		event, ok := r.message()
		if !ok {
			return nil
		}
		event.CreatedAt = nativeTimestamp(r.Timestamp)
		return []claude.Event{event}
	}
}
