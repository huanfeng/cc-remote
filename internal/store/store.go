package store

import (
	"cc-remote/internal/engine"
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"log"
	"math"
	"path/filepath"
	"sync"
	"time"

	"cc-remote/internal/i18n"

	_ "modernc.org/sqlite"
)

type Session struct {
	Provider                  string `json:"provider"`
	ProfileID                 string `json:"profileId"`
	ProfileName               string `json:"profileName"`
	ProfileJSON               string `json:"-"`
	ID                        string `json:"id"`
	Title                     string `json:"title"`
	Cwd                       string `json:"cwd"`
	ClaudeSessionID           string `json:"claudeSessionId"`
	CodexLaunchThreadID       string `json:"codexLaunchThreadId,omitempty"`
	Status                    string `json:"status"`
	CreatedAt                 string `json:"createdAt"`
	UpdatedAt                 string `json:"updatedAt"`
	CompletedAt               string `json:"completedAt,omitempty"`
	CompletionEventSeq        int64  `json:"completionEventSeq"`
	CompletionReadAt          string `json:"completionReadAt"`
	LastConversationAt        string `json:"lastConversationAt,omitempty"`
	ConversationTimeEstimated bool   `json:"conversationTimeEstimated,omitempty"`
	Resume                    bool   `json:"-"`
	CanFork                   bool   `json:"canFork,omitempty"`
	ForkedFromID              string `json:"forkedFromId,omitempty"`
	CodexAccountLocked        bool   `json:"codexAccountLocked,omitempty"`
	Mode                      string `json:"mode"`
	Online                    bool   `json:"online"`
	// Warm: a managed session's process is still alive (until the idle reaper ends it).
	Warm bool `json:"warm,omitempty"`
	// Archived sessions are left out of the web's list until they have a new
	// conversation or a running turn (see archived).
	ArchivedAt string `json:"-"`
	Archived   bool   `json:"archived,omitempty"`
	Pinned     bool   `json:"pinned,omitempty"`
	// Per-session launch overrides; empty follows cc-remote preferences.
	PermissionMode string `json:"permissionMode"`
	Model          string `json:"model"`
	Effort         string `json:"effort"`
	// ClaudeArgs are Claude Code options a terminal session starts with (ccr [claude options]).
	ClaudeArgs []string `json:"claudeArgs,omitempty"`
	// Queued holds web messages waiting for Claude (filled in by the server).
	Queued []QueuedMessage `json:"queued,omitempty"`
	// Attached counts the terminals attached to a terminal session (filled in by the server).
	Attached int `json:"attached,omitempty"`
	// Live is a terminal session's status line data (filled in by the server).
	Live *LiveStatus `json:"live,omitempty"`
	// ActiveTasks counts background tasks (subagents, background commands)
	// still running, also after the turn that started them ended (filled in
	// by the server).
	ActiveTasks int `json:"activeTasks,omitempty"`
}

// LiveStatus is what Claude Code reports to its status line, and the spinner
// line while it works.
type LiveStatus struct {
	Retry          *RetryStatus `json:"retry,omitempty"`
	PermissionMode string       `json:"permissionMode,omitempty"`
	Model          string       `json:"model,omitempty"`
	ModelID        string       `json:"modelId,omitempty"`
	Effort         string       `json:"effort,omitempty"`
	CostUSD        float64      `json:"costUSD"`
	DurationMS     int64        `json:"durationMs"`
	ContextTokens  int          `json:"contextTokens"`
	ContextSize    int          `json:"contextSize"`
	ContextPercent float64      `json:"contextPercent"`
	Activity       string       `json:"activity,omitempty"`
	Compacting     bool         `json:"compacting,omitempty"`
	Suggestion     string       `json:"suggestion,omitempty"` // Claude Code's suggested next prompt
}

type RetryStatus struct {
	Message     string `json:"message"`
	Attempt     int    `json:"attempt,omitempty"`
	MaxAttempts int    `json:"maxAttempts,omitempty"`
}

// QueuedMessage is a sent message Claude has not started yet; it becomes a
// "user" event with the same text and payload when its turn starts.
type QueuedMessage struct {
	ID         string `json:"id,omitempty"`
	Editable   bool   `json:"editable,omitempty"`
	CanSendNow bool   `json:"canSendNow,omitempty"`
	// CanInterrupt: it can also be sent by stopping the running turn first
	// (Claude Code, managed); the running tool is then ended, not moved aside.
	CanInterrupt bool `json:"canInterrupt,omitempty"`
	// Dispatch is how the host released it ahead of the queue: "now" (read at
	// the next tool boundary, which is brought forward) or "interrupt" (after
	// the running turn is stopped). Display only; unlike Delivery it does not
	// change how a process exit treats the message.
	Dispatch string `json:"dispatch,omitempty"`
	Delivery string `json:"delivery,omitempty"`
	// Sending: nothing was ahead of it, so it is a plain send the transcript has
	// not shown yet. Clients show it in the conversation, not in the queue.
	Sending bool            `json:"sending,omitempty"`
	Text    string          `json:"text"`
	Payload json.RawMessage `json:"payload,omitempty"`
}

type Event struct {
	Seq              int64           `json:"seq"`
	SessionID        string          `json:"sessionId"`
	Kind             string          `json:"kind"`
	Text             string          `json:"text"`
	Payload          json.RawMessage `json:"payload"`
	CreatedAt        string          `json:"createdAt"`
	Truncated        bool            `json:"truncated,omitempty"` // long tool text was cut for a listing
	Branchable       bool            `json:"branchable,omitempty"`
	EditableInBranch bool            `json:"editableInBranch,omitempty"`
	EditableInPlace  bool            `json:"editableInPlace,omitempty"`
	BranchAnchor     string          `json:"branchAnchor,omitempty"`
}

