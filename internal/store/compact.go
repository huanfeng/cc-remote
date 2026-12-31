package store

import (
	"database/sql"
	"encoding/json"
	"log"
	"time"
)

// inlineImagesRemoved marks a database that removeInlineImages has finished.
const inlineImagesRemoved = "inline_images_removed"

const compactBatch = 50

// removeInlineImages drops the images that earlier versions stored inside the
// database, keeping their type and size, and returns the space to the disk. It
// runs once, at the first start after the upgrade, before anything else reads
// the database. An interrupted run continues at the next start.
func removeInlineImages(db *sql.DB) error {
	var done bool
	if err := db.QueryRow(`SELECT EXISTS(SELECT 1 FROM host_preferences WHERE key=?)`, inlineImagesRemoved).Scan(&done); err != nil || done {
		return err
	}
	started := time.Now()
	drop := func(mediaType string, data []byte) (imageSource, bool) {
		return imageSource{Type: "dropped", MediaType: mediaType, Bytes: len(data)}, true
	}
	type row struct {
		seq           int64
		text, payload string
	}
	total, last := 0, int64(0)
	for {
		rows, err := db.Query(`SELECT seq,text,payload FROM events WHERE seq>? AND kind='tool_result' AND instr(payload,'"base64"')>0 ORDER BY seq LIMIT ?`, last, compactBatch)
		if err != nil {
			return err
		}
		var changed []row
		n := 0
		for rows.Next() {
			var r row
			if err := rows.Scan(&r.seq, &r.text, &r.payload); err != nil {
				rows.Close()
				return err
			}
			last, n = r.seq, n+1
			text, payload := stripImages("tool_result", r.text, json.RawMessage(r.payload), drop)
			if text != r.text || string(payload) != r.payload {
				changed = append(changed, row{r.seq, text, string(payload)})
			}
		}
		if err := rows.Close(); err != nil {
			return err
		}
		if err := rows.Err(); err != nil {
			return err
		}
		if len(changed) > 0 {
			if total == 0 {
				log.Print("removing images stored in the database by an earlier version; this runs once and may take a minute")
			}
			tx, err := db.Begin()
			if err != nil {
				return err
			}
			for _, r := range changed {
				if _, err := tx.Exec(`UPDATE events SET text=?,payload=? WHERE seq=?`, r.text, r.payload, r.seq); err != nil {
					tx.Rollback()
					return err
				}
			}
			if err := tx.Commit(); err != nil {
				return err
			}
			total += len(changed)
		}
		if n < compactBatch {
			break
		}
	}
	// Free pages may also be left by a run that stopped before vacuuming.
	var free int64
	if err := db.QueryRow(`PRAGMA freelist_count`).Scan(&free); err != nil {
		return err
	}
	if total > 0 || free > 0 {
		if _, err := db.Exec(`VACUUM; PRAGMA wal_checkpoint(TRUNCATE)`); err != nil {
			return err
		}
	}
	if total > 0 {
		log.Printf("removed the images of %d events in %s", total, time.Since(started).Round(time.Second))
	}
	_, err := db.Exec(`INSERT OR REPLACE INTO host_preferences(key,value) VALUES(?,1)`, inlineImagesRemoved)
	return err
}
