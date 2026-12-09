package server

import (
	"bytes"
	"context"
	"net/http"
	"os/exec"
	"path"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"
)

// A path in a reply is often not one this host can open as written: relative
// to a sub-directory, written for another checkout of the same repository
// (a git worktree) or on another machine. resolveFile finds the file it most
// likely means. It only looks where the session may already read: the working
// directory, the other worktrees of its repository and the directories the
// conversation named.

const (
	maxResolveMatches = 20
	worktreeCacheTTL  = 30 * time.Second
)

type resolvedFile struct {
	Path string `json:"path"`
	// Where it was found: the session's directory, another worktree or a named directory.
	Via string `json:"via"`
	// How much of the written path matched (path components), for ranking.
	Depth int `json:"depth"`
}

var worktrees = struct {
	sync.Mutex
	at   map[string]time.Time
	dirs map[string][]string
}{at: map[string]time.Time{}, dirs: map[string][]string{}}

// worktreeDirs lists the working trees of the repository containing dir (the
// first is dir's own); it is empty outside a repository.
func worktreeDirs(dir string) []string {
	worktrees.Lock()
	defer worktrees.Unlock()
	if at, ok := worktrees.at[dir]; ok && time.Since(at) < worktreeCacheTTL {
		return worktrees.dirs[dir]
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, "git", "-c", "core.fsmonitor=false", "-C", dir, "worktree", "list", "--porcelain")
	hideWindow(cmd)
	var out []string
	if b, err := cmd.Output(); err == nil {
		for _, line := range bytes.Split(b, []byte{'\n'}) {
			if rest, ok := strings.CutPrefix(strings.TrimSpace(string(line)), "worktree "); ok {
				if real, err := realPath(rest); err == nil {
					out = append(out, real)
				}
			}
		}
	}
	worktrees.at[dir], worktrees.dirs[dir] = time.Now(), out
	return out
}

// pathParts splits a path written in a reply into its components, dropping
// drive letters, "." and empty parts.
func pathParts(name string) []string {
	name = strings.ReplaceAll(name, "\\", "/")
	var parts []string
	for _, p := range strings.Split(name, "/") {
		if p == "" || p == "." || strings.HasSuffix(p, ":") && len(parts) == 0 {
			continue
		}
		parts = append(parts, p)
	}
	return parts
}

// resolveFile looks for the file `name` names. Candidates are files, in the
// searched directories, whose path ends with the longest possible tail of
// `name`; only the best-matching tail's files are returned, nearest first.
func resolveFile(name string, searchDirs []string, roots []string, cwd string) []resolvedFile {
	parts := pathParts(name)
	if len(parts) == 0 {
		return nil
	}
	type dirInfo struct{ dir, via string }
	var dirs []dirInfo
	seen := map[string]bool{}
	add := func(dir, via string) {
		if dir != "" && !seen[dir] {
			seen[dir] = true
			dirs = append(dirs, dirInfo{dir, via})
		}
	}
	if real, err := realPath(cwd); err == nil {
		add(real, "session")
		for _, w := range worktreeDirs(real) {
			add(w, "worktree")
		}
	}
	for _, d := range searchDirs {
		add(d, "named")
	}

	type hit struct {
		resolvedFile
		rank int
	}
	var hits []hit
	best := 0
	for order, d := range dirs {
		allowed := false
		for _, root := range roots {
			allowed = allowed || within(root, d.dir)
		}
		if !allowed {
			continue
		}
		for _, rel := range listProjectFiles(d.dir) {
			rp := strings.Split(rel, "/")
			depth := 0
			for depth < len(parts) && depth < len(rp) && strings.EqualFold(rp[len(rp)-1-depth], parts[len(parts)-1-depth]) {
				depth++
			}
			if depth == 0 || depth < best {
				continue
			}
			if depth > best {
				best, hits = depth, hits[:0]
			}
			hits = append(hits, hit{resolvedFile{Path: filepath.Join(d.dir, filepath.FromSlash(rel)), Via: d.via, Depth: depth}, order*1_000_000 + len(rel)})
		}
	}
	sort.SliceStable(hits, func(i, j int) bool { return hits[i].rank < hits[j].rank })
	var out []resolvedFile
	for _, h := range hits {
		if h.Depth == best {
			out = append(out, h.resolvedFile)
		}
		if len(out) == maxResolveMatches {
			break
		}
	}
	return out
}

// listProjectFiles lists a directory's files, skipping the directories listFiles adds.
func listProjectFiles(dir string) []string {
	files, ok := gitFiles(dir)
	if !ok {
		files = walkFiles(dir)
	}
	return files
}

// resolveFileAPI is GET /api/sessions/{id}/file/resolve?path=…&base=…: where the file a
// message names may actually be, when it cannot be opened as written.
func (s *Server) resolveFileAPI(w http.ResponseWriter, r *http.Request) {
	l := s.lang(r)
	sess, err := s.store.Get(r.PathValue("id"))
	if err != nil {
		fail(w, 404, l.T("Session not found", "会话不存在"))
		return
	}
	name := r.URL.Query().Get("path")
	if name == "" || strings.ContainsRune(name, 0) {
		fail(w, 400, l.T("No file path given", "未指定文件路径"))
		return
	}
	roots, err := s.rootsFor(sess)
	if err != nil {
		fail(w, 500, err.Error())
		return
	}
	bases := r.URL.Query()["base"]
	if len(bases) > 16 {
		bases = bases[:16]
	}
	var named []string
	for _, b := range bases {
		if filepath.IsAbs(b) && !network(b, sess.Cwd) {
			if real, ok := rootDir(b); ok {
				named = append(named, real)
			}
		}
	}
	matches := resolveFile(path.Clean(strings.ReplaceAll(name, "\\", "/")), named, roots, sess.Cwd)
	if matches == nil {
		matches = []resolvedFile{}
	}
	respond(w, 200, map[string]any{"matches": matches})
}