type Interaction struct {
	ID        string          `json:"id"`
	SessionID string          `json:"sessionId"`
	Kind      string          `json:"kind"`
	ToolName  string          `json:"toolName"`
	Input     json.RawMessage `json:"input"`
	Status    string          `json:"status"`
	CreatedAt string          `json:"createdAt"`
}

// Store keeps two pools on the same WAL database. db is the single writer and
// serves the short reads that go with writes. reads serves the queries whose
// cost grows with the history (statistics, search, message pages): WAL lets
// them run beside the writer, so a slow one does not queue every other request.
type Store struct {
	db, reads *sql.DB
	blobs     blobStore

	sweepWanted chan struct{} // see sweeper
	stopSweeper context.CancelFunc
	sweeper     sync.WaitGroup
}

const readConns = 4

// ResetContext retains events while starting a fresh managed Claude conversation.
func (s *Store) ResetContext(id string) error {
	r, err := s.db.Exec(`UPDATE sessions SET claude_id=?,resume=0,status='idle',updated_at=? WHERE id=? AND mode='managed'`, ID(), now(), id)
	if err != nil {
		return err
	}
	n, err := r.RowsAffected()
	if err == nil && n != 1 {
		return errors.New(i18n.T("managed session not found", "找不到托管会话"))
	}
	return err
}

func ID() string {
	var b [16]byte
	if _, err := rand.Read(b[:]); err != nil {
		panic(err)
	}
	b[6] = (b[6] & 0x0f) | 0x40
	b[8] = (b[8] & 0x3f) | 0x80
	h := hex.EncodeToString(b[:])
	return h[:8] + "-" + h[8:12] + "-" + h[12:16] + "-" + h[16:20] + "-" + h[20:]
}

func now() string { return time.Now().UTC().Format(time.RFC3339Nano) }

const sessionSchema = `id TEXT PRIMARY KEY,title TEXT NOT NULL,cwd TEXT NOT NULL,claude_id TEXT NOT NULL,status TEXT NOT NULL,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,resume INTEGER NOT NULL DEFAULT 0,mode TEXT NOT NULL DEFAULT 'managed',permission_mode TEXT NOT NULL DEFAULT '',model TEXT NOT NULL DEFAULT '',effort TEXT NOT NULL DEFAULT '',claude_args TEXT NOT NULL DEFAULT '[]',provider TEXT NOT NULL DEFAULT 'claude',profile_id TEXT NOT NULL DEFAULT '',profile_json TEXT NOT NULL DEFAULT '',archived_at TEXT NOT NULL DEFAULT '',forked_from_id TEXT NOT NULL DEFAULT '',title_source TEXT NOT NULL DEFAULT '',pinned INTEGER NOT NULL DEFAULT 0,UNIQUE(provider,claude_id)`

const taskStopCandidates = `(kind='tool' AND instr(payload, '"TaskStop"')>0) OR (kind='tool_result' AND instr(text, 'Successfully stopped task: ')>0)`

const taskEventsQuery = `SELECT seq,session_id,kind,text,payload,created_at FROM events WHERE session_id=? AND kind='status' AND text LIKE 'task_%'
UNION ALL SELECT seq,session_id,kind,text,payload,created_at FROM events WHERE session_id=? AND (` + taskStopCandidates + `) ORDER BY seq`

