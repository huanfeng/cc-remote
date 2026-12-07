package server

import (
	"encoding/json"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestEditProjectText(t *testing.T) {
	_, host, st := setup(t, nil)
	cwd := t.TempDir()
	session, err := st.Create("test", cwd, "test-native", false)
	if err != nil {
		t.Fatal(err)
	}
	const relative = "docs/hello 世界.txt"
	file := filepath.Join(cwd, filepath.FromSlash(relative))
	if err := os.Mkdir(filepath.Dir(file), 0755); err != nil {
		t.Fatal(err)
	}
	const original = "\xef\xbb\xbfhello\r\nworld\r\n"
	if err := os.WriteFile(file, []byte(original), 0640); err != nil {
		t.Fatal(err)
	}
	before, err := os.Stat(file)
	if err != nil {
		t.Fatal(err)
	}
	base := "/api/sessions/" + session.ID + "/project-files/text"
	target := base + "?path=" + url.QueryEscape(relative)
	code, body := request(t, host, "GET", target, nil, testToken)
	var loaded struct{ Text, Revision string }
	if code != 200 || json.Unmarshal(body, &loaded) != nil || loaded.Text != original || loaded.Revision == "" {
		t.Fatalf("read = %d %s", code, body)
	}
	put := func(target, text string) (int, string) {
		t.Helper()
		req, err := http.NewRequest("PUT", host.URL+target, strings.NewReader(text))
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Authorization", "Bearer "+testToken)
		resp, err := host.Client().Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		body, err := io.ReadAll(resp.Body)
		if err != nil {
			t.Fatal(err)
		}
		return resp.StatusCode, string(body)
	}
	edit := target + "&revision=" + loaded.Revision
	for _, invalid := range []struct {
		text string
		code int
	}{
		{"binary\x00", http.StatusUnsupportedMediaType},
		{strings.Repeat("x", maxProjectText+1), http.StatusRequestEntityTooLarge},
	} {
		if code, body := put(edit, invalid.text); code != invalid.code {
			t.Fatalf("invalid edit = %d %s, want %d", code, body, invalid.code)
		}
	}
	if code, body := put(edit, "更新\nfile\n"); code != http.StatusNoContent {
		t.Fatalf("save = %d %s", code, body)
	}
	if code, body := put(edit, "stale"); code != http.StatusConflict {
		t.Fatalf("stale save = %d %s", code, body)
	}
	if got, err := os.ReadFile(file); err != nil || string(got) != "\xef\xbb\xbf更新\r\nfile\r\n" {
		t.Fatalf("on disk = %q, %v", got, err)
	}
	after, err := os.Stat(file)
	if err != nil || after.Mode().Perm() != before.Mode().Perm() {
		t.Fatalf("mode changed: %v vs %v, %v", before, after, err)
	}
	if entries, err := os.ReadDir(filepath.Dir(file)); err != nil || len(entries) != 1 {
		t.Fatalf("temporary file left: %v, %v", entries, err)
	}

	const secret = ".git/config"
	outside := filepath.Join(t.TempDir(), "outside.txt")
	if err := os.WriteFile(outside, []byte("outside"), 0600); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{secret, "../outside.txt", outside, "missing.txt"} {
		if code, _ := put(base+"?path="+url.QueryEscape(name)+"&revision="+loaded.Revision, "new"); code != 400 && code != 404 {
			t.Fatalf("save outside a project text file (%q) returned %d", name, code)
		}
	}
	if err := os.Symlink(outside, filepath.Join(cwd, "linked.txt")); err == nil {
		if code, _ := put(base+"?path=linked.txt&revision="+textRevision([]byte("outside")), "new"); code != 404 {
			t.Fatalf("save through symlink returned %d", code)
		}
	}
	if got, err := os.ReadFile(outside); err != nil || string(got) != "outside" {
		t.Fatalf("outside file changed: %q, %v", got, err)
	}
}

func TestEditHostTextOutsideProject(t *testing.T) {
	_, host, st := setup(t, nil)
	session, err := st.Create("test", t.TempDir(), "test-native", false)
	if err != nil {
		t.Fatal(err)
	}
	outsideDir, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	file := filepath.Join(outsideDir, "outside.txt")
	const original = "outside\r\n"
	if err := os.WriteFile(file, []byte(original), 0600); err != nil {
		t.Fatal(err)
	}
	base := "/api/sessions/" + session.ID + "/host-files/text"
	target := base + "?path=" + url.QueryEscape(file)
	code, body := request(t, host, "GET", target, nil, testToken)
	var loaded struct{ Text, Revision string }
	if code != 200 || json.Unmarshal(body, &loaded) != nil || loaded.Text != original || loaded.Revision != textRevision([]byte(original)) {
		t.Fatalf("read = %d %s", code, body)
	}
	put := func(target, token string) int {
		t.Helper()
		req, err := http.NewRequest(http.MethodPut, host.URL+target+"&revision="+loaded.Revision, strings.NewReader("edited\n"))
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Authorization", "Bearer "+token)
		resp, err := host.Client().Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		return resp.StatusCode
	}
	if code := put(target, "invalid"); code != http.StatusUnauthorized {
		t.Fatalf("unauthorized save = %d", code)
	}
	if code := put(target, testToken); code != http.StatusNoContent {
		t.Fatalf("save = %d", code)
	}
	if code := put(target, testToken); code != http.StatusConflict {
		t.Fatalf("stale save = %d", code)
	}
	if got, err := os.ReadFile(file); err != nil || string(got) != "edited\r\n" {
		t.Fatalf("on disk = %q, %v", got, err)
	}
	link := filepath.Join(outsideDir, "linked.txt")
	if err := os.Symlink(file, link); err == nil {
		if code := put(base+"?path="+url.QueryEscape(link), testToken); code != http.StatusNotFound {
			t.Fatalf("save through symlink = %d", code)
		}
	}
}
