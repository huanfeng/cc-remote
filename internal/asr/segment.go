package asr

import (
	"strings"
	"unicode"
)

// SampleRate is the rate the web records and the models expect.
const SampleRate = 16000

const (
	// maxSegment keeps one decode short enough for Qwen3-ASR's output budget
	// (128 new tokens) and SenseVoice's 30 s window.
	maxSegment = 25 * SampleRate
	// minSegment is the earliest a long recording is cut.
	minSegment = 12 * SampleRate
	// splitWindow is the span whose energy decides where to cut (300 ms).
	splitWindow = SampleRate * 3 / 10
)

// split cuts a long recording at its quietest moments into segments of at
// most maxSegment samples, so no word straddles a cut where speech pauses.
func split(pcm []int16) [][]int16 {
	var out [][]int16
	for len(pcm) > maxSegment {
		cut := quietest(pcm, minSegment, maxSegment)
		out = append(out, pcm[:cut])
		pcm = pcm[cut:]
	}
	if len(pcm) > 0 {
		out = append(out, pcm)
	}
	return out
}

// quietest returns the centre of the lowest-energy window in pcm[from:to].
func quietest(pcm []int16, from, to int) int {
	step := splitWindow / 3
	best, bestAt := -1.0, to
	for start := from; start+splitWindow <= to; start += step {
		var e float64
		for _, v := range pcm[start : start+splitWindow] {
			f := float64(v)
			e += f * f
		}
		if best < 0 || e < best {
			best, bestAt = e, start+splitWindow/2
		}
	}
	return bestAt
}

// join concatenates segment transcripts, with a space only between two
// words of a space-separated script.
func join(parts []string) string {
	var b strings.Builder
	for _, p := range parts {
		p = strings.TrimSpace(p)
		if p == "" {
			continue
		}
		if b.Len() > 0 {
			last, _ := lastRune(b.String())
			first := []rune(p)[0]
			if isWordRune(last) && isWordRune(first) {
				b.WriteByte(' ')
			}
		}
		b.WriteString(p)
	}
	return b.String()
}

func lastRune(s string) (rune, bool) {
	r := []rune(s)
	if len(r) == 0 {
		return 0, false
	}
	return r[len(r)-1], true
}

func isWordRune(r rune) bool {
	return r < unicode.MaxASCII && (unicode.IsLetter(r) || unicode.IsDigit(r))
}

// fixCase rewrites SenseVoice's all-caps English: a word that is a hotword
// (case-insensitively) takes the hotword's spelling, others become lower case.
func fixCase(text, hotwords string) string {
	known := map[string]string{}
	for _, h := range strings.Split(hotwords, ",") {
		for _, w := range strings.Fields(h) {
			known[strings.ToLower(w)] = w
		}
	}
	var b strings.Builder
	word := []rune{}
	flush := func() {
		if len(word) == 0 {
			return
		}
		w := string(word)
		if k, ok := known[strings.ToLower(w)]; ok {
			b.WriteString(k)
		} else if strings.ToUpper(w) == w {
			b.WriteString(strings.ToLower(w))
		} else {
			b.WriteString(w)
		}
		word = word[:0]
	}
	for _, r := range text {
		if r < unicode.MaxASCII && unicode.IsLetter(r) {
			word = append(word, r)
			continue
		}
		flush()
		b.WriteRune(r)
	}
	flush()
	return b.String()
}
