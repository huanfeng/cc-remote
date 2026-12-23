package asr

import "math"

// Live recognition: the page streams audio while the person speaks. A fast
// model re-reads the utterance in progress for a preview, and each utterance
// is handed to the chosen model as soon as a pause ends it, so a long
// dictation is mostly recognized by the time the key is released.

const (
	frameSamples = SampleRate / 50 // 20 ms
	// pauseFrames of quiet after speech end an utterance (600 ms).
	pauseFrames = 30
	// minVoicedFrames of speech make an utterance worth recognizing (300 ms).
	minVoicedFrames = 15
	// liveMaxSegment is where an utterance without a pause is cut anyway, at
	// its quietest moment after liveMinSegment.
	liveMaxSegment = 20 * SampleRate
	liveMinSegment = 8 * SampleRate
	// keepLead is the quiet kept before speech starts (300 ms).
	keepLead = SampleRate * 3 / 10
)

// Segmenter cuts a live stream into utterances at pauses. Not safe for
// concurrent use.
type Segmenter struct {
	buf     []int16
	partial []int16 // samples short of a whole frame
	voiced  int     // speech frames in buf
	quiet   int     // quiet frames at the end of buf
	noise   float64 // tracked background level (RMS)
}

// Write adds samples and returns the utterances they completed.
func (s *Segmenter) Write(pcm []int16) [][]int16 {
	var out [][]int16
	s.partial = append(s.partial, pcm...)
	for len(s.partial) >= frameSamples {
		frame := s.partial[:frameSamples]
		s.buf = append(s.buf, frame...)
		s.partial = s.partial[frameSamples:]
		if s.speech(frame) {
			s.voiced++
			s.quiet = 0
		} else {
			s.quiet++
		}
		switch {
		case s.voiced == 0 && len(s.buf) > keepLead:
			// Nothing said yet: keep only a little of the quiet before it.
			s.buf = append(s.buf[:0], s.buf[len(s.buf)-keepLead:]...)
		case s.voiced >= minVoicedFrames && s.quiet >= pauseFrames:
			cut := len(s.buf) - s.quiet*frameSamples/2 // keep half the pause on each side
			out = append(out, s.take(cut))
		case len(s.buf) >= liveMaxSegment:
			out = append(out, s.take(quietest(s.buf, liveMinSegment, len(s.buf))))
		}
	}
	s.partial = append([]int16(nil), s.partial...)
	return out
}

// take ends the utterance at cut; the rest starts the next one.
func (s *Segmenter) take(cut int) []int16 {
	seg := append([]int16(nil), s.buf[:cut]...)
	s.buf = append([]int16(nil), s.buf[cut:]...)
	s.voiced, s.quiet = 0, 0
	for i := 0; i+frameSamples <= len(s.buf); i += frameSamples {
		if s.speech(s.buf[i : i+frameSamples]) {
			s.voiced++
		}
	}
	return seg
}

// Pending is the utterance in progress, when it has speech in it.
func (s *Segmenter) Pending() []int16 {
	if s.voiced < minVoicedFrames {
		return nil
	}
	return s.buf
}

// Flush ends the stream, returning the last utterance if anything was said.
func (s *Segmenter) Flush() []int16 {
	s.buf = append(s.buf, s.partial...)
	s.partial = nil
	defer func() { s.buf, s.voiced, s.quiet = nil, 0, 0 }()
	if s.voiced < minVoicedFrames {
		return nil
	}
	return s.buf
}

// speech tells a speech frame from background noise by its level against
// the tracked noise floor, which falls at once and rises slowly.
func (s *Segmenter) speech(frame []int16) bool {
	var e float64
	for _, v := range frame {
		f := float64(v)
		e += f * f
	}
	rms := math.Sqrt(e / float64(len(frame)))
	switch {
	case s.noise == 0:
		s.noise = math.Max(math.Min(rms, 150), 1) // speech may start at once
	case rms < s.noise:
		s.noise = math.Max(rms, 1)
	}
	speech := rms > 300 && rms > s.noise*3
	// Rising faster through quiet lets a louder room catch up, while long
	// unbroken speech is not mistaken for background.
	rate := 0.002
	if speech {
		rate = 0.0002
	}
	s.noise += (rms - s.noise) * rate
	return speech
}

// Join concatenates utterance transcripts the way one long recording's are.
func Join(parts []string) string { return join(parts) }