func Open(path string) (*Store, error) {
	db, err := sql.Open("sqlite", path)
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1)
	s := &Store{db: db, blobs: blobStore{dir: filepath.Join(filepath.Dir(path), "blobs")}}
	_, err = db.Exec(`PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;
CREATE TABLE IF NOT EXISTS sessions(` + sessionSchema + `);
CREATE TABLE IF NOT EXISTS host_preferences(key TEXT PRIMARY KEY,value INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS events(seq INTEGER PRIMARY KEY AUTOINCREMENT,session_id TEXT NOT NULL REFERENCES sessions(id),kind TEXT NOT NULL,text TEXT NOT NULL,payload TEXT NOT NULL,created_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS events_session ON events(session_id,seq);
CREATE INDEX IF NOT EXISTS events_tasks ON events(session_id,seq) WHERE kind='status' AND text LIKE 'task_%';
CREATE INDEX IF NOT EXISTS events_task_stops ON events(session_id,seq) WHERE ` + taskStopCandidates + `;
CREATE TABLE IF NOT EXISTS interactions(id TEXT PRIMARY KEY,session_id TEXT NOT NULL REFERENCES sessions(id),kind TEXT NOT NULL,tool_name TEXT NOT NULL,input TEXT NOT NULL,status TEXT NOT NULL,created_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS interactions_session ON interactions(session_id,status);`)
	if err != nil {
		db.Close()
		return nil, err
	}
	for _, c := range []struct{ name, def string }{{"mode", "'managed'"}, {"permission_mode", "''"}, {"model", "''"}, {"effort", "''"}, {"claude_args", "'[]'"}, {"provider", "'claude'"}, {"profile_id", "''"}, {"profile_json", "''"}, {"archived_at", "''"}, {"forked_from_id", "''"}, {"title_source", "''"}} {
		var n int
		if err = db.QueryRow(`SELECT count(*) FROM pragma_table_info('sessions') WHERE name=?`, c.name).Scan(&n); err == nil && n == 0 {
			_, err = db.Exec(`ALTER TABLE sessions ADD COLUMN ` + c.name + ` TEXT NOT NULL DEFAULT ` + c.def)
		}
		if err != nil {
			db.Close()
			return nil, err
		}
	}
	if err = migrateNativeIdentity(db); err != nil {
		db.Close()
		return nil, err
	}
	var pinnedColumn int
	if err = db.QueryRow(`SELECT count(*) FROM pragma_table_info('sessions') WHERE name='pinned'`).Scan(&pinnedColumn); err == nil && pinnedColumn == 0 {
		_, err = db.Exec(`ALTER TABLE sessions ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0`)
	}
	if err != nil {
		db.Close()
		return nil, err
	}
	if _, err = db.Exec(`CREATE TABLE IF NOT EXISTS account_usage_samples(source TEXT NOT NULL,at TEXT NOT NULL,data TEXT NOT NULL,PRIMARY KEY(source,at))`); err != nil {
		return nil, err
	}
	if _, err = db.Exec(`CREATE TABLE IF NOT EXISTS usage_samples(at TEXT PRIMARY KEY,data TEXT NOT NULL)`); err != nil {
		db.Close()
		return nil, err
	}
	if _, err = db.Exec(`CREATE TABLE IF NOT EXISTS channel_transcript(session_id TEXT NOT NULL REFERENCES sessions(id),event_key TEXT NOT NULL,PRIMARY KEY(session_id,event_key))`); err != nil {
		db.Close()
		return nil, err
	}
	if _, err = db.Exec(`CREATE TABLE IF NOT EXISTS session_handoff(session_id TEXT PRIMARY KEY REFERENCES sessions(id),text TEXT NOT NULL)`); err != nil {
		db.Close()
		return nil, err
	}
	if err = migrateSharedSessions(db); err != nil {
		db.Close()
		return nil, err
	}
	if err = migrateConversationActivity(db); err != nil {
		db.Close()
		return nil, err
	}
	if err = migrateCompletionRead(db); err != nil {
		db.Close()
		return nil, err
	}
	if _, err = db.Exec(`CREATE TABLE IF NOT EXISTS session_forks(source TEXT NOT NULL,request_id TEXT NOT NULL,fingerprint TEXT NOT NULL,session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,attachments TEXT NOT NULL,PRIMARY KEY(source,request_id))`); err != nil {
		db.Close()
		return nil, err
	}
	if err = migrateHistoryEdits(db); err != nil {
		db.Close()
		return nil, err
	}
	// Sessions synced before transcripts carried task and teammate events
	// are flagged once, so their first sync does not append those of the
	// whole history (see TranscriptFlag).
	if _, err = db.Exec(`INSERT OR IGNORE INTO channel_transcript SELECT DISTINCT session_id,? FROM channel_transcript c WHERE NOT EXISTS (SELECT 1 FROM channel_transcript v WHERE v.session_id=c.session_id AND v.event_key=?)`, LegacyTasksKey, TranscriptV2Key); err != nil {
		db.Close()
		return nil, err
	}
	if _, err = db.Exec(`INSERT OR IGNORE INTO channel_transcript SELECT DISTINCT session_id,? FROM channel_transcript`, TranscriptV2Key); err != nil {
		db.Close()
		return nil, err
	}
	// Process-local execution cannot survive a host restart. Never replay it automatically.
	note := i18n.T("The host restarted and interrupted the last turn. Check the workspace before continuing.", "宿主已重启，上一轮执行中断。请检查工作区后再继续。")
	_, err = db.Exec(`INSERT INTO events(session_id,kind,text,payload,created_at) SELECT id,'error',?,'null',? FROM sessions WHERE status IN ('running','waiting')`, note, now())
	if err == nil {
		_, err = db.Exec(`UPDATE sessions SET status='interrupted' WHERE status IN ('running','waiting'); UPDATE interactions SET status='expired' WHERE status='pending';`)
	}
	if err != nil {
		db.Close()
		return nil, err
	}
	// Before the index and the read pool: it rewrites and vacuums the file. A
	// failure (a full disk, say) leaves the images and is retried next start.
	if err = removeInlineImages(db); err != nil {
		log.Printf("remove stored images: %v", err)
	}
	// A covering index for the statistics. created_at follows payload in the
	// row, so reading it from the table walks every large tool result.
	if _, err = db.Exec(`CREATE INDEX IF NOT EXISTS events_stats ON events(session_id,kind,created_at)`); err != nil {
		db.Close()
		return nil, err
	}
	// Opened last: the schema and every migration are in place by now.
	s.reads, err = sql.Open("sqlite", path+"?_pragma=query_only(1)&_pragma=busy_timeout(5000)")
	if err != nil {
		db.Close()
		return nil, err
	}
	s.reads.SetMaxOpenConns(readConns)
	s.reads.SetMaxIdleConns(readConns)
	if err = s.loadImageLimit(); err != nil {
		s.reads.Close()
		db.Close()
		return nil, err
	}
	s.startSweeper()
	return s, nil
}

func (s *Store) Close() error {
	s.stopSweeper()
	s.sweeper.Wait()
	return errors.Join(s.reads.Close(), s.db.Close())
}

