package store

import (
	"database/sql"
	"encoding/json"
	"errors"
	"path/filepath"
	"reflect"
	"testing"
)

func TestCommitHistoryEditReplacesConfirmedSuffix(t *testing.T) {
	for _, tc := range []struct {
		name   string
		prefix bool
	}{{name: "keep earlier turn", prefix: true}, {name: "edit first message"}} {
		t.Run(tc.name, func(t *testing.T) {
			path := filepath.Join(t.TempDir(), "state.sqlite")
			s, err := Open(path)
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { _ = s.Close() })
			x, err := s.CreateProvider("Codex", "/tmp", ID(), true, "codex")
			if err != nil {
				t.Fatal(err)
			}
			other, err := s.CreateProvider("Other Codex", "/tmp", ID(), true, "codex")
			if err != nil {
				t.Fatal(err)
			}
			var prefix []Event
			if tc.prefix {
				prefix = append(prefix, historyEditEvent(t, s, x.ID, "user", "keep question"), historyEditEvent(t, s, x.ID, "assistant", "keep answer"))
			}
			anchor := historyEditEvent(t, s, x.ID, "user", "old question")
			historyEditEvent(t, s, x.ID, "tool", "old tool event")
			unrelated := historyEditEvent(t, s, other.ID, "user", "unrelated question")
			latest := historyEditEvent(t, s, x.ID, "assistant", "old answer")
			if err = s.SetStatus(x.ID, "completed"); err != nil {
				t.Fatal(err)
			}
			plan := HistoryEditPlan{
				AnchorSeq: anchor.Seq, LatestSeq: latest.Seq, Token: "snapshot", AnchorToken: "anchor", NativeID: x.ClaudeSessionID,
				BeforeTurnID: "second", LatestTurnID: "third", PredecessorTurnID: "first",
				Resend: &HistoryEditIntent{RequestID: "request", Fingerprint: "fingerprint", Text: "new question", AttachmentIDs: []string{"attachment"}},
			}
			if err := s.BeginHistoryEdit(x.ID, plan); err != nil {
				t.Fatal(err)
			}
			if err := s.Close(); err != nil {
				t.Fatal(err)
			}
			reopened, err := Open(path)
			if err != nil {
				t.Fatal(err)
			}
			s = reopened
			if got, err := s.PendingHistoryEdit(x.ID); err != nil || !reflect.DeepEqual(got, plan) {
				t.Fatalf("reopened plan = %+v, %v", got, err)
			}
			payload := json.RawMessage(`{"attachments":[{"id":"attachment"}]}`)
			if err := s.CommitHistoryEdit(x.ID, "request", "fingerprint", "different question", payload); !errors.Is(err, ErrHistoryEditChanged) {
				t.Fatalf("accepted a different replacement: %v", err)
			}
			if err := s.CommitHistoryEdit(x.ID, "request", "fingerprint", "new question", payload); err != nil {
				t.Fatal(err)
			}
			events, err := s.Events(x.ID, 0)
			if err != nil || len(events) != len(prefix)+2 {
				t.Fatalf("edited events = %+v, %v", events, err)
			}
			for i := range prefix {
				if events[i].Seq != prefix[i].Seq || events[i].Text != prefix[i].Text {
					t.Fatalf("earlier event changed: %+v", events[i])
				}
			}
			marker, message := events[len(prefix)], events[len(prefix)+1]
			if marker.Kind != "history_reset" || marker.Seq <= latest.Seq || message.Kind != "user" || message.Text != "new question" || string(message.Payload) != string(payload) || message.Seq <= marker.Seq {
				t.Fatalf("unexpected replacement: %+v %+v", marker, message)
			}
			if reset, err := s.HasHistoryResetAfter(x.ID, latest.Seq); err != nil || !reset {
				t.Fatalf("client with previous cursor: reset = %v, %v", reset, err)
			}
			if reset, err := s.HasHistoryResetAfter(x.ID, marker.Seq); err != nil || reset {
				t.Fatalf("client after reset: reset = %v, %v", reset, err)
			}
			if got, err := s.Event(other.ID, unrelated.Seq); err != nil || got.Text != unrelated.Text {
				t.Fatalf("unrelated event changed: %+v %v", got, err)
			}
			if got, err := s.Get(x.ID); err != nil || got.ClaudeSessionID != x.ClaudeSessionID || got.Status != "running" || got.CompletedAt != "" || got.LastConversationAt != message.CreatedAt {
				t.Fatalf("edited session = %+v, %v", got, err)
			}
			if _, err := s.PendingHistoryEdit(x.ID); !errors.Is(err, sql.ErrNoRows) {
				t.Fatalf("finished edit still pending: %v", err)
			}
			for range 2 {
				if got, err := s.HistoryEditReceipt(x.ID, "request"); err != nil || got != (HistoryEditReceipt{Fingerprint: "fingerprint", Status: "recorded"}) {
					t.Fatalf("receipt = %+v, %v", got, err)
				}
			}
			if err := s.SetStatus(x.ID, "interrupted"); err != nil {
				t.Fatal(err)
			}
			plan.AnchorSeq, plan.LatestSeq = message.Seq, message.Seq
			plan.Resend = &HistoryEditIntent{RequestID: "request", Fingerprint: "different fingerprint", Text: "duplicate question"}
			if err := s.BeginHistoryEdit(x.ID, plan); err != nil {
				t.Fatal(err)
			}
			if err := s.CommitHistoryEdit(x.ID, "request", "different fingerprint", "duplicate question", nil); err == nil {
				t.Fatal("duplicate receipt replaced the transcript")
			}
			if after, err := s.Events(x.ID, 0); err != nil || len(after) != len(events) || after[len(after)-1].Seq != message.Seq {
				t.Fatalf("failed receipt changed the transcript: %+v, %v", after, err)
			}
			if got, err := s.PendingHistoryEdit(x.ID); err != nil || !reflect.DeepEqual(got, plan) {
				t.Fatalf("failed receipt changed the pending plan: %+v, %v", got, err)
			}
		})
	}
}

