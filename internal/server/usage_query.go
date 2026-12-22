package server

import (
	"slices"
	"time"
)

// Several hosts may be signed in to one account, and the service limits the
// account's usage queries as a whole. Hosts do not know of each other, so the
// user says how many there are and each asks proportionally less often: together
// they stay near what a single host does.
type usageQuery struct {
	Hosts int `json:"hosts"`
	// 0 follows the recommendation for Hosts.
	IntervalMinutes int `json:"intervalMinutes"`
	MinGapMinutes   int `json:"minGapMinutes"`
}

// usageQueryPace is how often the host samples in the background, and the least
// time between two queries for one login whoever asks (pages, monitor, refresh).
type usageQueryPace struct {
	IntervalMinutes int `json:"intervalMinutes"`
	MinGapMinutes   int `json:"minGapMinutes"`
}

const usageMaxHosts = 30

var (
	usageIntervals = []int{10, 20, 30, 60}
	usageGaps      = []int{1, 2, 3, 5, 10, 15, 30}
)

func recommendedPace(hosts int) usageQueryPace {
	atLeast := func(options []int, v int) int {
		for _, o := range options {
			if o >= v {
				return o
			}
		}
		return options[len(options)-1]
	}
	return usageQueryPace{atLeast(usageIntervals, 10*hosts), atLeast(usageGaps, hosts)}
}

func (q usageQuery) valid() bool {
	return q.Hosts >= 1 && q.Hosts <= usageMaxHosts &&
		(q.IntervalMinutes == 0 || slices.Contains(usageIntervals, q.IntervalMinutes)) &&
		(q.MinGapMinutes == 0 || slices.Contains(usageGaps, q.MinGapMinutes))
}

func (q usageQuery) pace() usageQueryPace {
	p := recommendedPace(q.Hosts)
	if q.IntervalMinutes != 0 {
		p.IntervalMinutes = q.IntervalMinutes
	}
	if q.MinGapMinutes != 0 {
		p.MinGapMinutes = q.MinGapMinutes
	}
	// A longer gap would make every other background sample a repeat.
	p.MinGapMinutes = min(p.MinGapMinutes, p.IntervalMinutes)
	return p
}

func (s *Server) usageQuery() usageQuery {
	m := &s.monitor
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.loadLocked(s.cfg.DataDir) != nil {
		return usageQuery{Hosts: 1}
	}
	return m.state.Query
}

func (s *Server) usageGap() time.Duration {
	return time.Duration(s.usageQuery().pace().MinGapMinutes) * time.Minute
}

// usageProbeGap spaces the readings that cost an inference request.
func (s *Server) usageProbeGap() time.Duration {
	q := s.usageQuery()
	return max(time.Duration(q.pace().MinGapMinutes)*time.Minute, min(usageProbeEvery*time.Duration(q.Hosts), usageMaxBackoff))
}
