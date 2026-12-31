package store

import (
	"context"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func age(t *testing.T, dir string, d time.Duration) {
	t.Helper()
	for _, f := range blobFiles(t, dir) {
		at := time.Now().Add(-d)
		if err := os.Chtimes(f, at, at); err != nil {
			t.Fatal(err)
		}
	}
}

// An image stays while any session refers to it, and goes with the last one.
func TestSweepKeepsSharedImages(t *testing.T) {
	dir := t.TempDir()
	st, err := Open(filepath.Join(dir, "a.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	sweep := func(want int) {
		t.Helper()
		if err := st.sweepImages(context.Background()); err != nil {
			t.Fatal(err)
		}
		if files := blobFiles(t, dir); len(files) != want {
			t.Fatalf("files: %v, want %d", files, want)
		}
	}
	var ids []string
	for range 2 {
		x, err := st.Create("session", dir, ID(), false)
		if err != nil {
			t.Fatal(err)
		}
		text, payload := imageResult("shared")
		if _, err := st.Append(x.ID, "tool_result", text, payload); err != nil {
			t.Fatal(err)
		}
		ids = append(ids, x.ID)
	}
	age(t, dir, time.Hour)
	if err := st.Delete(ids[0]); err != nil {
		t.Fatal(err)
	}
	sweep(1)
	// A file written just now is kept: its event may not be committed yet.
	if _, _, err := st.blobs.save([]byte("pending")); err != nil {
		t.Fatal(err)
	}
	if err := st.Delete(ids[1]); err != nil {
		t.Fatal(err)
	}
	sweep(1)
	age(t, dir, time.Hour)
	sweep(0)
}

func TestImageLimitAndCleanup(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "a.sqlite")
	st, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := st.blobs.save([]byte("old")); err != nil {
		t.Fatal(err)
	}
	age(t, dir, 48*time.Hour)
	if _, _, err := st.blobs.save([]byte("newer")); err != nil {
		t.Fatal(err)
	}
	if u := st.ImageUsage(); u.Count != 2 || u.Bytes != 8 || u.LimitMiB != DefaultImageLimitMiB {
		t.Fatalf("usage: %+v", u)
	}
	if n := st.CleanImages(24 * time.Hour); n != 1 {
		t.Fatalf("cleaned %d older than a day", n)
	}
	if n := st.CleanImages(0); n != 1 || st.ImageUsage().Count != 0 {
		t.Fatalf("cleaned %d of all", n)
	}
	if err := st.SetImageLimitMiB(MinImageLimitMiB); err != nil {
		t.Fatal(err)
	}
	if err := st.Close(); err != nil {
		t.Fatal(err)
	}
	if st, err = Open(path); err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	if u := st.ImageUsage(); u.LimitMiB != MinImageLimitMiB {
		t.Fatalf("limit after reopening: %+v", u)
	}
}
