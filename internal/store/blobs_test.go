package store

import (
	"encoding/base64"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func imageResult(data string) (string, json.RawMessage) {
	content := `[{"type":"image","source":{"type":"base64","media_type":"image/png","data":"` + base64.StdEncoding.EncodeToString([]byte(data)) + `"}},{"type":"text","text":"a<b"}]`
	return content, json.RawMessage(`{"type":"tool_result","tool_use_id":"t1","content":` + content + `}`)
}

func blobFiles(t *testing.T, dir string) []string {
	t.Helper()
	files, err := filepath.Glob(filepath.Join(dir, "blobs", "*", "*"))
	if err != nil {
		t.Fatal(err)
	}
	return files
}

func TestImagesAreStoredAsFiles(t *testing.T) {
	dir := t.TempDir()
	st, err := Open(filepath.Join(dir, "a.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	x, err := st.Create("session", dir, ID(), false)
	if err != nil {
		t.Fatal(err)
	}
	text, payload := imageResult("first image")
	ev, err := st.Append(x.ID, "tool_result", text, payload)
	if err != nil {
		t.Fatal(err)
	}
	// The same key is not recorded twice, the same image not written twice.
	for _, want := range []bool{true, false} {
		if added, err := st.RecordTranscript(x.ID, "key", "tool_result", text, payload); err != nil || added != want {
			t.Fatalf("record: %v %v", added, err)
		}
	}
	history := []Event{{Kind: "tool_result", Text: text, Payload: payload}}
	if err := st.CreateFork(Session{ID: ID(), Title: "fork", Cwd: dir, ClaudeSessionID: ID(), Provider: "claude"}, history, nil, ForkReceipt{}); err != nil {
		t.Fatal(err)
	}
	var inline int
	if err := st.db.QueryRow(`SELECT count(*) FROM events WHERE instr(text,'base64')>0 OR instr(payload,'base64')>0`).Scan(&inline); err != nil || inline != 0 {
		t.Fatalf("inline rows: %d %v", inline, err)
	}
	files := blobFiles(t, dir)
	if len(files) != 1 {
		t.Fatalf("files: %v", files)
	}
	if data, _ := os.ReadFile(files[0]); string(data) != "first image" {
		t.Fatalf("content: %q", data)
	}
	for _, got := range []string{ev.Text, string(ev.Payload)} {
		if !strings.Contains(got, `"type":"blob"`) || !strings.Contains(got, filepath.Base(files[0])) || !strings.Contains(got, `a<b`) {
			t.Fatalf("stored: %s", got)
		}
	}

}

// A full store deletes the images saved longest ago and keeps the new one.
func TestOldestImagesMakeRoom(t *testing.T) {
	old := blobLimit
	blobLimit = 100
	t.Cleanup(func() { blobLimit = old })
	dir := filepath.Join(t.TempDir(), "blobs")
	b := &blobStore{dir: dir}
	path := func(hash string) string { return filepath.Join(dir, hash[:2], hash) }
	save := func(fill string, age time.Duration) string {
		hash, ok, err := b.save([]byte(strings.Repeat(fill, 40)))
		if err != nil || !ok {
			t.Fatalf("save %s: %v %v", fill, ok, err)
		}
		at := time.Now().Add(-age)
		if err := os.Chtimes(path(hash), at, at); err != nil {
			t.Fatal(err)
		}
		return hash
	}
	exists := func(hash string) bool {
		_, err := os.Stat(path(hash))
		return err == nil
	}
	first := save("a", 3*time.Hour)
	second := save("b", 2*time.Hour)
	save("a", 3*time.Hour) // written already
	// Seeing the first again makes the second the oldest.
	if _, _, err := b.save([]byte(strings.Repeat("a", 40))); err != nil {
		t.Fatal(err)
	}
	third := save("c", 0)
	if !exists(first) || exists(second) || !exists(third) || b.used != 80 {
		t.Fatalf("kept: %v %v %v, used %d", exists(first), exists(second), exists(third), b.used)
	}
	if _, ok, err := b.save(make([]byte, 101)); err != nil || ok || !exists(third) {
		t.Fatalf("too large: %v %v", ok, err)
	}
}

// The first start of this version drops the images earlier ones stored inline.
func TestOpenRemovesInlineImages(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "a.sqlite")
	st, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	x, err := st.Create("session", dir, ID(), false)
	if err != nil {
		t.Fatal(err)
	}
	// Rows as earlier versions wrote them, more than one batch, in a database
	// not yet marked as done.
	text, payload := imageResult(strings.Repeat("p", 4000))
	for range compactBatch + 1 {
		if _, err := st.db.Exec(`INSERT INTO events(session_id,kind,text,payload,created_at) VALUES(?,'tool_result',?,?,?)`, x.ID, text, string(payload), now()); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := st.db.Exec(`DELETE FROM host_preferences WHERE key=?`, inlineImagesRemoved); err != nil {
		t.Fatal(err)
	}
	if err := st.Close(); err != nil {
		t.Fatal(err)
	}
	before, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	if st, err = Open(path); err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	var events, inline, dropped, done int
	if err := st.db.QueryRow(`SELECT count(*),
		count(*) FILTER (WHERE instr(text,'base64')>0 OR instr(payload,'base64')>0),
		count(*) FILTER (WHERE instr(payload,'"dropped"')>0),
		(SELECT count(*) FROM host_preferences WHERE key=?) FROM events`, inlineImagesRemoved).Scan(&events, &inline, &dropped, &done); err != nil {
		t.Fatal(err)
	}
	if events != compactBatch+1 || inline != 0 || dropped != events || done != 1 {
		t.Fatalf("events %d inline %d dropped %d done %d", events, inline, dropped, done)
	}
	after, err := os.Stat(path)
	if err != nil || after.Size() >= before.Size() {
		t.Fatalf("size %d -> %d: %v", before.Size(), after.Size(), err)
	}
	if len(blobFiles(t, dir)) != 0 {
		t.Fatal("old images were written to files")
	}
}
