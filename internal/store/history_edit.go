package store

import (
	"database/sql"
	"encoding/json"
	"errors"
)

var ErrHistoryEditChanged = errors.New("the conversation changed before the history edit")

// HistoryEditPlan binds a confirmed edit to the local and native histories.
type HistoryEditPlan struct {
	AnchorSeq         int64              `json:"anchorSeq"`
	LatestSeq         int64              `json:"latestSeq"`
	Token             string             `json:"token"`
	AnchorToken       string             `json:"anchorToken"`
	NativeID          string             `json:"nativeId"`
	BeforeTurnID      string             `json:"beforeTurnId"`
	LatestTurnID      string             `json:"latestTurnId"`
	PredecessorTurnID string             `json:"predecessorTurnId"`
	Resend            *HistoryEditIntent `json:"resend,omitempty"`
}

// HistoryEditIntent keeps the confirmed replacement available if the client
// disconnects after the provider has already changed the native history.
type HistoryEditIntent struct {
	RequestID     string   `json:"requestId"`
	Fingerprint   string   `json:"fingerprint"`
	Text          string   `json:"text"`
	AttachmentIDs []string `json:"attachmentIds"`
}

type HistoryEditReceipt struct {
	Fingerprint string
	Status      string
}

func migrateHistoryEdits(db *sql.DB) error {
	_, err := db.Exec(`CREATE TABLE IF NOT EXISTS session_history_edit_pending (
	session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
	plan TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS session_history_edit_receipts (
	session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
	request_id TEXT NOT NULL,
	fingerprint TEXT NOT NULL,
	status TEXT NOT NULL,
	PRIMARY KEY(session_id, request_id)
);
CREATE INDEX IF NOT EXISTS events_history_reset ON events(session_id,seq) WHERE kind='history_reset';`)
	return err
}

func scanHistoryEditPlan(row *sql.Row) (HistoryEditPlan, error) {
	var plan HistoryEditPlan
	var raw []byte
	err := row.Scan(&raw)
	if err == nil {
		err = json.Unmarshal(raw, &plan)
	}
	return plan, err
}

func (s *Store) PendingHistoryEdit(id string) (HistoryEditPlan, error) {
	return scanHistoryEditPlan(s.db.QueryRow(`SELECT plan FROM session_history_edit_pending WHERE session_id=?`, id))
}

func checkHistoryEditAnchor(tx *sql.Tx, id string, plan HistoryEditPlan) error {
	var matches bool
	err := tx.QueryRow(`SELECT EXISTS(
	SELECT 1 FROM events e JOIN sessions s ON s.id=e.session_id
	WHERE s.id=? AND s.claude_id=? COLLATE NOCASE AND s.resume=1 AND s.mode='managed'
	AND s.status NOT IN ('running','waiting') AND e.seq=? AND e.kind='user'
	AND (SELECT MAX(seq) FROM events WHERE session_id=s.id)=?
)`, id, plan.NativeID, plan.AnchorSeq, plan.LatestSeq).Scan(&matches)
	if err == nil && !matches {
		return ErrHistoryEditChanged
	}
	return err
}

// BeginHistoryEdit journals the boundary and replacement before native rewind.
func (s *Store) BeginHistoryEdit(id string, plan HistoryEditPlan) error {
	data, err := json.Marshal(plan)
	if err != nil {
		return err
	}
	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if err := checkHistoryEditAnchor(tx, id, plan); err != nil {
		return err
	}
	result, err := tx.Exec(`INSERT INTO session_history_edit_pending(session_id,plan) VALUES(?,?) ON CONFLICT(session_id) DO NOTHING`, id, string(data))
	if err != nil {
		return err
	}
	n, err := result.RowsAffected()
	if err != nil {
		return err
	}
	if n == 0 {
		return ErrHistoryEditChanged
	}
	return tx.Commit()
}

func (s *Store) CancelHistoryEdit(id string) error {
	_, err := s.db.Exec(`DELETE FROM session_history_edit_pending WHERE session_id=?`, id)
	return err
}

func (s *Store) HistoryEditReceipt(id, requestID string) (HistoryEditReceipt, error) {
	var receipt HistoryEditReceipt
	err := s.db.QueryRow(`SELECT fingerprint,status FROM session_history_edit_receipts WHERE session_id=? AND request_id=?`, id, requestID).Scan(&receipt.Fingerprint, &receipt.Status)
	if receipt.Status == "running" {
		receipt.Status = "recorded"
	}
	return receipt, err
}

// CommitHistoryEdit replaces the confirmed suffix after native revert succeeds.
// The marker carries a new event sequence so existing transcript readers can
// refresh even when they last saw an event that remains in the prefix.
func (s *Store) CommitHistoryEdit(id, requestID, fingerprint, text string, payload json.RawMessage) error {
	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	plan, err := scanHistoryEditPlan(tx.QueryRow(`SELECT plan FROM session_history_edit_pending WHERE session_id=?`, id))
	if err != nil {
		return err
	}
	if plan.Resend != nil && (plan.Resend.RequestID != requestID || plan.Resend.Fingerprint != fingerprint || plan.Resend.Text != text) {
		return ErrHistoryEditChanged
	}
	if err = checkHistoryEditAnchor(tx, id, plan); err != nil {
		return err
	}
	if _, err = tx.Exec(`DELETE FROM events WHERE session_id=? AND seq>=?`, id, plan.AnchorSeq); err != nil {
		return err
	}
	if _, err = tx.Exec(`DELETE FROM session_completion WHERE session_id=? AND event_seq>=?`, id, plan.AnchorSeq); err != nil {
		return err
	}
	if !json.Valid(payload) {
		payload = json.RawMessage(`null`)
	}
	at := conversationTimestamp(now())
	if _, err = tx.Exec(`INSERT INTO events(session_id,kind,text,payload,created_at) VALUES
	(?,'history_reset','','null',?), (?,'user',?,?,?)`, id, at, id, text, string(payload), at); err != nil {
		return err
	}
	if err = recordConversation(tx, id, "user", text, at); err != nil {
		return err
	}
	if _, err = tx.Exec(`UPDATE sessions SET status='running',updated_at=? WHERE id=?`, at, id); err != nil {
		return err
	}
	if _, err = tx.Exec(`INSERT INTO session_history_edit_receipts(session_id,request_id,fingerprint,status) VALUES(?,?,?,'recorded')`, id, requestID, fingerprint); err != nil {
		return err
	}
	if _, err = tx.Exec(`DELETE FROM session_history_edit_pending WHERE session_id=?`, id); err != nil {
		return err
	}
	if err := tx.Commit(); err != nil {
		return err
	}
	s.sweepSoon()
	return nil
}

func (s *Store) HasHistoryResetAfter(id string, after int64) (bool, error) {
	var reset bool
	err := s.db.QueryRow(`SELECT EXISTS(SELECT 1 FROM events WHERE session_id=? AND kind='history_reset' AND seq>?)`, id, after).Scan(&reset)
	return reset, err
}
