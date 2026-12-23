package asr

import (
	"encoding/binary"
	"errors"

	"cc-remote/internal/i18n"
)

// ErrBadAudio reports an upload that is not 16-bit PCM WAV.
var ErrBadAudio = errors.New("bad audio")

// DecodeWAV reads 16-bit PCM WAV (any rate, mono or multi-channel) and
// returns mono samples at SampleRate.
func DecodeWAV(b []byte) ([]int16, error) {
	if len(b) < 12 || string(b[:4]) != "RIFF" || string(b[8:12]) != "WAVE" {
		return nil, i18n.Errorf("%w: not a WAV file", "%w：不是 WAV 文件", ErrBadAudio)
	}
	var rate, channels, bits int
	var data []byte
	for i := 12; i+8 <= len(b); {
		id := string(b[i : i+4])
		n := int(binary.LittleEndian.Uint32(b[i+4:]))
		body := b[i+8:]
		if n > len(body) {
			n = len(body) // a streamed WAV may leave the size unset
		}
		switch id {
		case "fmt ":
			if n < 16 {
				return nil, i18n.Errorf("%w: short format chunk", "%w：格式块不完整", ErrBadAudio)
			}
			format := binary.LittleEndian.Uint16(body)
			channels = int(binary.LittleEndian.Uint16(body[2:]))
			rate = int(binary.LittleEndian.Uint32(body[4:]))
			bits = int(binary.LittleEndian.Uint16(body[14:]))
			if format != 1 && format != 0xFFFE {
				return nil, i18n.Errorf("%w: only PCM is supported", "%w：只支持 PCM 编码", ErrBadAudio)
			}
		case "data":
			data = body[:n]
		}
		i += 8 + n + n%2
	}
	if bits != 16 || channels < 1 || rate < 8000 || rate > 192000 || data == nil {
		return nil, i18n.Errorf("%w: need 16-bit PCM", "%w：需要 16 位 PCM", ErrBadAudio)
	}
	frames := len(data) / (2 * channels)
	mono := make([]int16, frames)
	for f := range mono {
		var sum int
		for c := 0; c < channels; c++ {
			sum += int(int16(binary.LittleEndian.Uint16(data[2*(f*channels+c):])))
		}
		mono[f] = int16(sum / channels)
	}
	return resample(mono, rate, SampleRate), nil
}

// resample converts by linear interpolation; the web already sends 16 kHz,
// so this only runs for other uploads.
func resample(in []int16, from, to int) []int16 {
	if from == to || len(in) == 0 {
		return in
	}
	n := int(int64(len(in)) * int64(to) / int64(from))
	out := make([]int16, n)
	for i := range out {
		pos := float64(i) * float64(from) / float64(to)
		j := int(pos)
		if j+1 >= len(in) {
			out[i] = in[len(in)-1]
			continue
		}
		frac := pos - float64(j)
		out[i] = int16(float64(in[j])*(1-frac) + float64(in[j+1])*frac)
	}
	return out
}
