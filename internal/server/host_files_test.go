package server

import (
	"encoding/json"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"reflect"
	"testing"
)

func TestHostFileBrowser(t *testing.T) {
	_, ts, st := setup(t, nil)
	root, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	cwd := filepath.Join(root, "project")
	writeFile(t, filepath.Join(cwd, "README.md"), "project content")
	outside := filepath.Join(root, "elsewhere")
	text := filepath.Join(outside, "宿主 file #1.txt")
	writeFile(t, text, "outside the project")
	large := filepath.Join(outside, "large.txt")
	writeFile(t, large, "")
	if err := os.Truncate(large, maxViewBytes+1); err != nil {
		t.Fatal(err)
	}
	session, err := st.Create("s", cwd, "", false)
	if err != nil {
		t.Fatal(err)
	}
	base := "/api/sessions/" + session.ID
	browse := base + "/host-files"
	content := browse + "/content"
	pathQuery := func(path string) string { return "?" + url.Values{"path": {path}}.Encode() }

	list := func(path, wantPath, parent string, entries []projectEntry) {
		t.Helper()
		code, body := request(t, ts, http.MethodGet, browse+pathQuery(path), nil, testToken)
		var got hostFileListing
		if code != http.StatusOK || json.Unmarshal(body, &got) != nil ||
			got.Path != filepath.ToSlash(wantPath) || got.Parent != filepath.ToSlash(parent) ||
			got.Truncated || !reflect.DeepEqual(got.Entries, entries) {
			t.Fatalf("list %q: %d %s", path, code, body)
		}
	}
	list("", cwd, root, []projectEntry{{"README.md", filepath.ToSlash(filepath.Join(cwd, "README.md")), "file"}})
	list(root, root, filepath.Dir(root), []projectEntry{
		{"elsewhere", filepath.ToSlash(outside), "directory"},
		{"project", filepath.ToSlash(cwd), "directory"},
	})
	list(outside, outside, root, []projectEntry{
		{"large.txt", filepath.ToSlash(large), "file"},
		{"宿主 file #1.txt", filepath.ToSlash(text), "file"},
	})
	code, body := request(t, ts, http.MethodGet, content+pathQuery(text), nil, testToken)
	if code != http.StatusOK || string(body) != "outside the project" {
		t.Fatalf("preview outside the project: %d %s", code, body)
	}

	for _, tc := range []struct {
		method, endpoint, path, token string
		status                        int
	}{
		{http.MethodGet, browse, outside, "", http.StatusUnauthorized},
		{http.MethodGet, content, text, "", http.StatusUnauthorized},
		{http.MethodGet, browse, "../elsewhere", testToken, http.StatusBadRequest},
		{http.MethodGet, content, "", testToken, http.StatusBadRequest},
		{http.MethodGet, browse, "//server/share", testToken, http.StatusBadRequest},
		{http.MethodGet, "/api/sessions/missing/host-files", outside, testToken, http.StatusNotFound},
		{http.MethodGet, browse, text, testToken, http.StatusNotFound},
		{http.MethodGet, content, outside, testToken, http.StatusNotFound},
		{http.MethodGet, content, large, testToken, http.StatusRequestEntityTooLarge},
		{http.MethodPut, content, text, testToken, http.StatusNotFound},
		{http.MethodGet, base + "/project-files", outside, testToken, http.StatusBadRequest},
		{http.MethodGet, base + "/project-files/text", text, testToken, http.StatusBadRequest},
		{http.MethodPost, base + "/file/link", text, testToken, http.StatusForbidden},
	} {
		code, body := request(t, ts, tc.method, tc.endpoint+pathQuery(tc.path), nil, tc.token)
		if code != tc.status {
			t.Errorf("%s %s %q: %d %s; want %d", tc.method, tc.endpoint, tc.path, code, body, tc.status)
		}
	}

	// Files outside the project download through a link, of any size, with the same path checks.
	link := func(path, token string) (int, []byte) {
		return request(t, ts, http.MethodPost, base+"/file/link?"+url.Values{"path": {path}, "scope": {"host"}}.Encode(), nil, token)
	}
	for path, size := range map[string]int64{text: int64(len("outside the project")), large: maxViewBytes + 1} {
		code, body := link(path, testToken)
		var got struct {
			URL, Name string
			Size      int64
		}
		if code != http.StatusOK || json.Unmarshal(body, &got) != nil || got.Name != filepath.Base(path) || got.Size != size {
			t.Fatalf("link %q: %d %s", path, code, body)
		}
		if code, body = request(t, ts, http.MethodGet, got.URL, nil, ""); code != http.StatusOK || int64(len(body)) != size {
			t.Fatalf("download %q: %d, %d bytes; want %d", path, code, len(body), size)
		}
	}
	for _, tc := range []struct {
		path, token string
		status      int
	}{
		{text, "", http.StatusUnauthorized},
		{"../elsewhere/large.txt", testToken, http.StatusBadRequest},
		{"//server/share/a.txt", testToken, http.StatusBadRequest},
		{outside, testToken, http.StatusNotFound},
	} {
		if code, body := link(tc.path, tc.token); code != tc.status {
			t.Errorf("link %q: %d %s; want %d", tc.path, code, body, tc.status)
		}
	}

	if err := os.Symlink(outside, filepath.Join(root, "link")); err == nil {
		through := filepath.Join(root, "link", filepath.Base(text))
		if code, body := request(t, ts, http.MethodGet, content+pathQuery(through), nil, testToken); code != http.StatusNotFound {
			t.Errorf("preview through a symlink: %d %s", code, body)
		}
		if code, body := link(through, testToken); code != http.StatusNotFound {
			t.Errorf("link through a symlink: %d %s", code, body)
		}
	}
}

