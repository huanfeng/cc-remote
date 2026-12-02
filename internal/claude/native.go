package claude

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"cc-remote/internal/i18n"
)

type NativeSession struct {
	Provider                  string  `json:"provider,omitempty"`
	ProfileID                 string  `json:"profileId,omitempty"`
	ModelProvider             string  `json:"-"` // Codex's original model_provider, if recorded
	CodexHistoryMode          string  `json:"-"`
	CodexLatestTurnID         string  `json:"-"`
	ClaudeLatestUserID        string  `json:"-"`
	ClaudeRewindCutID         string  `json:"-"`
	ClaudeRewindParentID      string  `json:"-"`
	ClaudeRewindHead          bool    `json:"-"`
	CodexHistoryBaseID        string  `json:"-"` // Physical rollout ID, which can differ from the thread ID.
	CodexHistoryBaseOrdinal   *uint64 `json:"-"`
	ForkedFromID              string  `json:"-"`
	ForkedFromOrdinal         *uint64 `json:"-"` // Exclusive bound in a linked Codex rollout.
	ID                        string  `json:"id"`
	Title                     string  `json:"title"`
	Cwd                       string  `json:"cwd"`
	UpdatedAt                 string  `json:"updatedAt"`
	CreatedAt                 string  `json:"createdAt,omitempty"`
	LastConversationAt        string  `json:"lastConversationAt,omitempty"`
	ConversationTimeEstimated bool    `json:"conversationTimeEstimated,omitempty"`
	// Truncated: the transcript is too large and only its recent part was read.
	Truncated       bool `json:"truncated,omitempty"`
	customTitle     bool
	launches        map[string]launch // background tool calls awaiting their result, by id
	hasConversation bool
}

type nativeFile struct {
	path string
	size int64
	mod  time.Time
}

func nativeFiles(configDir string) ([]string, error) {
	files, err := nativeFileInfos(configDir)
	paths := make([]string, len(files))
	for i, f := range files {
		paths[i] = f.path
	}
	return paths, err
}

func projectsDir(configDir string) (string, error) {
	if configDir == "" {
		configDir = os.Getenv("CLAUDE_CONFIG_DIR")
	}
	if configDir == "" {
		home, err := os.UserHomeDir()
		if err != nil {
			return "", err
		}
		configDir = filepath.Join(home, ".claude")
	}
	return filepath.Join(configDir, "projects"), nil
}

func nativeFileInfos(configDir string) ([]nativeFile, error) {
	projects, err := projectsDir(configDir)
	if err != nil {
		return nil, err
	}
	dirs, err := os.ReadDir(projects)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var files []nativeFile
	for _, d := range dirs {
		if !d.IsDir() || d.Type()&os.ModeSymlink != 0 {
			continue
		}
		entries, err := os.ReadDir(filepath.Join(projects, d.Name()))
		if err != nil {
			continue
		}
		for _, e := range entries {
			id := strings.TrimSuffix(e.Name(), ".jsonl")
			if !e.Type().IsRegular() || !strings.HasSuffix(e.Name(), ".jsonl") || !uuidPattern.MatchString(id) {
				continue
			}
			// Stat, not the directory entry: on Windows the entry's size and
			// mtime can lag for a file a writer keeps open.
			path := filepath.Join(projects, d.Name(), e.Name())
			info, err := os.Stat(path)
			if err != nil {
				continue
			}
			files = append(files, nativeFile{path, info.Size(), info.ModTime()})
			if len(files) >= 5000 {
				return files, nil
			}
		}
	}
	return files, nil
}

// listCache keeps each transcript's metadata until its size or mtime changes:
// the session list is polled every few seconds and there can be thousands of
// transcripts, so only files that changed are read again.
var listCache struct {
	sync.Mutex
	entries map[string]listEntry
}

type listEntry struct {
	size    int64
	mod     time.Time
	session NativeSession
}