// migrateNativeIdentity replaces the old inline UNIQUE(claude_id) constraint.
// Open runs without concurrent users on one connection. Disable foreign keys
// before the transaction so replacing the parent preserves its child tables.
func migrateNativeIdentity(db *sql.DB) (err error) {
	var oldUnique int
	if err = db.QueryRow(`SELECT count(*) FROM pragma_index_list('sessions') AS i
WHERE i."unique"=1 AND (SELECT count(*) FROM pragma_index_info(i.name))=1
AND EXISTS (SELECT 1 FROM pragma_index_info(i.name) WHERE name='claude_id')`).Scan(&oldUnique); err != nil || oldUnique == 0 {
		return err
	}
	if _, err = db.Exec(`PRAGMA foreign_keys=OFF`); err != nil {
		return err
	}
	defer func() {
		_, enableErr := db.Exec(`PRAGMA foreign_keys=ON`)
		err = errors.Join(err, enableErr)
	}()
	tx, err := db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if _, err = tx.Exec(`CREATE TABLE sessions_native_identity(` + sessionSchema + `);
INSERT INTO sessions_native_identity (` + sessionColumns + `,title_source) SELECT ` + sessionColumns + `,title_source FROM sessions;
DROP TABLE sessions;
ALTER TABLE sessions_native_identity RENAME TO sessions;`); err != nil {
		return err
	}
	var table, parent string
	var rowID sql.NullInt64
	var key int
	if err = tx.QueryRow(`PRAGMA foreign_key_check`).Scan(&table, &rowID, &parent, &key); err == nil {
		return errors.New("foreign key violation while migrating native session identity")
	} else if err != sql.ErrNoRows {
		return err
	}
	return tx.Commit()
}

// migrateSharedSessions turns sessions of the retired shared mode ("channel")
// into stopped terminal sessions, which resume the same Claude session. Their
// recorded transcript keys get the terminal sessions' Claude session ID prefix,
// so the history is not recorded a second time.
func migrateSharedSessions(db *sql.DB) error {
	tx, err := db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if _, err = tx.Exec(`UPDATE channel_transcript SET event_key=(SELECT lower(claude_id) FROM sessions WHERE sessions.id=channel_transcript.session_id)||':'||event_key WHERE session_id IN (SELECT id FROM sessions WHERE mode='channel')`); err != nil {
		return err
	}
	if _, err = tx.Exec(`UPDATE sessions SET mode='terminal',status='idle' WHERE mode='channel'`); err != nil {
		return err
	}
	return tx.Commit()
}

func (s *Store) Create(title, cwd, claudeID string, resume bool) (Session, error) {
	return s.CreateProvider(title, cwd, claudeID, resume, "claude")
}

func (s *Store) CreateProvider(title, cwd, nativeID string, resume bool, provider string) (Session, error) {
	return s.createProvider(Session{Title: title, Cwd: cwd, ClaudeSessionID: nativeID, Resume: resume, Provider: provider, Mode: "managed"})
}

// CreateTerminal registers the terminal mode, native identity and supplier together.
func (s *Store) CreateTerminal(x Session) (Session, error) {
	x.Mode = "terminal"
	return s.createProvider(x)
}

func (s *Store) createProvider(x Session) (Session, error) {
	if !engine.Valid(x.Provider) {
		return Session{}, errors.New("invalid session provider")
	}
	x.ID, x.Status, x.CreatedAt = ID(), "idle", now()
	x.UpdatedAt = x.CreatedAt
	_, err := s.db.Exec(`INSERT INTO sessions(id,title,cwd,claude_id,status,created_at,updated_at,resume,provider,mode,profile_id,profile_json) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`, x.ID, x.Title, x.Cwd, x.ClaudeSessionID, x.Status, x.CreatedAt, x.UpdatedAt, x.Resume, x.Provider, x.Mode, x.ProfileID, x.ProfileJSON)
	return x, err
}

// sessionColumns are the columns migrateNativeIdentity copies; archived_at is
// added before it runs, so it is always there.
const sessionColumns = `id,title,cwd,claude_id,status,created_at,updated_at,resume,mode,permission_mode,model,effort,claude_args,provider,profile_id,profile_json,archived_at,forked_from_id`

const sessionReadColumns = sessionColumns + `,pinned,COALESCE((SELECT last_at FROM session_activity WHERE session_id=sessions.id),''),COALESCE((SELECT estimated FROM session_activity WHERE session_id=sessions.id),0),COALESCE((SELECT completed_at FROM session_completion WHERE session_id=sessions.id),''),COALESCE((SELECT event_seq FROM session_completion WHERE session_id=sessions.id),0),COALESCE((SELECT read_completed_at FROM session_completion WHERE session_id=sessions.id),'')`

func scanSession(r interface{ Scan(...any) error }) (Session, error) {
	var x Session
	var args string
	err := r.Scan(&x.ID, &x.Title, &x.Cwd, &x.ClaudeSessionID, &x.Status, &x.CreatedAt, &x.UpdatedAt, &x.Resume, &x.Mode, &x.PermissionMode, &x.Model, &x.Effort, &args, &x.Provider, &x.ProfileID, &x.ProfileJSON, &x.ArchivedAt, &x.ForkedFromID, &x.Pinned, &x.LastConversationAt, &x.ConversationTimeEstimated, &x.CompletedAt, &x.CompletionEventSeq, &x.CompletionReadAt)
	if err == nil {
		x.Archived = archived(x)
		_ = json.Unmarshal([]byte(args), &x.ClaudeArgs)
		var profile struct {
			Name string `json:"name"`
		}
		if json.Unmarshal([]byte(x.ProfileJSON), &profile) == nil {
			x.ProfileName = profile.Name
		}
	}
	return x, err
}

