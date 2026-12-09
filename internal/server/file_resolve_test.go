package server

import (
	"encoding/json"
	"io"
	"net/http"
	"net/url"
	"os/exec"
	"path/filepath"
	"testing"
)

func resolveRequest(t *testing.T, base, id, path string, bases ...string) []resolvedFile {
	t.Helper()
	q := url.Values{"path": {path}, "base": bases}
	req, _ := http.NewRequest("GET", base+"/api/sessions/"+id+"/file/resolve?"+q.Encode(), nil)
	req.Header.Set("Authorization", "Bearer "+testToken)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(resp.Body)
	var out struct{ Matches []resolvedFile }
	if resp.StatusCode != 200 || json.Unmarshal(body, &out) != nil {
		t.Fatalf("resolve %d %s", resp.StatusCode, body)
	}
	return out.Matches
}

func gitRun(t *testing.T, dir string, args ...string) {
	t.Helper()
	cmd := exec.Command("git", append([]string{"-C", dir, "-c", "user.email=me@example.com", "-c", "user.name=me"}, args...)...)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Skipf("git unavailable: %v %s", err, out)
	}
}

// A path written for another checkout, a partial path or a bare name finds the
// file in the session's directory and in the repository's other worktrees.
func TestResolveFileAcrossWorktrees(t *testing.T) {
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git not installed")
	}
	_, ts, st := setup(t, nil)
	root := filepath.Join(t.TempDir(), "a", "b")
	main, wt := filepath.Join(root, "app"), filepath.Join(root, "app-feature")
	writeFile(t, filepath.Join(main, "src", "util", "path.go"), "package util")
	writeFile(t, filepath.Join(main, "README.md"), "# app")
	gitRun(t, main, "init", "-q")
	gitRun(t, main, "add", "-A")
	gitRun(t, main, "commit", "-q", "-m", "init")
	gitRun(t, main, "worktree", "add", "-q", wt, "-b", "feature")
	writeFile(t, filepath.Join(wt, "src", "only_here.go"), "package src")
	sess, err := st.Create("s", main, "", false)
	if err != nil {
		t.Fatal(err)
	}

	pathOf := func(ms []resolvedFile) []string {
		var out []string
		for _, m := range ms {
			out = append(out, m.Path)
		}
		return out
	}
	real := func(p string) string { r, _ := realPath(p); return r }

	// Written for another machine: only its tail exists here.
	got := pathOf(resolveRequest(t, ts.URL, sess.ID, "/home/me/code/app/src/util/path.go"))
	if len(got) != 2 || got[0] != filepath.Join(real(main), "src", "util", "path.go") || got[1] != filepath.Join(real(wt), "src", "util", "path.go") {
		t.Fatalf("tail match (the session's tree first, then the worktree): %v", got)
	}
	// A bare name, in a worktree the session was not started in, and it opens.
	got = pathOf(resolveRequest(t, ts.URL, sess.ID, "only_here.go"))
	if len(got) != 1 || got[0] != filepath.Join(real(wt), "src", "only_here.go") {
		t.Fatalf("worktree match: %v", got)
	}
	if code, body, _ := getFile(t, ts.URL, sess.ID, got[0]); code != 200 || body != "package src" {
		t.Fatalf("open worktree file: %d %q", code, body)
	}
	// The same file in both trees: both are offered, the session's own first.
	got = pathOf(resolveRequest(t, ts.URL, sess.ID, "README.md"))
	if len(got) != 2 || got[0] != filepath.Join(real(main), "README.md") {
		t.Fatalf("both trees: %v", got)
	}
	// Nothing matches.
	if got = pathOf(resolveRequest(t, ts.URL, sess.ID, "nope/missing.go")); len(got) != 0 {
		t.Fatalf("missing: %v", got)
	}
}
