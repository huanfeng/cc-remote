package server

import (
	"bytes"
	"context"
	"io/fs"
	"net/http"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"slices"
	"sort"
	"strings"
	"sync"
	"time"
)

// Typing @ in the message box offers the session's files, as Claude Code's own
// prompt does; the chosen @path goes to Claude as written. The files of a git
// repository are what git lists (tracked, and untracked not ignored); any
// other directory is walked, without hidden directories and node_modules.
// A listing serves later keystrokes for mentionFresh.

const (
	mentionFresh    = 15 * time.Second
	maxMentionFiles = 50000
	maxMentionHits  = 30
	maxMentionDirs  = 64 // directories whose listings are kept
)

type mentionListing struct {
	at    time.Time
	paths []string // slash-separated, relative to the directory; directories end in /
}

type mentionIndex struct {
	mu sync.Mutex
	m  map[string]*mentionListing
}

func (x *mentionIndex) listing(dir string) []string {
	x.mu.Lock()
	if l := x.m[dir]; l != nil && time.Since(l.at) < mentionFresh {
		x.mu.Unlock()
		return l.paths
	}
	x.mu.Unlock()
	paths := listFiles(dir)
	x.mu.Lock()
	defer x.mu.Unlock()
	if x.m == nil || len(x.m) >= maxMentionDirs {
		x.m = map[string]*mentionListing{}
	}
	x.m[dir] = &mentionListing{at: time.Now(), paths: paths}
	return paths
}

// listFiles lists dir's files, and the directories they are in.
func listFiles(dir string) []string {
	files, ok := gitFiles(dir)
	if !ok {
		files = walkFiles(dir)
	}
	seen := map[string]bool{}
	out := make([]string, 0, len(files)+len(files)/8)
	for _, f := range files {
		for d := path.Dir(f); d != "." && d != "/" && !seen[d]; d = path.Dir(d) {
			seen[d] = true
			out = append(out, d+"/")
		}
		out = append(out, f)
	}
	return out
}

func gitFiles(dir string) ([]string, bool) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	// A repository's own config can name a program for git to run (core.fsmonitor);
	// listing files runs none.
	cmd := exec.CommandContext(ctx, "git", "-c", "core.fsmonitor=false", "-C", dir, "ls-files", "-z", "--cached", "--others", "--exclude-standard")
	hideWindow(cmd)
	b, err := cmd.Output()
	if err != nil {
		return nil, false
	}
	var files []string
	for _, f := range bytes.Split(b, []byte{0}) {
		if len(f) == 0 {
			continue
		}
		if len(files) >= maxMentionFiles {
			break
		}
		files = append(files, string(f))
	}
	sort.Strings(files)
	return slices.Compact(files), true // a conflicted file is listed once per stage
}

func walkFiles(dir string) []string {
	var files []string
	deadline := time.Now().Add(3 * time.Second)
	_ = filepath.WalkDir(dir, func(p string, d fs.DirEntry, err error) error {
		if err != nil || len(files) >= maxMentionFiles || time.Now().After(deadline) {
			if d != nil && d.IsDir() && p != dir {
				return fs.SkipDir
			}
			return nil
		}
		if p == dir {
			return nil
		}
		name := d.Name()
		if d.IsDir() {
			if strings.HasPrefix(name, ".") || name == "node_modules" {
				return fs.SkipDir
			}
			return nil
		}
		if rel, err := filepath.Rel(dir, p); err == nil {
			files = append(files, filepath.ToSlash(rel))
		}
		return nil
	})
	return files
}

// matchMentions ranks paths for what was typed after @: a name that starts
// with it first, then a name holding it, then a path holding it, then a path
// holding its letters in order; shorter paths first.
func matchMentions(paths []string, query string) []string {
	q := strings.ToLower(strings.TrimPrefix(filepath.ToSlash(query), "./"))
	type hit struct {
		path  string
		score int
	}
	var hits []hit
	for _, p := range paths {
		lower := strings.ToLower(p)
		if lower == q {
			continue // typed in full already
		}
		name := path.Base(strings.TrimSuffix(lower, "/"))
		score := -1
		switch {
		case q == "":
			if strings.Count(strings.TrimSuffix(p, "/"), "/") == 0 {
				score = 0
			}
		case strings.HasPrefix(lower, q):
			score = 0
		case strings.HasPrefix(name, q):
			score = 1
		case strings.Contains(name, q):
			score = 2
		case strings.Contains(lower, q):
			score = 3
		case subsequence(lower, q):
			score = 4
		}
		if score >= 0 {
			hits = append(hits, hit{p, score})
		}
	}
	sort.SliceStable(hits, func(i, j int) bool {
		a, b := hits[i], hits[j]
		if a.score != b.score {
			return a.score < b.score
		}
		if q == "" { // the top level: directories first, then by name
			if da, db := strings.HasSuffix(a.path, "/"), strings.HasSuffix(b.path, "/"); da != db {
				return da
			}
			return strings.ToLower(a.path) < strings.ToLower(b.path)
		}
		if len(a.path) != len(b.path) {
			return len(a.path) < len(b.path)
		}
		return a.path < b.path
	})
	out := make([]string, 0, min(len(hits), maxMentionHits))
	for _, h := range hits[:min(len(hits), maxMentionHits)] {
		out = append(out, h.path)
	}
	return out
}

