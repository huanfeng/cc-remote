// Package codex reads local Codex rollout transcripts.
package codex

import (
	"bufio"
	"bytes"
	"container/list"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"sort"
	"strings"
	"sync"
	"time"

	"cc-remote/internal/claude"
	_ "modernc.org/sqlite"
)

const nativeHistoryLimit int64 = 64 << 20
const nativeFileLimit = 5000

const nativeUUIDPattern = `[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}`

var nativeUUID = regexp.MustCompile(`(?i)^` + nativeUUIDPattern + `$`)
var nativeRolloutIDs = regexp.MustCompile(`(?i)-(` + nativeUUIDPattern + `)(?:_(` + nativeUUIDPattern + `))?\.jsonl$`)
var nativeStateDatabase = regexp.MustCompile(`^state_[0-9]+\.sqlite$`)

type nativeMetadataKey struct {
	home, path string
}

type nativeMetadataEntry struct {
	key      nativeMetadataKey
	info     fs.FileInfo
	session  claude.NativeSession
	events   []claude.Event
	weight   int64
	prefix   []byte
	complete bool
	forkTurn nativeForkTurn
}

type nativeMetadataStore struct {
	sync.Mutex
	entries map[nativeMetadataKey]*list.Element
	order   list.List // least recently used first
	bytes   int64
}

var nativeMetadataCache nativeMetadataStore
var nativeHistoryCache nativeMetadataStore

// metadata opens through the confined root even on cache hits, so removed files
// and paths replaced with symlinks cannot resurrect a cached session. The lock
// also avoids duplicate metadata reads by concurrent polling requests.
func (c *nativeMetadataStore) metadata(root *os.Root, path string) (claude.NativeSession, error) {
	s, _, err := c.read(root, path, false)
	return s, err
}

func (c *nativeMetadataStore) read(root *os.Root, path string, history bool) (claude.NativeSession, []claude.Event, error) {
	f, err := openNative(root, path)
	if err != nil {
		return claude.NativeSession{}, nil, err
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return claude.NativeSession{}, nil, err
	}
	key := nativeMetadataKey{home: root.Name(), path: filepath.ToSlash(filepath.Clean(path))}
	c.Lock()
	defer c.Unlock()
	if c.entries == nil {
		c.entries = make(map[nativeMetadataKey]*list.Element)
	}
	var previous *nativeMetadataEntry
	prefix := make([]byte, min(info.Size(), 256))
	_, _ = f.ReadAt(prefix, 0)
	if e := c.entries[key]; e != nil {
		cached := e.Value.(nativeMetadataEntry)
		if cached.info.Size() == info.Size() && cached.info.ModTime().Equal(info.ModTime()) && os.SameFile(cached.info, info) {
			c.order.MoveToBack(e)
			return cached.session, cached.events[:len(cached.events):len(cached.events)], nil
		}
		c.order.Remove(e)
		c.bytes -= cached.weight
		delete(c.entries, key)
		if history && cached.complete && cached.forkTurn.active == "" && info.Size() > cached.info.Size() && os.SameFile(cached.info, info) && len(prefix) >= len(cached.prefix) && bytes.Equal(prefix[:len(cached.prefix)], cached.prefix) {
			previous = &cached
		}
	}
	var session claude.NativeSession
	var events []claude.Event
	forkTurn := nativeForkTurn{priorKnown: true}
	if previous != nil && !previous.session.Truncated && info.Size() <= nativeHistoryLimit {
		seed := previous.session
		if seed.UpdatedAt == previous.info.ModTime().UTC().Format(time.RFC3339Nano) {
			seed.UpdatedAt = info.ModTime().UTC().Format(time.RFC3339Nano)
		}
		forkTurn = previous.forkTurn
		session, events, err = parseNativeFrom(f, info, true, nativeHistoryLimit, seed, previous.info.Size(), &forkTurn, nil)
		events = append(previous.events[:len(previous.events):len(previous.events)], events...)
	} else if history {
		session, events, err = parseNativeFrom(f, info, true, nativeHistoryLimit, newNativeSession(info), 0, &forkTurn, nil)
	} else {
		session, events, err = parseNative(f, info, history, nativeHistoryLimit)
	}
	if err != nil {
		return claude.NativeSession{}, nil, err
	}
	// Keep the fingerprint from before parsing. If a writer appends during the
	// read, the next poll sees a mismatch and reads the transcript again.
	var weight int64
	for _, ev := range events {
		weight += int64(len(ev.Text)+len(ev.Payload)+len(ev.CreatedAt)+len(ev.NativeAnchor)+len(ev.NativeParentAnchor)) + 136
	}
	var last [1]byte
	_, _ = f.ReadAt(last[:], info.Size()-1)
	c.entries[key] = c.order.PushBack(nativeMetadataEntry{key: key, info: info, session: session, events: events, weight: weight, prefix: prefix, complete: last[0] == '\n', forkTurn: forkTurn})
	c.bytes += weight
	maxEntries := nativeFileLimit
	if history {
		maxEntries = 8
	}
	for len(c.entries) > maxEntries || history && c.bytes > nativeHistoryLimit && len(c.entries) > 1 {
		oldest := c.order.Front()
		c.bytes -= oldest.Value.(nativeMetadataEntry).weight
		delete(c.entries, oldest.Value.(nativeMetadataEntry).key)
		c.order.Remove(oldest)
	}
	return session, events[:len(events):len(events)], nil
}