// ListNative reads transcript metadata. It does not attach to running terminals.
func ListNative(configDir string) ([]NativeSession, error) {
	files, err := nativeFileInfos(configDir)
	if err != nil {
		return nil, err
	}
	listCache.Lock()
	defer listCache.Unlock()
	if listCache.entries == nil {
		listCache.entries = map[string]listEntry{}
	}
	seen := make(map[string]bool, len(files))
	found := make([]listEntry, 0, len(files))
	for _, file := range files {
		seen[file.path] = true
		e, ok := listCache.entries[file.path]
		if !ok || e.size != file.size || !e.mod.Equal(file.mod) {
			session, ok := inspectFile(file)
			if !ok {
				continue
			}
			e = listEntry{file.size, file.mod, session}
			listCache.entries[file.path] = e
		}
		found = append(found, e)
	}
	for path := range listCache.entries {
		if !seen[path] {
			delete(listCache.entries, path)
		}
	}
	sort.SliceStable(found, func(i, j int) bool {
		a, b := found[i].session, found[j].session
		x, y := nativeSessionTime(a), nativeSessionTime(b)
		if !x.Equal(y) {
			return x.After(y)
		}
		return a.ID < b.ID
	})
	out := make([]NativeSession, len(found))
	for i, e := range found {
		out[i] = e.session
	}
	return out, nil
}

// inspectFile reads bounded head/tail windows rather than the full transcript.
func inspectFile(file nativeFile) (NativeSession, bool) {
	f, err := os.Open(file.path)
	if err != nil {
		return NativeSession{}, false
	}
	defer f.Close()
	return inspectNativeFile(f, file), true
}

func inspectNativeFile(f *os.File, file nativeFile) NativeSession {
	session := NativeSession{ID: strings.TrimSuffix(filepath.Base(file.path), ".jsonl"), Title: "Claude session", UpdatedAt: file.mod.UTC().Format(time.RFC3339Nano)}
	data, _ := io.ReadAll(io.LimitReader(f, 256*1024))
	inspectMetadata(data, &session)
	if file.size > 256*1024 {
		_, _ = f.Seek(max(0, file.size-256*1024), io.SeekStart)
		tail, _ := io.ReadAll(io.LimitReader(f, 256*1024))
		if i := bytes.IndexByte(tail, '\n'); i >= 0 {
			inspectMetadata(tail[i+1:], &session)
		}
	}
	finishConversationTime(&session, file.mod)
	// Listing does not need pending background launches.
	session.launches = nil
	return session
}

func inspectMetadata(data []byte, s *NativeSession) {
	for _, line := range bytes.Split(data, []byte("\n")) {
		inspectLine(line, s)
	}
}

func inspectLine(line []byte, s *NativeSession) {
	_ = transcriptEvents(line, s)
}

func inspectIdentity(line []byte, s *NativeSession) {
	inspectIdentityRecord(line, s, true)
}

func inspectIdentityRecord(line []byte, s *NativeSession, usePrompt bool) {
	var v struct {
		Type        string `json:"type"`
		Cwd         string `json:"cwd"`
		CustomTitle string `json:"customTitle"`
		AITitle     string `json:"aiTitle"`
		IsMeta      bool   `json:"isMeta"`
		IsSidechain bool   `json:"isSidechain"`
		Message     struct {
			Content json.RawMessage `json:"content"`
		} `json:"message"`
	}
	if json.Unmarshal(line, &v) != nil {
		return
	}
	if v.Cwd != "" && s.Cwd == "" {
		s.Cwd = v.Cwd
	}
	if v.CustomTitle != "" {
		s.Title = v.CustomTitle
		s.customTitle = true
	}
	if v.AITitle != "" && !s.customTitle {
		s.Title = v.AITitle
	}
	if usePrompt && v.Type == "user" && !v.IsMeta && !v.IsSidechain && s.Title == "Claude session" {
		for _, e := range contentEvents(v.Message.Content, "user") {
			text := UnwrapPastes(e.Text)
			if e.Kind == "user" && !syntheticText(text) {
				title := []rune(strings.ReplaceAll(strings.TrimSpace(text), "\n", " "))
				if len(title) > 80 {
					title = title[:80]
				}
				s.Title = string(title)
				break
			}
		}
	}
}

var maxNativeHistory int64 = 64 * 1024 * 1024 // a variable for tests

// historyCache keeps parsed transcripts of recently opened sessions. A
// transcript only grows, so a changed file is parsed from where the last read
// stopped; one that shrank (rewritten) is parsed again from the start. It holds
// at most historyCacheSize sessions and about historyCacheBytes of events (the
// session just read stays however large), and forgets one unread for
// historyIdle: a page showing a session reads it every few seconds.
var historyCache struct {
	sync.Mutex
	entries map[string]*historyEntry // by path
	order   []string                 // least recently used first
	janitor sync.Once
}

