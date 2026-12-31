package store

// Images in tool results (mostly screenshots) are kept as files beside the
// database, named by their content hash; the event holds a reference:
//
//	{"type":"image","source":{"type":"blob","media_type":"image/png","sha256":"…","bytes":183421}}
//
// When the files would exceed the limit, the ones saved longest ago are
// deleted to make room. Events keep their reference to a deleted file, so a
// reader must treat a missing one as cleaned up.

import (
	"bytes"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"io/fs"
	"log"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"
)

// blobLimit caps the size of the blob directory unless the host sets its own
// limit (see SetImageLimitMiB). A variable for tests.
var blobLimit int64 = DefaultImageLimitMiB << 20

type blobStore struct {
	dir string
	sync.Mutex
	limit   int64 // bytes; 0 means blobLimit
	used    int64
	counted bool // used includes the files already on disk
}

// imageSource is the source of an image block after its data left the event.
type imageSource struct {
	Type      string `json:"type"` // "blob" or "dropped"
	MediaType string `json:"media_type,omitempty"`
	SHA256    string `json:"sha256,omitempty"`
	Bytes     int    `json:"bytes"`
}

// save writes data once and returns its hash; ok is false for an image larger
// than the whole store.
func (b *blobStore) save(data []byte) (hash string, ok bool, err error) {
	sum := sha256.Sum256(data)
	hash = hex.EncodeToString(sum[:])
	path := filepath.Join(b.dir, hash[:2], hash)
	size := int64(len(data))
	b.Lock()
	defer b.Unlock()
	if info, err := os.Stat(path); err == nil && info.Size() == size {
		// Seen again: it counts as new when choosing what to delete.
		_ = os.Chtimes(path, time.Time{}, time.Now())
		return hash, true, nil
	}
	if size > b.max() {
		return hash, false, nil
	}
	if !b.counted || b.used+size > b.max() {
		b.prune(size)
	}
	if err = os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return "", false, err
	}
	// Renamed into place, so a crash cannot leave a short file under the hash.
	f, err := os.CreateTemp(filepath.Dir(path), ".new-*")
	if err != nil {
		return "", false, err
	}
	defer os.Remove(f.Name())
	_, err = f.Write(data)
	if closeErr := f.Close(); err == nil {
		err = closeErr
	}
	if err == nil {
		err = os.Rename(f.Name(), path)
	}
	if err != nil {
		return "", false, err
	}
	b.used += size
	return hash, true, nil
}

type blobFile struct {
	path string
	size int64
	at   time.Time // saved, or last seen again
}

func (b *blobStore) max() int64 {
	if b.limit > 0 {
		return b.limit
	}
	return blobLimit
}

func (b *blobStore) files() []blobFile {
	var files []blobFile
	_ = filepath.WalkDir(b.dir, func(path string, d fs.DirEntry, err error) error {
		if err == nil && d.Type().IsRegular() {
			if info, err := d.Info(); err == nil {
				files = append(files, blobFile{path, info.Size(), info.ModTime()})
			}
		}
		return nil
	})
	return files
}

// remove deletes a file and keeps the count of used bytes. The caller holds the
// lock.
func (b *blobStore) remove(f blobFile) bool {
	if err := os.Remove(f.path); err != nil {
		log.Printf("delete image: %v", err)
		return false
	}
	b.used -= f.size
	return true
}

// prune recounts the files and, when another need bytes would not fit, deletes
// the oldest down to nine tenths of the limit, so that a full store is not
// walked again for every image. The caller holds the lock.
func (b *blobStore) prune(need int64) {
	files := b.files()
	b.used, b.counted = 0, true
	for _, f := range files {
		b.used += f.size
	}
	limit := b.max()
	if b.used+need <= limit {
		return
	}
	slices.SortFunc(files, func(x, y blobFile) int { return x.at.Compare(y.at) })
	keep := min(limit-need, limit/10*9)
	removed := 0
	for _, f := range files {
		if b.used <= keep {
			break
		}
		if b.remove(f) {
			removed++
		}
	}
	log.Printf("image store reached its %d MB limit; deleted the %d oldest images", limit>>20, removed)
}

// externalize moves an image to a file. An image that cannot be written stays
// inline rather than being lost.
func (b *blobStore) externalize(mediaType string, data []byte) (imageSource, bool) {
	hash, ok, err := b.save(data)
	if err != nil {
		log.Printf("save tool result image: %v", err)
		return imageSource{}, false
	}
	if !ok {
		return imageSource{Type: "dropped", MediaType: mediaType, Bytes: len(data)}, true
	}
	return imageSource{Type: "blob", MediaType: mediaType, SHA256: hash, Bytes: len(data)}, true
}

type imageSink func(mediaType string, data []byte) (imageSource, bool)

// stripImages returns a tool result's text and payload with the data of their
// image blocks handed to sink. The payload is the tool_result block; the text
// repeats its content array as JSON. Anything else is returned unchanged.
func stripImages(kind, text string, payload json.RawMessage, sink imageSink) (string, json.RawMessage) {
	if kind != "tool_result" {
		return text, payload
	}
	if bytes.Contains(payload, []byte(`"base64"`)) {
		var block map[string]any
		if decodeJSON(payload, &block) == nil {
			if content, ok := block["content"].([]any); ok && stripBlocks(content, sink) {
				if out, err := encodeJSON(block); err == nil {
					payload = out
				}
			}
		}
	}
	if strings.HasPrefix(text, "[") && strings.Contains(text, `"base64"`) {
		var content []any
		if decodeJSON([]byte(text), &content) == nil && stripBlocks(content, sink) {
			if out, err := encodeJSON(content); err == nil {
				text = string(out)
			}
		}
	}
	return text, payload
}

func stripBlocks(content []any, sink imageSink) (changed bool) {
	for _, item := range content {
		block, _ := item.(map[string]any)
		if block == nil || block["type"] != "image" {
			continue
		}
		source, _ := block["source"].(map[string]any)
		if source == nil || source["type"] != "base64" {
			continue
		}
		encoded, _ := source["data"].(string)
		data, err := base64.StdEncoding.DecodeString(encoded)
		if err != nil || len(data) == 0 {
			continue
		}
		mediaType, _ := source["media_type"].(string)
		if next, ok := sink(mediaType, data); ok {
			block["source"] = next
			changed = true
		}
	}
	return changed
}

func decodeJSON(raw []byte, v any) error {
	d := json.NewDecoder(bytes.NewReader(raw))
	d.UseNumber() // keep large integers exact
	return d.Decode(v)
}

func encodeJSON(v any) ([]byte, error) {
	var b bytes.Buffer
	e := json.NewEncoder(&b)
	e.SetEscapeHTML(false)
	if err := e.Encode(v); err != nil {
		return nil, err
	}
	return bytes.TrimRight(b.Bytes(), "\n"), nil
}