// nativeRoot confines all reads to the selected Codex home, including when a
// directory entry changes between enumeration and opening a transcript.
func nativeRoot(configDir string) (*os.Root, error) {
	if configDir == "" {
		configDir = os.Getenv("CODEX_HOME")
	}
	if configDir == "" {
		home, err := os.UserHomeDir()
		if err != nil {
			return nil, err
		}
		configDir = filepath.Join(home, ".codex")
	}
	configDir, err := filepath.Abs(configDir)
	if err != nil {
		return nil, err
	}
	info, err := os.Lstat(configDir)
	if err != nil {
		return nil, err
	}
	if info.Mode()&os.ModeSymlink != 0 {
		return nil, errors.New("Codex home must not be a symlink")
	}
	return os.OpenRoot(configDir)
}

func nativeFiles(root *os.Root) ([]string, error) {
	return nativeFilesIn(root, "sessions")
}

func nativeFilesIn(root *os.Root, dir string) ([]string, error) {
	var files []string
	err := fs.WalkDir(root.FS(), dir, func(path string, d fs.DirEntry, err error) error {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		if err != nil {
			return err
		}
		if d.Type()&os.ModeSymlink != 0 {
			return nil
		}
		if d.IsDir() {
			return nil
		}
		if d.Type().IsRegular() && strings.HasPrefix(d.Name(), "rollout-") && strings.HasSuffix(d.Name(), ".jsonl") {
			files = append(files, path)
			if len(files) == nativeFileLimit {
				return fs.SkipAll
			}
		}
		return nil
	})
	return files, err
}

func openNative(root *os.Root, path string) (*os.File, error) {
	// WalkDir never follows symlinks; recheck each component before opening.
	parts := strings.Split(filepath.ToSlash(path), "/")
	for i := range parts {
		info, err := root.Lstat(strings.Join(parts[:i+1], "/"))
		if err != nil {
			return nil, err
		}
		if info.Mode()&os.ModeSymlink != 0 {
			return nil, errors.New("symlink in Codex transcript path")
		}
	}
	f, err := root.Open(path)
	if err != nil {
		return nil, err
	}
	info, err := f.Stat()
	if err != nil || !info.Mode().IsRegular() {
		f.Close()
		if err == nil {
			err = errors.New("Codex transcript is not a regular file")
		}
		return nil, err
	}
	return f, nil
}

// openNativeState opens the versioned Codex state database read-only, including its WAL.
func openNativeState(root *os.Root) *sql.DB {
	entries, _ := fs.ReadDir(root.FS(), ".")
	var database string
	var version int
	for _, entry := range entries {
		var n int
		if entry.Type().IsRegular() && nativeStateDatabase.MatchString(entry.Name()) {
			_, _ = fmt.Sscanf(entry.Name(), "state_%d.sqlite", &n)
			if n > version {
				version, database = n, entry.Name()
			}
		}
	}
	if database == "" {
		return nil
	}
	path := filepath.Join(root.Name(), database)
	u := url.URL{Scheme: "file", Path: filepath.ToSlash(path)}
	if !strings.HasPrefix(u.Path, "/") {
		u.Path = "/" + u.Path
	}
	u.RawQuery = url.Values{"mode": {"ro"}, "_pragma": {"query_only(1)", "busy_timeout(1000)"}}.Encode()
	db, _ := sql.Open("sqlite", u.String())
	return db
}

