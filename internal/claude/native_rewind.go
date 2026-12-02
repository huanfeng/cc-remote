package claude

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"slices"
	"sort"
)

type nativeRewindMarker struct {
	cut, parent string
	at          int64
}

type nativeRewindRange struct{ from, to int64 }

func readNativeRewindMarkers(ctx context.Context, f *os.File, start, end int64) ([]nativeRewindMarker, error) {
	var markers []nativeRewindMarker
	err := scanNativeRewindRows(ctx, f, start, end, func(row []byte, at int64) error {
		if !bytes.Contains(row, []byte(`"explicit"`)) || !bytes.Contains(row, []byte(`"last-prompt"`)) {
			return nil
		}
		var record struct {
			Type     string          `json:"type"`
			Explicit bool            `json:"explicit"`
			Rewound  bool            `json:"rewound"`
			Cut      string          `json:"cutUuid"`
			Leaf     json.RawMessage `json:"leafUuid"`
		}
		if json.Unmarshal(row, &record) != nil || record.Type != "last-prompt" || !record.Explicit {
			return nil
		}
		var parent string
		if !bytes.Equal(record.Leaf, []byte("null")) && (json.Unmarshal(record.Leaf, &parent) != nil || !uuidPattern.MatchString(parent)) {
			return nil
		}
		if record.Rewound && uuidPattern.MatchString(record.Cut) {
			markers = append(markers, nativeRewindMarker{cut: record.Cut, parent: parent, at: at})
		} else if !record.Rewound && record.Cut == "" && parent != "" {
			markers = append(markers, nativeRewindMarker{parent: parent, at: at})
		}
		return nil
	})
	return markers, err
}

// Claude keeps old records on disk and appends an explicit cut when it rewinds.
// A replacement is appended after that cut. Combining the discarded ranges
// keeps earlier rewinds in effect when a later cut restores a shorter prefix.
func resolveNativeRewindRanges(ctx context.Context, f *os.File, start int64, markers []nativeRewindMarker) ([]nativeRewindRange, nativeRewindMarker, error) {
	targets, leaves := make(map[string]int64), make(map[string]int64)
	for _, marker := range markers {
		if marker.cut != "" {
			targets[marker.cut] = -1
		} else {
			leaves[marker.parent] = -1
		}
	}
	if len(targets) == 0 {
		return nil, nativeRewindMarker{}, nil
	}
	err := scanNativeRewindRows(ctx, f, start, markers[len(markers)-1].at, func(row []byte, at int64) error {
		if !bytes.Contains(row, []byte(`"uuid"`)) {
			return nil
		}
		var record struct {
			Type      string `json:"type"`
			UUID      string `json:"uuid"`
			Sidechain bool   `json:"isSidechain"`
		}
		if json.Unmarshal(row, &record) == nil && !record.Sidechain {
			if offset, ok := targets[record.UUID]; ok && offset < 0 {
				targets[record.UUID] = at
			}
			if offset, ok := leaves[record.UUID]; ok && offset < 0 && (record.Type == "user" || record.Type == "assistant") {
				leaves[record.UUID] = at
			}
		}
		return nil
	})
	if err != nil {
		return nil, nativeRewindMarker{}, err
	}
	ranges := make([]nativeRewindRange, 0, len(markers))
	active := make([]nativeRewindMarker, 0, len(markers))
	for _, marker := range markers {
		if marker.cut == "" {
			// Claude can restore the previous leaf with an explicit non-rewind
			// pointer when a queued turn races a rewind. That pointer must
			// identify a row the latest cut actually removed.
			leaf := leaves[marker.parent]
			if last := len(ranges) - 1; last >= 0 && ranges[last].contains(leaf) &&
				!slices.ContainsFunc(ranges[:last], func(r nativeRewindRange) bool { return r.contains(leaf) }) {
				// Restore through the new leaf. The marker no longer proves a
				// rewind even if other rows after that leaf are still hidden.
				ranges[last].from = leaf + 1
				active[last] = nativeRewindMarker{}
			}
			continue
		}
		from := targets[marker.cut]
		if from < 0 && start > 0 {
			from = start // The cut can precede the bounded native history window.
		}
		if from < 0 || from >= marker.at {
			return nil, nativeRewindMarker{}, fmt.Errorf("Claude rewind target %s is missing from the transcript", marker.cut)
		}
		ranges = append(ranges, nativeRewindRange{from: from, to: marker.at})
		active = append(active, marker)
	}
	if len(active) == 0 {
		return nil, nativeRewindMarker{}, nil
	}
	var latest nativeRewindMarker
	for i := len(active) - 1; i >= 0; i-- {
		if active[i].cut != "" {
			latest = active[i]
			break
		}
	}
	sort.Slice(ranges, func(i, j int) bool { return ranges[i].from < ranges[j].from })
	merged := ranges[:1]
	for _, curr := range ranges[1:] {
		last := &merged[len(merged)-1]
		if curr.from > last.to {
			merged = append(merged, curr)
		} else {
			last.to = max(last.to, curr.to)
		}
	}
	return merged, latest, nil
}

func (r nativeRewindRange) contains(at int64) bool { return r.from <= at && at < r.to }

func nativeRewindVisible(ranges []nativeRewindRange, at int64) bool {
	i := sort.Search(len(ranges), func(i int) bool { return at < ranges[i].to })
	return i == len(ranges) || at < ranges[i].from
}

func nativeRewindRanges(ctx context.Context, f *os.File) ([]nativeRewindRange, error) {
	info, err := f.Stat()
	if err != nil {
		return nil, err
	}
	markers, err := readNativeRewindMarkers(ctx, f, 0, info.Size())
	if err != nil {
		return nil, err
	}
	ranges, _, err := resolveNativeRewindRanges(ctx, f, 0, markers)
	return ranges, err
}

func scanNativeRewindRows(ctx context.Context, f *os.File, start, end int64, visit func([]byte, int64) error) error {
	scanner := bufio.NewScanner(io.NewSectionReader(f, start, end-start))
	scanner.Buffer(make([]byte, 64<<10), nativeSearchRecordLimit)
	at, consumed := start, start
	scanner.Split(func(data []byte, eof bool) (int, []byte, error) {
		advance, line, err := bufio.ScanLines(data, eof)
		at, consumed = consumed, consumed+int64(advance)
		return advance, line, err
	})
	for scanner.Scan() {
		if err := ctx.Err(); err != nil {
			return err
		}
		if err := visit(scanner.Bytes(), at); err != nil {
			return err
		}
	}
	if err := scanner.Err(); err != nil {
		return err
	}
	return ctx.Err()
}