const historyCacheSize = 8

// Variables for tests.
var (
	historyCacheBytes int64 = 64 << 20
	historyIdle             = 10 * time.Minute
)

type historyEntry struct {
	mu sync.Mutex
	transcriptCursor
	events []Event
	weight atomic.Int64 // about the bytes events hold; read without mu by the cache
	used   time.Time    // guarded by historyCache
}

type transcriptCursor struct {
	info    os.FileInfo
	offset  int64 // bytes consumed: complete lines only
	start   int64 // first line inside the bounded history window
	session NativeSession
	prefix  []byte
	anchor  []byte // bytes ending at offset, to detect rewrites that keep the prefix
}

// eventWeight is about the memory one event holds.
func eventWeight(ev Event) int64 {
	return int64(len(ev.Kind)+len(ev.Text)+len(ev.Payload)+len(ev.Parent)+len(ev.CreatedAt)+len(ev.NativeAnchor)+len(ev.NativeParentAnchor)) + 120
}

func NativeHistory(configDir, id string) (NativeSession, []Event, error) {
	if !uuidPattern.MatchString(id) {
		return NativeSession{}, nil, errors.New(i18n.T("invalid Claude session UUID", "无效的 Claude 会话 UUID"))
	}
	path, err := nativePath(configDir, id)
	if err != nil {
		return NativeSession{}, nil, err
	}
	e := cachedHistory(path)
	e.mu.Lock()
	defer e.mu.Unlock()
	events, reset, _, err := e.read(path, id)
	if reset || err != nil && e.info == nil {
		e.events = nil
		e.weight.Store(0)
	}
	if err == nil {
		if reset {
			e.events = events
		} else {
			e.events = append(e.events, events...)
		}
		for _, ev := range events {
			e.weight.Add(eventWeight(ev))
		}
	}
	trimHistory(path) // its new size may push older sessions out
	if err != nil {
		return NativeSession{}, nil, err
	}
	// The full slice expression makes a caller's append copy instead of
	// writing into the cached array.
	return e.session, e.events[:len(e.events):len(e.events)], nil
}

// nativePath finds a transcript by session id, trying the last known path first.
func nativePath(configDir, id string) (string, error) {
	projects, err := projectsDir(configDir)
	if err != nil {
		return "", err
	}
	known := ""
	historyCache.Lock()
	for path := range historyCache.entries {
		if strings.EqualFold(strings.TrimSuffix(filepath.Base(path), ".jsonl"), id) && strings.HasPrefix(path, projects+string(filepath.Separator)) {
			known = path
		}
	}
	historyCache.Unlock()
	if known != "" {
		if _, err := os.Stat(known); err == nil {
			return known, nil
		}
	}
	return findNativePath(configDir, id)
}

func findNativePath(configDir, id string) (string, error) {
	files, err := nativeFileInfos(configDir)
	if err != nil {
		return "", err
	}
	for _, f := range files {
		if strings.EqualFold(strings.TrimSuffix(filepath.Base(f.path), ".jsonl"), id) {
			return f.path, nil
		}
	}
	return "", os.ErrNotExist
}

func cachedHistory(path string) *historyEntry {
	historyCache.Lock()
	defer historyCache.Unlock()
	if historyCache.entries == nil {
		historyCache.entries = map[string]*historyEntry{}
	}
	for i, p := range historyCache.order {
		if p == path {
			historyCache.order = append(historyCache.order[:i], historyCache.order[i+1:]...)
			break
		}
	}
	historyCache.order = append(historyCache.order, path)
	e := historyCache.entries[path]
	if e == nil {
		e = &historyEntry{}
		historyCache.entries[path] = e
	}
	e.used = time.Now()
	historyCache.janitor.Do(func() {
		go func() {
			for range time.Tick(time.Minute) {
				trimHistory("")
			}
		}()
	})
	return e
}