// nativeTitles reads the Codex-maintained session index. An index entry is only
// used after its UUID has been matched to a discovered rollout.
func nativeTitles(root *os.Root) map[string]string {
	titles := make(map[string]string)
	if db := openNativeState(root); db != nil {
		rows, err := db.Query("SELECT id, COALESCE(NULLIF(name, ''), title) FROM threads")
		if err != nil {
			rows, err = db.Query("SELECT id, title FROM threads")
		}
		if err == nil {
			for rows.Next() {
				var id, title string
				if rows.Scan(&id, &title) == nil && nativeUUID.MatchString(id) && strings.TrimSpace(title) != "" {
					titles[strings.ToLower(id)] = strings.TrimSpace(title)
				}
			}
			rows.Close()
		}
		db.Close()
	}
	f, err := openNative(root, "session_index.jsonl")
	if err != nil {
		return titles
	}
	defer f.Close()
	scanner := bufio.NewScanner(io.LimitReader(f, nativeHistoryLimit))
	scanner.Buffer(make([]byte, 64<<10), 1<<20)
	for scanner.Scan() {
		var record struct {
			ID    string `json:"id"`
			Title string `json:"thread_name"`
		}
		if json.Unmarshal(scanner.Bytes(), &record) == nil && nativeUUID.MatchString(record.ID) {
			if title := strings.TrimSpace(record.Title); title != "" {
				titles[strings.ToLower(record.ID)] = title
			}
		}
	}
	return titles
}

func nativeActiveRollouts(ctx context.Context, root *os.Root) map[string]string {
	paths := make(map[string]string)
	db := openNativeState(root)
	if db == nil {
		return paths
	}
	defer db.Close()
	rows, err := db.QueryContext(ctx, "SELECT id, rollout_path FROM threads")
	if err != nil {
		return paths
	}
	defer rows.Close()
	for rows.Next() {
		var id, path string
		if rows.Scan(&id, &path) == nil && nativeUUID.MatchString(id) && path != "" {
			paths[strings.ToLower(id)] = nativeRelativeRollout(root, path)
		}
	}
	return paths
}

// A selected path outside sessions still counts as a selection, so superseded
// rollouts cannot replace an archived or otherwise unavailable current path.
func nativeRelativeRollout(root *os.Root, path string) string {
	rel, err := filepath.Rel(normalizeNativePath(root.Name()), normalizeNativePath(path))
	rel = filepath.ToSlash(rel)
	if err != nil || !filepath.IsLocal(rel) || !strings.HasPrefix(rel, "sessions/") {
		return ""
	}
	return rel
}

func nativeActiveRollout(ctx context.Context, root *os.Root, id string) (string, bool) {
	db := openNativeState(root)
	if db == nil {
		return "", false
	}
	defer db.Close()
	var path string
	if err := db.QueryRowContext(ctx, "SELECT rollout_path FROM threads WHERE id = ?", strings.ToLower(id)).Scan(&path); err != nil || path == "" {
		return "", false
	}
	return nativeRelativeRollout(root, path), true
}

