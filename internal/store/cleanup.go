package store

// Cleaning up the image files. Deleting a session or rewinding its history
// leaves files behind, and forked sessions share them, so nothing is deleted
// along with an event: a sweep removes the files that no event refers to.

import (
	"context"
	"log"
	"path/filepath"
	"regexp"
	"time"
)

// The bounds of the image store limit, in MiB.
const (
	DefaultImageLimitMiB = 2048
	MinImageLimitMiB     = 100
	MaxImageLimitMiB     = 100 * 1024
)

const imageLimitMiB = "image_limit_mib"

// sweepGrace protects an image whose event may not be committed yet.
const sweepGrace = time.Minute

var blobRef = regexp.MustCompile(`"sha256":"([0-9a-f]{64})"`)

// ImageUsage is what the image files take, and the most they may.
type ImageUsage struct {
	Count    int
	Bytes    int64
	LimitMiB int
}

func (s *Store) ImageUsage() ImageUsage {
	s.blobs.Lock()
	defer s.blobs.Unlock()
	u := ImageUsage{LimitMiB: int(s.blobs.max() >> 20)}
	for _, f := range s.blobs.files() {
		u.Count, u.Bytes = u.Count+1, u.Bytes+f.size
	}
	return u
}

func (s *Store) loadImageLimit() error {
	var limit int64
	err := s.db.QueryRow(`SELECT COALESCE((SELECT value FROM host_preferences WHERE key=?),0)`, imageLimitMiB).Scan(&limit)
	s.blobs.limit = limit << 20
	return err
}

// SetImageLimitMiB saves the limit and deletes the oldest images over it.
func (s *Store) SetImageLimitMiB(limit int) error {
	if _, err := s.db.Exec(`INSERT INTO host_preferences(key,value) VALUES(?,?)
ON CONFLICT(key) DO UPDATE SET value=excluded.value`, imageLimitMiB, limit); err != nil {
		return err
	}
	s.blobs.Lock()
	defer s.blobs.Unlock()
	s.blobs.limit = int64(limit) << 20
	s.blobs.prune(0)
	return nil
}

// CleanImages deletes the images saved at least age ago, all of them when age
// is zero, and returns how many it deleted. Events keep their references.
func (s *Store) CleanImages(age time.Duration) int {
	s.blobs.Lock()
	defer s.blobs.Unlock()
	removed := 0
	for _, f := range s.blobs.files() {
		if (age == 0 || time.Since(f.at) >= age) && s.blobs.remove(f) {
			removed++
		}
	}
	s.blobs.counted = false
	return removed
}

// startSweeper sweeps once, for what an earlier run left behind, and again
// after each request from sweepSoon.
func (s *Store) startSweeper() {
	ctx, cancel := context.WithCancel(context.Background())
	s.stopSweeper = cancel
	s.sweepWanted = make(chan struct{}, 1)
	s.sweepSoon()
	s.sweeper.Add(1)
	go func() {
		defer s.sweeper.Done()
		for {
			select {
			case <-ctx.Done():
				return
			case <-s.sweepWanted:
				if err := s.sweepImages(ctx); err != nil && ctx.Err() == nil {
					log.Printf("clean up unused images: %v", err)
				}
			}
		}
	}()
}

// sweepSoon asks for a sweep without waiting; requests made before it starts
// are served by one.
func (s *Store) sweepSoon() {
	select {
	case s.sweepWanted <- struct{}{}:
	default:
	}
}

// sweepImages deletes the files that no event refers to. Nothing is deleted
// unless every reference was read.
func (s *Store) sweepImages(ctx context.Context) error {
	before := time.Now().Add(-sweepGrace)
	s.blobs.Lock()
	files := s.blobs.files()
	s.blobs.Unlock()
	if len(files) == 0 {
		return nil
	}
	rows, err := s.reads.QueryContext(ctx, `SELECT text,payload FROM events WHERE kind='tool_result' AND (instr(payload,'"sha256"')>0 OR instr(text,'"sha256"')>0)`)
	if err != nil {
		return err
	}
	defer rows.Close()
	used := map[string]bool{}
	for rows.Next() {
		var text, payload string
		if err := rows.Scan(&text, &payload); err != nil {
			return err
		}
		for _, v := range []string{text, payload} {
			for _, m := range blobRef.FindAllStringSubmatch(v, -1) {
				used[m[1]] = true
			}
		}
	}
	if err := rows.Err(); err != nil {
		return err
	}
	s.blobs.Lock()
	defer s.blobs.Unlock()
	removed := 0
	// Listed again: an image seen again during the query is new now.
	for _, f := range s.blobs.files() {
		if !used[filepath.Base(f.path)] && f.at.Before(before) && s.blobs.remove(f) {
			removed++
		}
	}
	s.blobs.counted = false
	if removed > 0 {
		log.Printf("deleted %d images that no session uses", removed)
	}
	return nil
}
