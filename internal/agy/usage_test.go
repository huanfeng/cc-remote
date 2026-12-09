package agy

import (
	"math"
	"strings"
	"testing"
)

const sampleUsage = `{"conversation_id":"","status":"SUCCESS","response":"x","command":{"name":"usage","data":{"groups":[
{"name":"Gemini Models","buckets":[
 {"id":"gemini-weekly","window":"weekly","remaining_fraction":0.75,"reset_time":"2026-12-16T03:47:43Z"},
 {"id":"gemini-5h","window":"5h","remaining_fraction":0.25,"reset_time":"2026-12-09T08:47:43Z"}]},
{"name":"Claude and GPT models","buckets":[
 {"id":"3p-weekly","window":"weekly","remaining_fraction":0.7},
 {"id":"3p-5h","window":"5h","remaining_fraction":1},
 {"id":"future","window":"monthly","remaining_fraction":0.5},
 {"id":"broken","window":"5h"}]}]}}}`

func TestParseUsage(t *testing.T) {
	u, err := ParseUsage([]byte(sampleUsage))
	if err != nil || !u.Available || u.Provider != "agy" {
		t.Fatalf("%+v %v", u, err)
	}
	w := u.Usage.Windows
	if len(w) != 4 { // the unknown window and the one without a fraction are skipped
		t.Fatalf("windows %+v", w)
	}
	check := func(i int, name string, percent float64, minutes int64, reset string) {
		t.Helper()
		if w[i].Name != name || math.Abs(w[i].Percent-percent) > 1e-9 || w[i].WindowMinutes != minutes || w[i].ResetsAt != reset {
			t.Errorf("window %d = %+v", i, w[i])
		}
	}
	check(0, "Gemini", 25, 10080, "2026-12-16T03:47:43Z")
	check(1, "Gemini", 75, 300, "2026-12-09T08:47:43Z")
	check(2, "Claude/GPT", 30, 10080, "")
	check(3, "Claude/GPT", 0, 300, "")
}

func TestParseUsageRejectsUnusableOutput(t *testing.T) {
	for name, in := range map[string]string{
		"not json": "Gemini Models\tWeekly",
		"failed":   `{"status":"ERROR","command":{"data":{"groups":[]}}}`,
		"empty":    `{"status":"SUCCESS","command":{"data":{"groups":[]}}}`,
	} {
		if _, err := ParseUsage([]byte(in)); err == nil {
			t.Errorf("%s accepted", name)
		}
	}
	if u, _ := ParseUsage([]byte(strings.Replace(sampleUsage, `"remaining_fraction":0.75`, `"remaining_fraction":-3`, 1))); u.Usage.Windows[0].Percent != 100 {
		t.Errorf("out-of-range fraction not clamped: %+v", u.Usage.Windows[0])
	}
}