// trimHistory forgets the least recently read sessions while the cache holds
// too many, too much, or ones unread for historyIdle; never keep (just read).
func trimHistory(keep string) {
	historyCache.Lock()
	defer historyCache.Unlock()
	var total int64
	for _, e := range historyCache.entries {
		total += e.weight.Load()
	}
	now := time.Now()
	kept := historyCache.order[:0]
	for i, path := range historyCache.order {
		e := historyCache.entries[path]
		over := len(historyCache.order)-i > historyCacheSize || total > historyCacheBytes
		if path != keep && (over || now.Sub(e.used) > historyIdle) {
			total -= e.weight.Load()
			delete(historyCache.entries, path)
			continue
		}
		kept = append(kept, path)
	}
	historyCache.order = kept
}

// read returns only events parsed during this read. It keeps the parser's
// metadata and offsets without requiring earlier events to be retained.
func (c *transcriptCursor) read(path, id string) (events []Event, reset, changed bool, err error) {
	info, err := os.Lstat(path)
	if err != nil {
		return nil, false, false, err
	}
	if !info.Mode().IsRegular() {
		return nil, false, false, os.ErrNotExist
	}
	if c.info != nil && info.Size() == c.info.Size() && info.ModTime().Equal(c.info.ModTime()) && os.SameFile(info, c.info) {
		return nil, false, false, nil
	}
	f, err := os.Open(path)
	if err != nil {
		return nil, false, false, err
	}
	defer f.Close()
	opened, err := f.Stat()
	if err != nil {
		return nil, false, false, err
	}
	if !opened.Mode().IsRegular() || !os.SameFile(info, opened) {
		return nil, false, false, os.ErrNotExist
	}
	info = opened
	prefix := make([]byte, min(info.Size(), 256))
	if _, err := f.ReadAt(prefix, 0); err != nil {
		return nil, false, false, err
	}
	reset = c.info == nil || !os.SameFile(info, c.info) || info.Size() <= c.info.Size()
	if !reset {
		reset = !bytes.HasPrefix(prefix, c.prefix)
	}
	if !reset && len(c.anchor) > 0 {
		prior := make([]byte, len(c.anchor))
		if _, err := f.ReadAt(prior, c.offset-int64(len(prior))); err != nil {
			return nil, false, false, err
		}
		reset = !bytes.Equal(prior, c.anchor)
	}

	// On failure the scanner may have mutated parser metadata. Rebuild it on
	// the next successful read so callers can replay idempotently.
	defer func() {
		if err != nil {
			*c = transcriptCursor{}
		}
	}()
	offset := c.offset
	if reset {
		c.start = 0
		c.session = NativeSession{ID: id, Title: "Claude session"}
		if info.Size() > maxNativeHistory {
			c.start, err = lineStart(f, info.Size()-maxNativeHistory)
			if err != nil {
				return nil, false, false, err
			}
			c.session.Truncated = true
		}
		offset = c.start
	}
	ctx := context.Background()
	markers, err := readNativeRewindMarkers(ctx, f, offset, info.Size())
	if err != nil {
		return nil, false, false, err
	}
	var hidden []nativeRewindRange
	var latest nativeRewindMarker
	if len(markers) != 0 {
		// A rewind changes rows callers already hold: parse the window again
		// and report a reset so they replace their events.
		if !reset || offset != c.start {
			markers, err = readNativeRewindMarkers(ctx, f, c.start, info.Size())
			if err != nil {
				return nil, false, false, err
			}
		}
		hidden, latest, err = resolveNativeRewindRanges(ctx, f, c.start, markers)
		if err != nil {
			return nil, false, false, err
		}
		reset = true
		offset = c.start
		c.session = NativeSession{ID: id, Title: "Claude session", Truncated: c.start > 0,
			ClaudeRewindCutID: latest.cut, ClaudeRewindParentID: latest.parent, ClaudeRewindHead: latest.cut != ""}
	}
	if _, err = f.Seek(offset, io.SeekStart); err != nil {
		return nil, false, false, err
	}
	scanner := bufio.NewScanner(io.LimitReader(f, info.Size()-offset))
	scanner.Buffer(make([]byte, 64*1024), 16*1024*1024)
	recordStart := offset
	scanner.Split(func(data []byte, atEOF bool) (int, []byte, error) {
		recordStart = offset
		if i := bytes.IndexByte(data, '\n'); i >= 0 {
			offset += int64(i) + 1
			return i + 1, data[:i], nil
		}
		if atEOF && len(data) > 0 && json.Valid(bytes.TrimSpace(data)) {
			offset += int64(len(data)) // a complete last line without newline
			return len(data), data, nil
		}
		return 0, nil, nil // a partial last line waits for the next read
	})
	for scanner.Scan() {
		if !nativeRewindVisible(hidden, recordStart) {
			// Session names and cwd remain meaningful even after a first-turn rewind.
			inspectIdentityRecord(scanner.Bytes(), &c.session, false)
			continue
		}
		afterRewind := recordStart > latest.at
		for _, ev := range transcriptEvents(scanner.Bytes(), &c.session) {
			if ev.NativeAnchor != "" {
				if ev.Kind == "user" {
					c.session.ClaudeLatestUserID = ev.NativeAnchor
				}
				if afterRewind {
					c.session.ClaudeRewindHead = false
				}
			}
			events = append(events, ev)
		}
	}
	if err = scanner.Err(); err != nil {
		return nil, false, false, err
	}
	anchor := make([]byte, min(offset, 256))
	if _, err = f.ReadAt(anchor, offset-int64(len(anchor))); err != nil {
		return nil, false, false, err
	}
	c.info, c.offset, c.prefix, c.anchor = info, offset, prefix, anchor
	c.session.UpdatedAt = info.ModTime().UTC().Format(time.RFC3339Nano)
	finishConversationTime(&c.session, info.ModTime())
	return events, reset, true, nil
}