func TestHostDirectoriesResolvesConfiguredAlias(t *testing.T) {
	s, ts, _ := setup(t, nil)
	root, err := filepath.EvalSymlinks(s.cfg.Cwd)
	if err != nil {
		t.Fatal(err)
	}
	alias := filepath.Join(t.TempDir(), "configured-folder")
	if err := os.Symlink(root, alias); err != nil {
		t.Skipf("directory symlinks are unavailable: %v", err)
	}
	s.cfg.Cwd = alias
	const endpoint = "/api/host-directories"
	code, body := request(t, ts, http.MethodGet, endpoint, nil, testToken)
	var got hostFileListing
	if code != http.StatusOK || json.Unmarshal(body, &got) != nil || got.Path != filepath.ToSlash(root) {
		t.Fatalf("browse configured alias: %d %s", code, body)
	}
	code, body = request(t, ts, http.MethodGet, endpoint+"?"+url.Values{"path": {alias}}.Encode(), nil, testToken)
	if code != http.StatusNotFound {
		t.Fatalf("browse explicit symlink: %d %s", code, body)
	}
}

func TestHostDirectoriesWithoutSession(t *testing.T) {
	s, ts, _ := setup(t, nil)
	root, err := filepath.EvalSymlinks(s.cfg.Cwd)
	if err != nil {
		t.Fatal(err)
	}
	folder := filepath.Join(root, "新 项目")
	writeFile(t, filepath.Join(folder, "README.md"), "project content")
	file := filepath.Join(root, "skip.txt")
	writeFile(t, file, "not a folder")
	_ = os.Symlink(folder, filepath.Join(root, "link"))
	browse := func(path, token string) (int, []byte) {
		return request(t, ts, http.MethodGet, "/api/host-directories?"+url.Values{"path": {path}}.Encode(), nil, token)
	}
	for _, tc := range []struct {
		path, token string
		status      int
	}{
		{"", "", http.StatusUnauthorized},
		{"../elsewhere", testToken, http.StatusBadRequest},
		{"//server/share", testToken, http.StatusBadRequest},
		{file, testToken, http.StatusNotFound},
	} {
		if code, body := browse(tc.path, tc.token); code != tc.status {
			t.Errorf("browse %q: %d %s; want %d", tc.path, code, body, tc.status)
		}
	}
	code, body := browse("", testToken)
	var listing hostFileListing
	entries := []projectEntry{{"新 项目", filepath.ToSlash(folder), "directory"}}
	if code != http.StatusOK || json.Unmarshal(body, &listing) != nil || listing.Path != filepath.ToSlash(root) ||
		listing.Parent != filepath.ToSlash(filepath.Dir(root)) || !reflect.DeepEqual(listing.Entries, entries) {
		t.Fatalf("default directory listing: %d %s", code, body)
	}
	code, body = browse(folder, testToken)
	listing = hostFileListing{}
	if code != http.StatusOK || json.Unmarshal(body, &listing) != nil ||
		listing.Parent != filepath.ToSlash(root) || len(listing.Entries) != 0 {
		t.Fatalf("child directory listing: %d %s", code, body)
	}
}

func TestCreateHostDirectory(t *testing.T) {
	s, ts, _ := setup(t, nil)
	root, err := filepath.EvalSymlinks(s.cfg.Cwd)
	if err != nil {
		t.Fatal(err)
	}
	file := filepath.Join(root, "plain.txt")
	writeFile(t, file, "not a folder")
	post := func(path, token string) (int, []byte) {
		return request(t, ts, http.MethodPost, "/api/host-directories", map[string]string{"path": path}, token)
	}
	deep := filepath.Join(root, "新 项目", "sub", "leaf")
	if code, body := post(deep, testToken); code != http.StatusCreated {
		t.Fatalf("create nested: %d %s", code, body)
	}
	if info, err := os.Stat(deep); err != nil || !info.IsDir() {
		t.Fatalf("folder not created: %v", err)
	}
	if code, body := post(deep, testToken); code != http.StatusOK {
		t.Fatalf("create existing: %d %s", code, body)
	}
	for _, tc := range []struct {
		path, token string
		status      int
	}{
		{deep, "", http.StatusUnauthorized},
		{"relative/dir", testToken, http.StatusBadRequest},
		{"//server/share/x", testToken, http.StatusBadRequest},
		{file, testToken, http.StatusConflict},
		{filepath.Join(file, "child"), testToken, http.StatusConflict},
	} {
		if code, body := post(tc.path, tc.token); code != tc.status {
			t.Errorf("create %q: %d %s; want %d", tc.path, code, body, tc.status)
		}
	}
}