func subsequence(s, q string) bool {
	for _, r := range q {
		i := strings.IndexRune(s, r)
		if i < 0 {
			return false
		}
		s = s[i+len(string(r)):]
	}
	return true
}

// browsesOutside reports whether q names a place by path rather than by a
// name to look for in the project: ../x, ~/x, /x, C:/x.
func browsesOutside(q string) bool {
	q = filepath.ToSlash(q)
	switch {
	case q == ".." || q == "~" || strings.HasPrefix(q, "../") || strings.HasPrefix(q, "~/") || strings.HasPrefix(q, "/"):
		return true
	case strings.HasPrefix(q, "./"):
		return browsesOutside(q[2:]) && !strings.HasPrefix(q[2:], "/")
	}
	return len(q) >= 2 && q[1] == ':' && (q[0]|0x20) >= 'a' && (q[0]|0x20) <= 'z'
}

// browseMentions lists the directory q points into, which may lie outside the
// working directory, one level at a time: q is a directory part (relative to
// cwd, or ~/…, or absolute) followed by the start of an entry's name. Entries
// come back spelled with the same directory part, so the chosen @path
// continues what was typed.
func browseMentions(cwd, q string) []string {
	q = filepath.ToSlash(q)
	if strings.HasPrefix(q, "//") { // \\server\share and \\?\ paths
		return nil
	}
	if q == ".." || q == "~" || (len(q) == 2 && q[1] == ':') {
		return []string{q + "/"} // a directory still to be opened
	}
	i := strings.LastIndex(q, "/")
	if i < 0 {
		return nil
	}
	typedDir, prefix := q[:i+1], strings.ToLower(q[i+1:])
	base := typedDir
	if base == "~/" || strings.HasPrefix(base, "~/") {
		home, err := os.UserHomeDir()
		if err != nil {
			return nil
		}
		base = filepath.Join(home, filepath.FromSlash(base[2:]))
	} else if !filepath.IsAbs(filepath.FromSlash(base)) {
		base = filepath.Join(cwd, filepath.FromSlash(base))
	} else {
		// Only a local drive: opening a network path (\\server\share, \\?\UNC\…) makes the host
		// authenticate to whatever machine q names.
		root, _, err := hostLocalPath(filepath.FromSlash(base))
		if err != nil || !localBrowserVolume(root) {
			return nil
		}
		base = filepath.FromSlash(base)
	}
	entries, err := os.ReadDir(base)
	if err != nil {
		return nil
	}
	type hit struct {
		path  string
		dir   bool
		score int
	}
	var hits []hit
	for _, e := range entries {
		name := e.Name()
		lower := strings.ToLower(name)
		if strings.HasPrefix(name, ".") && !strings.HasPrefix(prefix, ".") {
			continue
		}
		score := -1
		switch {
		case strings.HasPrefix(lower, prefix):
			score = 0
		case strings.Contains(lower, prefix):
			score = 1
		}
		if score < 0 || lower == prefix {
			continue
		}
		isDir := e.IsDir()
		if !isDir && e.Type()&fs.ModeSymlink != 0 {
			if st, err := os.Stat(filepath.Join(base, name)); err == nil {
				isDir = st.IsDir()
			}
		}
		p := typedDir + name
		if isDir {
			p += "/"
		}
		hits = append(hits, hit{p, isDir, score})
	}
	sort.SliceStable(hits, func(i, j int) bool {
		a, b := hits[i], hits[j]
		if a.score != b.score {
			return a.score < b.score
		}
		if a.dir != b.dir {
			return a.dir
		}
		return strings.ToLower(a.path) < strings.ToLower(b.path)
	})
	out := make([]string, 0, min(len(hits), maxMentionHits))
	for _, h := range hits[:min(len(hits), maxMentionHits)] {
		out = append(out, h.path)
	}
	return out
}

// mentions is GET /api/sessions/{id}/mentions?q=…: the session's files and
// directories matching q, relative to its working directory; a q that is a
// path outside it (../, ~/, an absolute path) lists that directory instead.
func (s *Server) mentions(w http.ResponseWriter, r *http.Request) {
	sess, err := s.store.Get(r.PathValue("id"))
	if err != nil {
		fail(w, 404, s.lang(r).T("Session not found", "会话不存在"))
		return
	}
	dir, err := realPath(sess.Cwd)
	if err != nil {
		fail(w, 404, s.lang(r).T("The working directory does not exist", "工作目录不存在"))
		return
	}
	q := r.URL.Query().Get("q")
	if len(q) > 512 {
		q = q[:512]
	}
	if browsesOutside(q) {
		respond(w, 200, map[string]any{"paths": browseMentions(dir, q)})
		return
	}
	respond(w, 200, map[string]any{"paths": matchMentions(s.mentionIndex.listing(dir), q)})
}