// lineStart is the offset of the first line that starts at or after pos.
func lineStart(f *os.File, pos int64) (int64, error) {
	if pos <= 0 {
		return 0, nil
	}
	if _, err := f.Seek(pos-1, io.SeekStart); err != nil {
		return 0, err
	}
	r := bufio.NewReaderSize(f, 64*1024)
	n := pos - 1
	for {
		chunk, err := r.ReadSlice('\n')
		n += int64(len(chunk))
		if err == nil {
			return n, nil
		}
		if err == io.EOF {
			return n, nil // no line starts after pos: nothing to read yet
		}
		if err != bufio.ErrBufferFull {
			return 0, err
		}
	}
}

// transcriptEvents updates the session metadata from one transcript line and
// returns the events it shows in history.
func transcriptEvents(line []byte, session *NativeSession) []Event {
	inspectIdentity(line, session)
	events := transcriptRecordEvents(line, session)
	var source struct {
		Timestamp string `json:"timestamp"`
	}
	_ = json.Unmarshal(line, &source)
	stamp := nativeTimestamp(source.Timestamp)
	for i := range events {
		// Task payloads can carry their own original time.
		var task struct {
			CreatedAt string `json:"createdAt"`
			Timestamp string `json:"timestamp"`
		}
		if events[i].Kind == "status" || events[i].Kind == "teammate" {
			_ = json.Unmarshal(events[i].Payload, &task)
			if events[i].CreatedAt == "" {
				events[i].CreatedAt = nativeTimestamp(task.CreatedAt)
			}
			if events[i].CreatedAt == "" {
				events[i].CreatedAt = nativeTimestamp(task.Timestamp)
			}
		}
		if events[i].CreatedAt == "" {
			events[i].CreatedAt = stamp
		}
		switch events[i].Kind {
		case "user", "assistant", "error", "tool", "tool_result", "status", "teammate":
			session.hasConversation = true
			if t := events[i].CreatedAt; t != "" && (session.ConversationTimeEstimated || nativeAfter(t, session.LastConversationAt)) {
				session.LastConversationAt, session.ConversationTimeEstimated = t, false
			}
		}
	}
	return events
}

// nativeTimestamp accepts only original RFC3339 times, never a read/import time.
func nativeTimestamp(value string) string {
	t, err := time.Parse(time.RFC3339Nano, value)
	if err != nil {
		return ""
	}
	return t.UTC().Format(time.RFC3339Nano)
}

func nativeAfter(a, b string) bool {
	x, _ := time.Parse(time.RFC3339Nano, a)
	y, _ := time.Parse(time.RFC3339Nano, b)
	return x.After(y)
}