func (s *Store) Get(id string) (Session, error) {
	return scanSession(s.db.QueryRow(`SELECT `+sessionReadColumns+` FROM sessions WHERE id=?`, id))
}
func (s *Store) FindClaude(id string) (Session, error) {
	return s.FindNative("claude", id)
}

func (s *Store) FindNative(provider, id string) (Session, error) {
	return scanSession(s.db.QueryRow(`SELECT `+sessionReadColumns+` FROM sessions WHERE provider=? AND claude_id=?`, provider, id))
}

func (s *Store) List() ([]Session, error) {
	r, err := s.db.Query(`SELECT ` + sessionReadColumns + ` FROM sessions ORDER BY julianday(COALESCE(NULLIF((SELECT last_at FROM session_activity WHERE session_id=sessions.id),''),created_at)) DESC,id`)
	if err != nil {
		return nil, err
	}
	defer r.Close()
	out := []Session{}
	for r.Next() {
		x, e := scanSession(r)
		if e != nil {
			return nil, e
		}
		out = append(out, x)
	}
	return out, r.Err()
}

func (s *Store) SetStatus(id, status string) error {
	if status != "completed" {
		_, err := s.db.Exec(`UPDATE sessions SET status=?,updated_at=? WHERE id=?`, status, now(), id)
		return err
	}
	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	at := now()
	// Preserve the completion identity when a duplicate status notification arrives.
	// The watermark is the transcript available at completion, not proof that a
	// terminal's asynchronously imported transcript has already caught up.
	_, err = tx.Exec(`INSERT INTO session_completion(session_id,completed_at,event_seq)
SELECT id,?,COALESCE((SELECT MAX(seq) FROM events WHERE session_id=sessions.id),0)
FROM sessions WHERE id=? AND status!='completed'
ON CONFLICT(session_id) DO UPDATE SET completed_at=excluded.completed_at,event_seq=excluded.event_seq,read_completed_at=''`, at, id)
	if err != nil {
		return err
	}
	if _, err = tx.Exec(`UPDATE sessions SET status=?,updated_at=? WHERE id=?`, status, at, id); err != nil {
		return err
	}
	return tx.Commit()
}
func (s *Store) SetResume(id string) error {
	_, err := s.db.Exec(`UPDATE sessions SET resume=1 WHERE id=?`, id)
	return err
}

// SetClaudeID follows a session to a new Claude session (/clear, /resume). It
// keeps updated_at, which the web reads as "the status was set again".
func (s *Store) SetClaudeID(id, claudeID string) error {
	_, err := s.db.Exec(`UPDATE sessions SET claude_id=? WHERE id=?`, claudeID, id)
	return err
}

// ForgetTerminalThread detaches a terminal session from a thread that no
// longer exists: it starts over as an unverified, fresh terminal.
func (s *Store) ForgetTerminalThread(id string) error {
	_, err := s.db.Exec(`UPDATE sessions SET claude_id=?,resume=0 WHERE id=? AND mode='terminal'`, ID(), id)
	return err
}

// SetClaudeArgs stores the Claude Code options a terminal session starts with.
func (s *Store) SetClaudeArgs(id string, args []string) error {
	if args == nil {
		args = []string{}
	}
	b, _ := json.Marshal(args)
	_, err := s.db.Exec(`UPDATE sessions SET claude_args=? WHERE id=?`, string(b), id)
	return err
}

func (s *Store) SetMode(id, mode string) error {
	_, err := s.db.Exec(`UPDATE sessions SET mode=?,updated_at=? WHERE id=?`, mode, now(), id)
	return err
}

// archived reports whether an archived session is still archived: a
// conversation after it was archived, or a running turn, brings it back
// without anyone clearing archived_at.
func archived(x Session) bool {
	if x.Pinned || x.ArchivedAt == "" || x.Status == "running" || x.Status == "waiting" {
		return false
	}
	at, err := time.Parse(time.RFC3339Nano, x.ArchivedAt)
	if err != nil {
		return false
	}
	last, err := time.Parse(time.RFC3339Nano, x.LastConversationAt)
	return err != nil || !last.After(at)
}

var ErrPinnedSessionArchive = errors.New("cannot archive a pinned session")

// SetArchived archives an unpinned session now, or brings it back.
func (s *Store) SetArchived(id string, on bool) error {
	r, err := s.db.Exec(`UPDATE sessions SET archived_at=?1 WHERE id=?2 AND (?1='' OR pinned=0)`, archivedTimestamp(on), id)
	return s.sessionSettingsResult(id, r, err)
}

func (s *Store) sessionSettingsResult(id string, r sql.Result, err error) error {
	if err != nil {
		return err
	}
	n, err := r.RowsAffected()
	if err != nil || n > 0 {
		return err
	}
	var exists int
	if err = s.db.QueryRow(`SELECT 1 FROM sessions WHERE id=?`, id).Scan(&exists); err != nil {
		return err
	}
	return ErrPinnedSessionArchive
}

func archivedTimestamp(on bool) string {
	if on {
		return conversationTimestamp(now())
	}
	return ""
}

// SetOverrides stores per-session launch overrides used by the next managed turn.
func (s *Store) SetOverrides(id, permissionMode, model, effort string) error {
	_, err := s.db.Exec(`UPDATE sessions SET permission_mode=?,model=?,effort=? WHERE id=?`, permissionMode, model, effort, id)
	return err
}

