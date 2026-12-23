package asr

import (
	"math"
	"testing"
)

// tone is ms of a 220 Hz tone at amplitude amp (0 is silence with faint noise).
func tone(ms int, amp float64) []int16 {
	n := ms * SampleRate / 1000
	out := make([]int16, n)
	for i := range out {
		v := amp * math.Sin(2*math.Pi*220*float64(i)/SampleRate)
		v += float64((i*7919)%21 - 10) // faint noise, so the floor is not zero
		out[i] = int16(v)
	}
	return out
}

func feed(s *Segmenter, pcm []int16, chunk int) (segs [][]int16) {
	for len(pcm) > 0 {
		n := min(chunk, len(pcm))
		segs = append(segs, s.Write(pcm[:n])...)
		pcm = pcm[n:]
	}
	return segs
}

func concat(parts ...[]int16) (out []int16) {
	for _, p := range parts {
		out = append(out, p...)
	}
	return out
}

func TestSegmenterCutsAtPauses(t *testing.T) {
	var s Segmenter
	audio := concat(tone(500, 0), tone(1500, 6000), tone(900, 0), tone(2000, 6000), tone(300, 0))
	segs := feed(&s, audio, 1600) // 100 ms chunks, as the page sends them
	if len(segs) != 1 {
		t.Fatalf("got %d utterances before the end, want 1", len(segs))
	}
	first := len(segs[0]) * 1000 / SampleRate
	if first < 1700 || first > 2400 {
		t.Fatalf("first utterance is %d ms, want the 1.5 s of speech with a little quiet around it", first)
	}
	if p := s.Pending(); len(p) < 2*SampleRate {
		t.Fatalf("pending utterance is %d samples, want the 2 s still being spoken", len(p))
	}
	last := s.Flush()
	if ms := len(last) * 1000 / SampleRate; ms < 2000 || ms > 2900 {
		t.Fatalf("last utterance is %d ms", ms)
	}
	if s.Flush() != nil || s.Pending() != nil {
		t.Fatal("a flushed segmenter should be empty")
	}
}

func TestSegmenterIgnoresSilenceAndClicks(t *testing.T) {
	var s Segmenter
	if segs := feed(&s, concat(tone(3000, 0), tone(100, 6000), tone(2000, 0)), 1000); len(segs) != 0 {
		t.Fatalf("got %d utterances from silence and a click", len(segs))
	}
	if s.Flush() != nil {
		t.Fatal("a click alone is not worth recognizing")
	}
	if len(s.buf) != 0 {
		t.Fatal("flush should empty the buffer")
	}
}

func TestSegmenterCutsLongSpeechWithoutPauses(t *testing.T) {
	var s Segmenter
	audio := concat(tone(10000, 6000), tone(200, 0), tone(15000, 6000))
	segs := feed(&s, audio, 4000)
	if len(segs) != 1 {
		t.Fatalf("got %d utterances, want 1 cut in the long stretch", len(segs))
	}
	if n := len(segs[0]); n > liveMaxSegment || n < liveMinSegment {
		t.Fatalf("cut at %d samples, want between %d and %d", n, liveMinSegment, liveMaxSegment)
	}
	// The short dip at 10 s is the quietest point.
	if ms := len(segs[0]) * 1000 / SampleRate; ms < 10000 || ms > 10200 {
		t.Fatalf("cut at %d ms, want in the dip at 10 s", ms)
	}
}