func nativeSessionTime(s NativeSession) time.Time {
	value := s.LastConversationAt
	if value == "" {
		value = s.CreatedAt
	}
	t, _ := time.Parse(time.RFC3339Nano, value)
	return t
}

func finishConversationTime(s *NativeSession, mod time.Time) {
	if s.hasConversation && (s.LastConversationAt == "" || s.ConversationTimeEstimated) {
		s.LastConversationAt = mod.UTC().Format(time.RFC3339Nano)
		s.ConversationTimeEstimated = true
	}
}

func transcriptRecordEvents(line []byte, session *NativeSession) []Event {
	var v struct {
		Type        string          `json:"type"`
		Subtype     string          `json:"subtype"`
		UUID        string          `json:"uuid"`
		ParentUUID  json.RawMessage `json:"parentUuid"`
		Content     json.RawMessage `json:"content"`
		IsMeta      bool            `json:"isMeta"`
		IsSidechain bool            `json:"isSidechain"`
		IsAPIError  bool            `json:"isApiErrorMessage"`
		APIError    string          `json:"apiError"`
		Error       string          `json:"error"`
		Message     struct {
			Model   string          `json:"model"`
			Content json.RawMessage `json:"content"`
		} `json:"message"`
		// Origin tells typed prompts (kind "human") from text Claude Code adds
		// as a user turn, such as a background task's <task-notification>.
		Origin struct {
			Kind string `json:"kind"`
		} `json:"origin"`
		PromptSource  string          `json:"promptSource"`
		ToolUseResult json.RawMessage `json:"toolUseResult"`
		Attachment    struct {
			Type        string `json:"type"`
			Prompt      string `json:"prompt"`
			CommandMode string `json:"commandMode"`
			Origin      struct {
				Kind string `json:"kind"`
			} `json:"origin"`
		} `json:"attachment"`
		Compact struct {
			Trigger    string `json:"trigger"`
			PreTokens  *int64 `json:"preTokens"`
			PostTokens *int64 `json:"postTokens"`
		} `json:"compactMetadata"`
	}
	if json.Unmarshal(line, &v) != nil || v.IsMeta || v.IsSidechain {
		return nil
	}
	// /compact (or auto-compact): the web shows a divider, shaped like the
	// stream-json compact_boundary of managed sessions.
	if v.Type == "system" && v.Subtype == "compact_boundary" {
		payload, _ := json.Marshal(map[string]any{"compact_metadata": map[string]any{"trigger": v.Compact.Trigger, "pre_tokens": v.Compact.PreTokens, "post_tokens": v.Compact.PostTokens}})
		return []Event{{Kind: "compact", Payload: payload}}
	}
	// Claude Code's recap of the session, written while its user was away.
	if v.Type == "system" && v.Subtype == "away_summary" {
		var text string
		if json.Unmarshal(v.Content, &text) != nil {
			return nil
		}
		text = strings.TrimSpace(strings.TrimSuffix(strings.TrimSpace(text), "(disable recaps in /config)"))
		if text == "" {
			return nil
		}
		return []Event{{Kind: "recap", Text: text}}
	}
	// Background work reports as turns Claude Code adds: a task's end, or a
	// teammate's messages (see tasks.go).
	if v.Type == "attachment" && v.Attachment.Type == "queued_command" {
		if events, ok := nativeNoticeEvents(v.Attachment.Prompt); ok {
			return events
		}
	}
	// A message typed while Claude worked and taken in mid-turn: Claude Code
	// records it as a queued_command attachment, never as a user turn.
	if v.Type == "attachment" && v.Attachment.Type == "queued_command" && v.Attachment.CommandMode == "prompt" && (v.Attachment.Origin.Kind == "" || v.Attachment.Origin.Kind == "human") {
		if text := strings.TrimSpace(v.Attachment.Prompt); text != "" && !syntheticText(text) {
			text, payload := SplitAttachments(UnwrapPastes(v.Attachment.Prompt))
			return []Event{{Kind: "user", Text: text, Payload: payload}}
		}
		return nil
	}
	if v.Type != "user" && v.Type != "assistant" {
		return nil
	}
	var out []Event
	for _, e := range contentEvents(v.Message.Content, v.Type) {
		if e.Kind == "assistant" && v.Message.Model == "<synthetic>" && e.Text == "No response requested." {
			continue
		}
		// Synthetic API failures are turn errors, not normal assistant replies.
		// Quota errors have an interactive terminal menu with its own lifecycle.
		if e.Kind == "assistant" && v.IsAPIError && v.APIError != "usage_limit_reached" && v.Error != "rate_limit" {
			e.Kind = "error"
		}
		if e.Kind == "user" {
			e.Text = UnwrapPastes(e.Text)
			if events, ok := nativeNoticeEvents(e.Text); ok {
				out = append(out, events...)
				continue
			}
			// A web message's files show as attachments, as when it was sent.
			if text, payload := SplitAttachments(e.Text); payload != nil && len(e.Payload) == 0 {
				e.Text, e.Payload = text, payload
			}
		}
		if e.Kind == "user" && (syntheticText(e.Text) || v.Origin.Kind != "" && v.Origin.Kind != "human" || v.PromptSource == "system") {
			continue
		}
		if uuidPattern.MatchString(v.UUID) {
			e.NativeAnchor = v.UUID
			if bytes.Equal(v.ParentUUID, []byte("null")) {
				e.NativeParentKnown = true
			} else {
				var parent string
				if json.Unmarshal(v.ParentUUID, &parent) == nil && uuidPattern.MatchString(parent) {
					e.NativeParentAnchor, e.NativeParentKnown = parent, true
				}
			}
		}
		out = append(out, e)
		switch e.Kind {
		case "tool":
			noteLaunch(session, e.Payload)
		case "tool_result":
			if len(v.ToolUseResult) > 0 {
				if started := launchEvent(session, e.Payload, v.ToolUseResult); started != nil {
					out = append(out, *started)
				}
			}
		}
	}
	return out
}