// UpdateSessionSettings saves a settings patch in one write without advancing conversation activity.
func (s *Store) UpdateSessionSettings(x Session, title *string, archived, pinned *bool) error {
	var archivedAt *string
	if archived != nil {
		at := archivedTimestamp(*archived)
		archivedAt = &at
	}
	r, err := s.db.Exec(`UPDATE sessions SET permission_mode=?1,model=?2,effort=?3,
		title=COALESCE(?4,title),title_source=CASE WHEN ?4 IS NULL THEN title_source ELSE 'user' END,
		archived_at=CASE WHEN ?6=1 THEN '' ELSE COALESCE(?5,archived_at) END,
		pinned=COALESCE(?6,pinned)
		WHERE id=?7 AND (?5 IS NULL OR ?5='' OR COALESCE(?6,pinned)=0)`,
		x.PermissionMode, x.Model, x.Effort, title, archivedAt, pinned, x.ID)
	return s.sessionSettingsResult(x.ID, r, err)
}

// TitleEdited reports whether the user named the session by hand.
func (s *Store) TitleEdited(id string) bool {
	var source string
	return s.db.QueryRow(`SELECT title_source FROM sessions WHERE id=?`, id).Scan(&source) != nil || source != ""
}

// SetTitle syncs the provider title while a session has no manually set title.
func (s *Store) SetTitle(id, title string) error {
	_, err := s.db.Exec(`UPDATE sessions SET title=? WHERE id=? AND title_source=''`, title, id)
	return err
}

// Delete removes a session with its events, interactions and transcript keys in
// one transaction. It returns sql.ErrNoRows when the session does not exist.
func (s *Store) Delete(id string) error {
	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	for _, table := range []string{"events", "interactions", "channel_transcript", "session_activity", "session_handoff"} {
		if _, err = tx.Exec(`DELETE FROM `+table+` WHERE session_id=?`, id); err != nil {
			return err
		}
	}
	r, err := tx.Exec(`DELETE FROM sessions WHERE id=?`, id)
	if err != nil {
		return err
	}
	if n, err := r.RowsAffected(); err != nil || n == 0 {
		if err == nil {
			err = sql.ErrNoRows
		}
		return err
	}
	if err := tx.Commit(); err != nil {
		return err
	}
	s.sweepSoon()
	return nil
}

// RecordTranscript keeps repeated transcript scans idempotent.
func (s *Store) RecordTranscript(id, key, kind, text string, payload json.RawMessage) (bool, error) {
	return s.RecordTranscriptAt(id, key, kind, text, payload, now())
}

// RecordTranscriptAt preserves the source clock; missing timestamps stay unknown.
func (s *Store) RecordTranscriptAt(id, key, kind, text string, payload json.RawMessage, at string) (bool, error) {
	tx, err := s.db.Begin()
	if err != nil {
		return false, err
	}
	defer tx.Rollback()
	r, err := tx.Exec(`INSERT OR IGNORE INTO channel_transcript VALUES(?,?)`, id, key)
	if err != nil {
		return false, err
	}
	n, err := r.RowsAffected()
	if err != nil || n == 0 {
		return false, err
	}
	if len(payload) == 0 {
		payload = json.RawMessage(`null`)
	}
	// The caller computed key from the original content.
	text, payload = stripImages(kind, text, payload, s.blobs.externalize)
	sourceAt := conversationTimestamp(at)
	storedAt := sourceAt
	if storedAt == "" {
		storedAt = now()
	}
	_, err = tx.Exec(`INSERT INTO events(session_id,kind,text,payload,created_at) VALUES(?,?,?,?,?)`, id, kind, text, string(payload), storedAt)
	if err != nil {
		return false, err
	}
	if err = recordConversation(tx, id, kind, text, sourceAt); err != nil {
		return false, err
	}
	return true, tx.Commit()
}

// Transcript flags live among a session's recorded transcript keys, which
// never start with "!". TranscriptV2Key marks a session synced by a host that
// records task and teammate events; LegacyTasksKey one synced before, whose
// next sync only registers those events (they are its old history).
const (
	TranscriptV2Key = "!transcript-v2"
	LegacyTasksKey  = "!legacy-tasks"
)

// MarkTranscript registers a transcript key without recording an event.
func (s *Store) MarkTranscript(id, key string) error {
	_, err := s.db.Exec(`INSERT OR IGNORE INTO channel_transcript VALUES(?,?)`, id, key)
	return err
}

// TranscriptFlag reports whether a session has the flag key.
func (s *Store) TranscriptFlag(id, key string) bool {
	var n int
	_ = s.db.QueryRow(`SELECT count(*) FROM channel_transcript WHERE session_id=? AND event_key=?`, id, key).Scan(&n)
	return n > 0
}

// ClearTranscriptFlag removes a flag key.
func (s *Store) ClearTranscriptFlag(id, key string) error {
	_, err := s.db.Exec(`DELETE FROM channel_transcript WHERE session_id=? AND event_key=?`, id, key)
	return err
}

func (s *Store) Append(id, kind, text string, payload json.RawMessage) (Event, error) {
	return s.AppendAt(id, kind, text, payload, now())
}

