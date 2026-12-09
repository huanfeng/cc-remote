package store

import "database/sql"

// SetHandoff stores context that rides along with a session's first message.
func (s *Store) SetHandoff(id, text string) error {
	_, err := s.db.Exec(`INSERT OR REPLACE INTO session_handoff(session_id,text) VALUES(?,?)`, id, text)
	return err
}

// Handoff returns the pending context, or "" when there is none.
func (s *Store) Handoff(id string) string {
	var text string
	if err := s.db.QueryRow(`SELECT text FROM session_handoff WHERE session_id=?`, id).Scan(&text); err != nil && err != sql.ErrNoRows {
		return ""
	}
	return text
}

// ClearHandoff drops the pending context once a message carried it.
func (s *Store) ClearHandoff(id string) error {
	_, err := s.db.Exec(`DELETE FROM session_handoff WHERE session_id=?`, id)
	return err
}