// Teammate notifications can retain their original time inside the message,
// predating the enclosing transcript record written when the task was read.
func nativeNoticeEvents(text string) ([]Event, bool) {
	events, ok := noticeEvents(text)
	for _, block := range teammateBlock.FindAllStringSubmatch(text, -1) {
		attrs := map[string]string{}
		for _, attr := range attribute.FindAllStringSubmatch(block[1], -1) {
			attrs[attr[1]] = attr[2]
		}
		var source struct {
			Timestamp string `json:"timestamp"`
			CreatedAt string `json:"createdAt"`
		}
		_ = json.Unmarshal([]byte(strings.TrimSpace(block[2])), &source)
		stamp := nativeTimestamp(source.Timestamp)
		if stamp == "" {
			stamp = nativeTimestamp(source.CreatedAt)
		}
		if stamp == "" {
			stamp = nativeTimestamp(attrs["timestamp"])
		}
		if stamp == "" || attrs["teammate_id"] == "" {
			continue
		}
		for i := range events {
			var payload struct {
				TaskID     string `json:"task_id"`
				TeammateID string `json:"teammate_id"`
			}
			_ = json.Unmarshal(events[i].Payload, &payload)
			if payload.TaskID == attrs["teammate_id"] || payload.TeammateID == attrs["teammate_id"] {
				events[i].CreatedAt = stamp
			}
		}
	}
	return events, ok
}

// pastedContent is how Claude Code records pasted text in a prompt, on lines
// of their own: <pasted_content id="3dad">, the text, </pasted_content id="3dad">.
var pastedContent = regexp.MustCompile(`(?s)<pasted_content id="([^"]*)">\n?(.*?)\n?</pasted_content id="([^"]*)">`)

// UnwrapPastes is a prompt as its user wrote it: pasted text without the tags
// Claude Code wraps it in.
func UnwrapPastes(text string) string {
	if !strings.Contains(text, "<pasted_content id=") {
		return text
	}
	out := pastedContent.ReplaceAllStringFunc(text, func(m string) string {
		g := pastedContent.FindStringSubmatch(m)
		if g[1] != g[3] {
			return m
		}
		return g[2]
	})
	return strings.TrimSpace(out)
}

func syntheticText(text string) bool {
	text = strings.TrimSpace(text)
	for _, p := range []string{"<local-command", "<command-name>", "<system-reminder>", "[Request interrupted", "This session is being continued from a previous conversation", "<task-notification>", "<bash-stdout>", "<bash-stderr>"} {
		if strings.HasPrefix(text, p) {
			return true
		}
	}
	return text == ""
}