// AppendAt records native history without treating import time as conversation time.
func (s *Store) AppendAt(id, kind, text string, payload json.RawMessage, at string) (Event, error) {
	if len(payload) == 0 || !json.Valid(payload) {
		payload = json.RawMessage(`null`)
	}
	sourceAt := conversationTimestamp(at)
	storedAt := sourceAt
	if storedAt == "" {
		storedAt = now()
	}
	text, payload = stripImages(kind, text, payload, s.blobs.externalize)
	x := Event{SessionID: id, Kind: kind, Text: text, Payload: payload, CreatedAt: storedAt}
	tx, err := s.db.Begin()
	if err != nil {
		return x, err
	}
	defer tx.Rollback()
	r, err := tx.Exec(`INSERT INTO events(session_id,kind,text,payload,created_at) VALUES(?,?,?,?,?)`, id, kind, text, string(payload), x.CreatedAt)
	if err != nil {
		return x, err
	}
	x.Seq, err = r.LastInsertId()
	if err != nil {
		return x, err
	}
	if err = recordConversation(tx, id, kind, text, sourceAt); err != nil {
		return x, err
	}
	return x, tx.Commit()
}

// LatestPayload returns the payload of the newest event of kind whose payload
// contains marker, in session id or, when id is empty, in any session.
func (s *Store) LatestPayload(id, kind, marker string) (json.RawMessage, bool, error) {
	q := `SELECT payload FROM events WHERE kind=? AND instr(payload,?)>0`
	args := []any{kind, marker}
	if id != "" {
		q += ` AND session_id=?`
		args = append(args, id)
	}
	var raw string
	err := s.db.QueryRow(q+` ORDER BY seq DESC LIMIT 1`, args...).Scan(&raw)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, false, nil
	}
	if err != nil {
		return nil, false, err
	}
	return json.RawMessage(raw), true, nil
}

// TaskEvents returns task system events and candidate TaskStop call/results in
// chronological order. Partial indexes avoid scanning the entire conversation.
func (s *Store) TaskEvents(id string) ([]Event, error) {
	r, err := s.db.Query(taskEventsQuery, id, id)
	if err != nil {
		return nil, err
	}
	return scanEvents(r)
}

func (s *Store) Events(id string, after int64) ([]Event, error) {
	r, err := s.reads.Query(`SELECT seq,session_id,kind,text,payload,created_at FROM events WHERE session_id=? AND seq>? ORDER BY seq LIMIT 10000`, id, after)
	if err != nil {
		return nil, err
	}
	return scanEvents(r)
}

// EventsPage returns about limit of the newest events before seq `before`
// (0: the latest), and whether older ones exist. Within `reach` events further
// back the page starts at a user message, or else at the nearest event that is
// not a tool result, so a tool call and its result stay on one page.
func (s *Store) EventsPage(id string, before int64, limit, reach int) ([]Event, bool, error) {
	if before <= 0 {
		before = math.MaxInt64
	}
	nth := func(offset int) (int64, error) {
		var seq int64
		err := s.reads.QueryRow(`SELECT seq FROM events WHERE session_id=? AND seq<? ORDER BY seq DESC LIMIT 1 OFFSET ?`, id, before, offset).Scan(&seq)
		if errors.Is(err, sql.ErrNoRows) {
			return 0, nil
		}
		return seq, err
	}
	start, err := nth(limit - 1)
	if err != nil {
		return nil, false, err
	}
	if start > 0 {
		floor, err := nth(limit - 1 + reach)
		if err != nil {
			return nil, false, err
		}
		var user, call sql.NullInt64
		if err := s.reads.QueryRow(`SELECT MAX(CASE WHEN kind='user' THEN seq END), MAX(CASE WHEN kind<>'tool_result' THEN seq END) FROM events WHERE session_id=? AND seq<=? AND seq>=?`, id, start, floor).Scan(&user, &call); err != nil {
			return nil, false, err
		}
		if user.Valid {
			start = user.Int64
		} else if call.Valid {
			start = call.Int64
		}
	}
	r, err := s.reads.Query(`SELECT seq,session_id,kind,text,payload,created_at FROM events WHERE session_id=? AND seq>=? AND seq<? ORDER BY seq`, id, start, before)
	if err != nil {
		return nil, false, err
	}
	out, err := scanEvents(r)
	if err != nil || start == 0 {
		return out, false, err
	}
	var older bool
	err = s.reads.QueryRow(`SELECT EXISTS(SELECT 1 FROM events WHERE session_id=? AND seq<?)`, id, start).Scan(&older)
	return out, older, err
}

// ForkMessages returns the events that match a session's messages to the
// provider's transcript, without loading tool calls and their results. over
// reports a session with more than limit events, which is not matched.
func (s *Store) ForkMessages(id string, limit int) (out []Event, over bool, err error) {
	if err = s.reads.QueryRow(`SELECT EXISTS(SELECT 1 FROM events WHERE session_id=? LIMIT 1 OFFSET ?)`, id, limit).Scan(&over); err != nil || over {
		return nil, over, err
	}
	r, err := s.reads.Query(`SELECT seq,session_id,kind,text,payload,created_at FROM events WHERE session_id=? AND kind IN ('user','assistant','compact') ORDER BY seq`, id)
	if err != nil {
		return nil, false, err
	}
	out, err = scanEvents(r)
	return out, false, err
}

// Event returns one event of a session.
func (s *Store) Event(id string, seq int64) (Event, error) {
	r, err := s.reads.Query(`SELECT seq,session_id,kind,text,payload,created_at FROM events WHERE session_id=? AND seq=?`, id, seq)
	if err != nil {
		return Event{}, err
	}
	out, err := scanEvents(r)
	if err != nil {
		return Event{}, err
	}
	if len(out) == 0 {
		return Event{}, sql.ErrNoRows
	}
	return out[0], nil
}