func normalizeNativePath(path string) string {
	if runtime.GOOS == "windows" {
		if strings.HasPrefix(strings.ToUpper(path), `\\?\UNC\`) {
			return `\\` + path[len(`\\?\UNC\`):]
		}
		if local, ok := strings.CutPrefix(path, `\\?\`); ok && len(filepath.VolumeName(local)) == 2 {
			return local
		}
	}
	return path
}

func revisedNativeThreads(files []string) map[string]bool {
	ids := map[string]bool{}
	for _, path := range files {
		if idsInName := nativeRolloutIDs.FindStringSubmatch(filepath.Base(path)); idsInName != nil && idsInName[2] != "" {
			ids[strings.ToLower(idsInName[1])] = true
		}
	}
	return ids
}

func isSelectedNativeRollout(path, id string, active map[string]string, revised map[string]bool) bool {
	if selected, ok := active[id]; ok {
		return selected == path || runtime.GOOS == "windows" && strings.EqualFold(selected, path)
	}
	return !revised[id]
}

// ListNative lists Codex sessions and their titles from the local session index.
func ListNative(configDir string) ([]claude.NativeSession, error) {
	root, err := nativeRoot(configDir)
	if errors.Is(err, os.ErrNotExist) {
		return []claude.NativeSession{}, nil
	}
	if err != nil {
		return nil, err
	}
	defer root.Close()
	files, err := nativeFiles(root)
	if err != nil {
		return nil, err
	}
	out := make([]claude.NativeSession, 0, len(files))
	titles := nativeTitles(root)
	active := nativeActiveRollouts(context.Background(), root)
	revised := revisedNativeThreads(files)
	seen := make(map[string]int)
	for _, path := range files {
		s, err := nativeMetadataCache.metadata(root, path)
		if err != nil || !nativeUUID.MatchString(s.ID) {
			continue
		}
		key := strings.ToLower(s.ID)
		if !isSelectedNativeRollout(path, key, active, revised) {
			continue
		}
		if title := titles[key]; title != "" {
			s.Title = title
		}
		if i, ok := seen[key]; ok {
			if nativeSessionTime(s).After(nativeSessionTime(out[i])) {
				out[i] = s
			}
		} else {
			seen[key] = len(out)
			out = append(out, s)
		}
	}
	sort.Slice(out, func(i, j int) bool {
		a, b := nativeSessionTime(out[i]), nativeSessionTime(out[j])
		if !a.Equal(b) {
			return a.After(b)
		}
		return out[i].ID < out[j].ID
	})
	return out, nil
}

var nativeDateDir = regexp.MustCompile(`^sessions/(\d{4}(?:/\d{2}){0,2})$`)

// ListNativeSince lists the threads that may have been created at or after
// since, without titles. Codex files a rollout under the local date its thread
// began, so older folders are skipped unread. The caller filters by CreatedAt.
func ListNativeSince(configDir string, since time.Time) ([]claude.NativeSession, error) {
	root, err := nativeRoot(configDir)
	if errors.Is(err, os.ErrNotExist) {
		return []claude.NativeSession{}, nil
	}
	if err != nil {
		return nil, err
	}
	defer root.Close()
	// Two days of slack covers any time zone between the folder and since.
	oldest := since.Add(-48 * time.Hour).Format("2006/01/02")
	var out []claude.NativeSession
	seen := map[string]bool{}
	err = fs.WalkDir(root.FS(), "sessions", func(path string, d fs.DirEntry, err error) error {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		if err != nil {
			return err
		}
		if d.IsDir() {
			if m := nativeDateDir.FindStringSubmatch(path); m != nil && m[1] < oldest[:len(m[1])] {
				return fs.SkipDir
			}
			return nil
		}
		if !d.Type().IsRegular() || !strings.HasPrefix(d.Name(), "rollout-") || !strings.HasSuffix(d.Name(), ".jsonl") {
			return nil
		}
		s, err := nativeMetadataCache.metadata(root, path)
		if err != nil || !nativeUUID.MatchString(s.ID) || seen[strings.ToLower(s.ID)] {
			return nil
		}
		seen[strings.ToLower(s.ID)] = true
		out = append(out, s)
		return nil
	})
	return out, err
}

// NativeMetadata finds the recorded thread without reading conversation events.
func NativeMetadata(ctx context.Context, configDir, id string) (claude.NativeSession, error) {
	if !nativeUUID.MatchString(id) {
		return claude.NativeSession{}, os.ErrNotExist
	}
	root, err := nativeRoot(configDir)
	if err != nil {
		return claude.NativeSession{}, err
	}
	defer root.Close()
	_, session, err := nativeHistoryPath(ctx, root, id)
	return session, err
}

// NativeHistory returns response items as the shared Claude history event shape.
func NativeHistory(configDir, id string) (claude.NativeSession, []claude.Event, error) {
	if !nativeUUID.MatchString(id) {
		return claude.NativeSession{}, nil, errors.New("invalid Codex session UUID")
	}
	root, err := nativeRoot(configDir)
	if err != nil {
		return claude.NativeSession{}, nil, err
	}
	defer root.Close()
	path, meta, err := nativeHistoryPath(context.Background(), root, id)
	if err != nil {
		return claude.NativeSession{}, nil, err
	}
	var s claude.NativeSession
	var events []claude.Event
	if meta.CodexHistoryBaseOrdinal != nil || meta.ForkedFromOrdinal != nil && meta.ForkedFromID != "" {
		s, events, err = readLinkedRollout(root, path, meta)
	} else {
		s, events, err = nativeHistoryCache.read(root, path, true)
	}
	if err == nil {
		if title := nativeTitles(root)[strings.ToLower(s.ID)]; title != "" {
			s.Title = title
		}
	}
	return s, events, err
}

func nativeHistoryPath(ctx context.Context, root *os.Root, id string) (string, claude.NativeSession, error) {
	if err := ctx.Err(); err != nil {
		return "", claude.NativeSession{}, err
	}
	if path, ok := nativeActiveRollout(ctx, root, id); ok {
		if path == "" {
			return "", claude.NativeSession{}, os.ErrNotExist
		}
		session, err := nativeMetadataCache.metadata(root, path)
		if err != nil {
			return "", claude.NativeSession{}, err
		}
		if !strings.EqualFold(session.ID, id) {
			return "", claude.NativeSession{}, errors.New("Codex selected rollout belongs to another thread")
		}
		return path, session, nil
	}
	files, err := nativeFiles(root)
	if err != nil {
		return "", claude.NativeSession{}, err
	}
	if revisedNativeThreads(files)[strings.ToLower(id)] {
		return "", claude.NativeSession{}, errors.New("could not resolve the active Codex rollout")
	}
	// Normal rollout filenames contain the UUID. Try those first so opening a
	// session does not parse metadata for unrelated files on a cold cache. Keep
	// the metadata fallback for older or renamed transcripts.
	for _, matchingName := range []bool{true, false} {
		for _, path := range files {
			if err := ctx.Err(); err != nil {
				return "", claude.NativeSession{}, err
			}
			if strings.Contains(strings.ToLower(filepath.Base(path)), strings.ToLower(id)) != matchingName {
				continue
			}
			// Metadata remains authoritative, even for a matching filename.
			s, err := nativeMetadataCache.metadata(root, path)
			if err != nil || !strings.EqualFold(s.ID, id) {
				continue
			}
			return path, s, nil
		}
	}
	return "", claude.NativeSession{}, os.ErrNotExist
}

type rolloutRecord struct {
	Type      string  `json:"type"`
	Timestamp string  `json:"timestamp"`
	Ordinal   *uint64 `json:"ordinal"`
	Payload   struct {
		Type              string  `json:"type"`
		ID                string  `json:"id"`
		TurnID            string  `json:"turn_id"`
		ForkedFromID      string  `json:"forked_from_id"`
		ForkedFromOrdinal *uint64 `json:"forked_from_ordinal_exclusive"`
		Cwd               string  `json:"cwd"`
		Timestamp         string  `json:"timestamp"`
		Title             string  `json:"title"`
		SessionTitle      string  `json:"session_title"`
		ModelProvider     string  `json:"model_provider"`
		HistoryMode       string  `json:"history_mode"`
		HistoryBase       *struct {
			RolloutID string `json:"thread_id"`
			End       uint64 `json:"end_ordinal_exclusive"`
		} `json:"history_base"`
		Role      string          `json:"role"`
		Content   json.RawMessage `json:"content"`
		Name      string          `json:"name"`
		CallID    string          `json:"call_id"`
		Arguments json.RawMessage `json:"arguments"`
		Output    json.RawMessage `json:"output"`
		IsError   bool            `json:"is_error"`
		Message   string          `json:"message"`
	} `json:"payload"`
}

func readNative(root *os.Root, path string, history bool, limit int64) (claude.NativeSession, []claude.Event, error) {
	f, err := openNative(root, path)
	if err != nil {
		return claude.NativeSession{}, nil, err
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return claude.NativeSession{}, nil, err
	}
	return parseNative(f, info, history, limit)
}

func newNativeSession(info fs.FileInfo) claude.NativeSession {
	return claude.NativeSession{Provider: "codex", Title: "Codex session", UpdatedAt: info.ModTime().UTC().Format(time.RFC3339Nano)}
}

func parseNative(f *os.File, info fs.FileInfo, history bool, limit int64) (claude.NativeSession, []claude.Event, error) {
	forkTurn := nativeForkTurn{priorKnown: true}
	return parseNativeFrom(f, info, history, limit, newNativeSession(info), 0, &forkTurn, nil)
}

func parseNativeFrom(f *os.File, info fs.FileInfo, history bool, limit int64, s claude.NativeSession, offset int64, forkTurn *nativeForkTurn, bounds *rolloutReadBounds) (claude.NativeSession, []claude.Event, error) {
	var events []claude.Event
	customTitle, userTitle := s.Title != "Codex session", false
	hasConversation := s.LastConversationAt != ""
	noteActivity := func(stamp string) {
		hasConversation = true
		if stamp = nativeTimestamp(stamp); stamp != "" {
			a, _ := time.Parse(time.RFC3339Nano, stamp)
			b, _ := time.Parse(time.RFC3339Nano, s.LastConversationAt)
			if s.ConversationTimeEstimated || a.After(b) {
				s.LastConversationAt = stamp
				s.ConversationTimeEstimated = false
			}
		}
	}
	var reader io.Reader = io.NewSectionReader(f, offset, min(limit, info.Size()-offset))
	if !history {
		// Listing is polled frequently. Read only bounded metadata windows,
		// including the tail where a later rename or recent timestamp appears.
		const window = 256 << 10
		reader = io.NewSectionReader(f, 0, window)
		if info.Size() > window {
			start := max(int64(window), info.Size()-window)
			tail := io.NewSectionReader(f, start, info.Size()-start)
			if start > window {
				// Discard a partial first tail line without reading past the window.
				buffered := bufio.NewReader(tail)
				for {
					_, err := buffered.ReadSlice('\n')
					if err != bufio.ErrBufferFull {
						break
					}
				}
				reader = io.MultiReader(reader, strings.NewReader("\n"), buffered)
			} else {
				reader = io.MultiReader(reader, tail)
			}
		}
	}
	scanner := bufio.NewScanner(reader)
	scanner.Buffer(make([]byte, 64<<10), int(limit)+1)
	reachedBoundary := false
	for scanner.Scan() {
		if bounds != nil {
			bounds.read += int64(len(scanner.Bytes()) + 1)
		}
		var r rolloutRecord
		if json.Unmarshal(scanner.Bytes(), &r) != nil {
			continue
		}
		if bounds != nil && bounds.before != nil {
			if r.Ordinal == nil {
				return s, nil, errors.New("linked Codex rollout entry is missing its ordinal")
			}
			if *r.Ordinal >= *bounds.before {
				reachedBoundary = true
				break
			}
		}
		p := r.Payload
		if history && r.Type == "event_msg" {
			forkTurn.observe(p.Type, p.TurnID, events)
		}
		if r.Type == "session_meta" {
			if s.CreatedAt == "" {
				s.CreatedAt = nativeTimestamp(p.Timestamp)
				if s.CreatedAt == "" {
					s.CreatedAt = nativeTimestamp(r.Timestamp)
				}
			}
			if nativeUUID.MatchString(p.ID) && s.ID == "" {
				s.ID = p.ID
				s.ModelProvider = p.ModelProvider
				s.CodexHistoryMode = p.HistoryMode
				if p.HistoryBase != nil {
					s.CodexHistoryBaseID, s.CodexHistoryBaseOrdinal = p.HistoryBase.RolloutID, &p.HistoryBase.End
				}
				s.ForkedFromID, s.ForkedFromOrdinal = p.ForkedFromID, p.ForkedFromOrdinal
			}
			if p.Cwd != "" {
				s.Cwd = p.Cwd
			}
			if p.Timestamp != "" {
				s.UpdatedAt = p.Timestamp
			} else if r.Timestamp != "" {
				s.UpdatedAt = r.Timestamp
			}
		}
		if r.Timestamp != "" {
			s.UpdatedAt = r.Timestamp
		}
		if p.Title != "" || p.SessionTitle != "" {
			if r.Type == "session_meta" || r.Type == "session_title" || r.Type == "event_msg" && (p.Type == "session_title" || p.Type == "session_renamed") {
				s.Title = p.Title
				if p.SessionTitle != "" {
					s.Title = p.SessionTitle
				}
				customTitle = true
			}
		}
		// event_msg user_message/agent_message mirror response_item messages.
		// Some versions only timestamp these mirrors, so retain their source time
		// without duplicating the visible response_item history.
		if r.Type == "event_msg" && (p.Type == "user_message" || p.Type == "agent_message") && meaningfulNativeText(p.Message) {
			noteActivity(r.Timestamp)
		}
		if r.Type != "response_item" {
			continue
		}
		var ev claude.Event
		switch p.Type {
		case "reasoning", "custom_tool_call", "custom_tool_call_output":
			// These execution records have no shared visible event shape yet.
			noteActivity(r.Timestamp)
			continue
		case "message":
			var ok bool
			ev, ok = r.message()
			if !ok {
				continue
			}
			if p.Role == "user" && !customTitle && !userTitle {
				title := []rune(strings.Join(strings.Fields(ev.Text), " "))
				if len(title) > 80 {
					title = title[:80]
				}
				s.Title, userTitle = string(title), true
			}
		case "function_call":
			var input any
			var arguments string
			if json.Unmarshal(p.Arguments, &arguments) == nil {
				if json.Unmarshal([]byte(arguments), &input) != nil {
					input = arguments
				}
			} else if json.Unmarshal(p.Arguments, &input) != nil {
				input = string(p.Arguments)
			}
			payload, _ := json.Marshal(map[string]any{"id": p.CallID, "name": p.Name, "input": input})
			ev = claude.Event{Kind: "tool", Payload: payload}
		case "function_call_output":
			var content any
			if json.Unmarshal(p.Output, &content) != nil {
				content = string(p.Output)
			}
			text, ok := content.(string)
			if !ok {
				text = string(p.Output)
			}
			payload, _ := json.Marshal(map[string]any{"tool_use_id": p.CallID, "content": content, "is_error": p.IsError})
			ev = claude.Event{Kind: "tool_result", Text: text, Payload: payload}
		default:
			continue
		}
		ev.CreatedAt = nativeTimestamp(r.Timestamp)
		noteActivity(r.Timestamp)
		if history {
			if forkTurn.active == "" && (ev.Kind == "user" || ev.Kind == "assistant") {
				forkTurn.priorKnown = false
			}
			events = append(events, ev)
		}
	}
	s.Truncated = history && !reachedBoundary && info.Size()-offset > limit
	if history {
		s.CodexLatestTurnID = ""
		if !s.Truncated && forkTurn.active == "" && forkTurn.priorKnown {
			s.CodexLatestTurnID = forkTurn.prior
		}
	}
	if hasConversation && (s.LastConversationAt == "" || s.ConversationTimeEstimated) {
		s.LastConversationAt = info.ModTime().UTC().Format(time.RFC3339Nano)
		s.ConversationTimeEstimated = true
	}
	if s.Truncated {
		// History retains its existing size bound; metadata windows still give
		// the recent source activity even when visible events were truncated.
		if recent, _, err := parseNative(f, info, false, limit); err == nil {
			s.LastConversationAt, s.ConversationTimeEstimated = recent.LastConversationAt, recent.ConversationTimeEstimated
		}
	}
	return s, events, scanner.Err()
}

func (r rolloutRecord) message() (claude.Event, bool) {
	p := r.Payload
	if p.Role != "user" && p.Role != "assistant" {
		return claude.Event{}, false
	}
	var blocks []struct {
		Type string `json:"type"`
		Text string `json:"text"`
	}
	if json.Unmarshal(p.Content, &blocks) != nil {
		return claude.Event{}, false
	}
	var texts []string
	for _, b := range blocks {
		if b.Type == "input_text" || b.Type == "output_text" {
			texts = append(texts, b.Text)
		}
	}
	text := strings.Join(texts, "\n")
	if strings.TrimSpace(text) == "" || (p.Role == "user" && !meaningfulNativeText(text)) {
		return claude.Event{}, false
	}
	if p.Role == "user" && strings.Contains(text, attachmentNote) {
		if prompt, payload := claude.SplitAttachments(strings.Replace(text, attachmentNote, claude.AttachmentNote, 1)); payload != nil {
			return claude.Event{Kind: p.Role, Text: prompt, Payload: payload}, true
		}
	}
	return claude.Event{Kind: p.Role, Text: text}, true
}

func nativeTimestamp(value string) string {
	t, err := time.Parse(time.RFC3339Nano, value)
	if err != nil {
		return ""
	}
	return t.UTC().Format(time.RFC3339Nano)
}

func nativeSessionTime(s claude.NativeSession) time.Time {
	value := s.LastConversationAt
	if value == "" {
		value = s.CreatedAt
	}
	t, _ := time.Parse(time.RFC3339Nano, value)
	return t
}

func meaningfulNativeText(text string) bool {
	text = strings.TrimSpace(text)
	for _, prefix := range []string{"<environment_context>", "<permissions instructions>", "<INSTRUCTIONS>", "# AGENTS.md instructions", "<turn_aborted>", "<system-reminder>"} {
		if strings.HasPrefix(text, prefix) {
			return false
		}
	}
	return text != ""
}