func TestHistoryEditRejectsChangedHistory(t *testing.T) {
	s, err := Open(filepath.Join(t.TempDir(), "state.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	x, err := s.CreateProvider("Codex", "/tmp", ID(), true, "codex")
	if err != nil {
		t.Fatal(err)
	}
	anchor := historyEditEvent(t, s, x.ID, "user", "question")
	answer := historyEditEvent(t, s, x.ID, "assistant", "answer")
	plan := HistoryEditPlan{AnchorSeq: anchor.Seq, LatestSeq: anchor.Seq, NativeID: x.ClaudeSessionID}
	if err := s.BeginHistoryEdit(x.ID, plan); !errors.Is(err, ErrHistoryEditChanged) {
		t.Fatalf("accepted stale plan: %v", err)
	}
	plan.LatestSeq = answer.Seq
	if err := s.BeginHistoryEdit(x.ID, plan); err != nil {
		t.Fatal(err)
	}
	if err := s.BeginHistoryEdit(x.ID, plan); !errors.Is(err, ErrHistoryEditChanged) {
		t.Fatalf("replaced pending plan: %v", err)
	}
	latest := historyEditEvent(t, s, x.ID, "user", "newer request")
	if err := s.CommitHistoryEdit(x.ID, "request", "fingerprint", "new question", nil); !errors.Is(err, ErrHistoryEditChanged) {
		t.Fatalf("accepted changed history: %v", err)
	}
	if events, err := s.Events(x.ID, 0); err != nil || len(events) != 3 || events[0].Seq != anchor.Seq || events[2].Seq != latest.Seq {
		t.Fatalf("stale edit changed events: %+v, %v", events, err)
	}
	if got, err := s.PendingHistoryEdit(x.ID); err != nil || got != plan {
		t.Fatalf("stale edit changed pending plan: %+v, %v", got, err)
	}
	if _, err := s.HistoryEditReceipt(x.ID, "request"); !errors.Is(err, sql.ErrNoRows) {
		t.Fatalf("stale edit left a receipt: %v", err)
	}
	if err := s.CancelHistoryEdit(x.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := s.PendingHistoryEdit(x.ID); !errors.Is(err, sql.ErrNoRows) {
		t.Fatalf("canceled edit still pending: %v", err)
	}
}

func historyEditEvent(t *testing.T, s *Store, id, kind, text string) Event {
	t.Helper()
	event, err := s.Append(id, kind, text, nil)
	if err != nil {
		t.Fatal(err)
	}
	return event
}