func scanEvents(r *sql.Rows) ([]Event, error) {
	defer r.Close()
	out := []Event{}
	for r.Next() {
		var x Event
		var raw string
		if err := r.Scan(&x.Seq, &x.SessionID, &x.Kind, &x.Text, &raw, &x.CreatedAt); err != nil {
			return nil, err
		}
		x.Payload = json.RawMessage(raw)
		out = append(out, x)
	}
	return out, r.Err()
}

func (s *Store) AddInteraction(x Interaction) error {
	_, err := s.db.Exec(`INSERT INTO interactions VALUES(?,?,?,?,?,?,?)`, x.ID, x.SessionID, x.Kind, x.ToolName, string(x.Input), "pending", now())
	return err
}
func (s *Store) Resolve(id, status string) error {
	r, err := s.db.Exec(`UPDATE interactions SET status=? WHERE id=? AND status='pending'`, status, id)
	if err != nil {
		return err
	}
	n, _ := r.RowsAffected()
	if n != 1 {
		return i18n.NewError("request already resolved", "该请求已处理")
	}
	return nil
}
func (s *Store) Pending(session string) ([]Interaction, error) {
	q := `SELECT * FROM interactions WHERE status='pending'`
	args := []any{}
	if session != "" {
		q += ` AND session_id=?`
		args = append(args, session)
	}
	q += ` ORDER BY created_at`
	r, err := s.db.Query(q, args...)
	if err != nil {
		return nil, err
	}
	defer r.Close()
	out := []Interaction{}
	for r.Next() {
		var x Interaction
		var raw string
		if err := r.Scan(&x.ID, &x.SessionID, &x.Kind, &x.ToolName, &raw, &x.Status, &x.CreatedAt); err != nil {
			return nil, err
		}
		x.Input = json.RawMessage(raw)
		out = append(out, x)
	}
	return out, r.Err()
}

// UsageSample is the subscription usage read at one time, as JSON.
type UsageSample struct {
	At   time.Time       `json:"at"`
	Data json.RawMessage `json:"data"`
}

// AddUsageSample records a usage reading and drops those older than keep.
func (s *Store) AddUsageSample(at time.Time, data json.RawMessage, keep time.Duration) error {
	if _, err := s.db.Exec(`INSERT OR REPLACE INTO usage_samples(at,data) VALUES(?,?)`, at.UTC().Format(time.RFC3339Nano), string(data)); err != nil {
		return err
	}
	_, err := s.db.Exec(`DELETE FROM usage_samples WHERE at<?`, at.Add(-keep).UTC().Format(time.RFC3339Nano))
	return err
}

// UsageSamples lists the readings since a time, oldest first.
func (s *Store) UsageSamples(since time.Time) ([]UsageSample, error) {
	rows, err := s.db.Query(`SELECT at,data FROM usage_samples WHERE at>=? ORDER BY at`, since.UTC().Format(time.RFC3339Nano))
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []UsageSample
	for rows.Next() {
		var at, data string
		if err := rows.Scan(&at, &data); err != nil {
			return nil, err
		}
		t, err := time.Parse(time.RFC3339Nano, at)
		if err != nil {
			continue
		}
		out = append(out, UsageSample{At: t, Data: json.RawMessage(data)})
	}
	return out, rows.Err()
}

// AddAccountUsageSample is AddUsageSample for a login other than the host's
// own (an OAuth token profile); source is its profile ID.
func (s *Store) AddAccountUsageSample(source string, at time.Time, data json.RawMessage, keep time.Duration) error {
	if _, err := s.db.Exec(`INSERT OR REPLACE INTO account_usage_samples(source,at,data) VALUES(?,?,?)`, source, at.UTC().Format(time.RFC3339Nano), string(data)); err != nil {
		return err
	}
	_, err := s.db.Exec(`DELETE FROM account_usage_samples WHERE source=? AND at<?`, source, at.Add(-keep).UTC().Format(time.RFC3339Nano))
	return err
}

// AccountUsageSamples is UsageSamples for one such login.
func (s *Store) AccountUsageSamples(source string, since time.Time) ([]UsageSample, error) {
	rows, err := s.db.Query(`SELECT at,data FROM account_usage_samples WHERE source=? AND at>=? ORDER BY at`, source, since.UTC().Format(time.RFC3339Nano))
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []UsageSample
	for rows.Next() {
		var at, data string
		if err := rows.Scan(&at, &data); err != nil {
			return nil, err
		}
		if t, err := time.Parse(time.RFC3339Nano, at); err == nil {
			out = append(out, UsageSample{At: t, Data: json.RawMessage(data)})
		}
	}
	return out, rows.Err()
}

// DeleteAccountUsage forgets the readings of a removed login.
func (s *Store) DeleteAccountUsage(source string) error {
	_, err := s.db.Exec(`DELETE FROM account_usage_samples WHERE source=?`, source)
	return err
}

func (s *Store) SetProfile(id, profileID, snapshot string) error {
	result, err := s.db.Exec("UPDATE sessions SET profile_id=?,profile_json=? WHERE id=?", profileID, snapshot, id)
	if err == nil {
		n, e := result.RowsAffected()
		if e != nil {
			return e
		}
		if n == 0 {
			return sql.ErrNoRows
		}
	}
	return err
}
