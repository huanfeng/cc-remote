package asr

import (
	"bufio"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"os"
	"time"
)

// Protocol between the host and its worker, over the worker's stdin/stdout:
//
//	host → worker: frame(config JSON), then frame(request)...
//	worker → host: one JSON line per frame ({"ready":true} for the config)
//
// A frame is a 4-byte little-endian length followed by that many bytes. A
// request is a 4-byte little-endian sample rate followed by 16-bit
// little-endian mono samples. The worker exits when stdin closes, so it never
// outlives the host.

// maxFrame bounds one request: ten minutes of 16 kHz audio.
const maxFrame = 4 + 16000*2*600

// WorkerConfig tells a worker what to load.
type WorkerConfig struct {
	LibDir   string `json:"libDir"`
	Library  string `json:"library"`
	Tier     Tier   `json:"tier"`
	ModelDir string `json:"modelDir"`
	Threads  int    `json:"threads"`
	Hotwords string `json:"hotwords,omitempty"`
}

type workerReply struct {
	Ready  bool   `json:"ready,omitempty"`
	Text   string `json:"text"`
	Error  string `json:"error,omitempty"`
	LoadMs int64  `json:"loadMs,omitempty"`
}

func writeFrame(w io.Writer, b []byte) error {
	var n [4]byte
	binary.LittleEndian.PutUint32(n[:], uint32(len(b)))
	if _, err := w.Write(n[:]); err != nil {
		return err
	}
	_, err := w.Write(b)
	return err
}

func readFrame(r io.Reader) ([]byte, error) {
	var n [4]byte
	if _, err := io.ReadFull(r, n[:]); err != nil {
		return nil, err
	}
	size := binary.LittleEndian.Uint32(n[:])
	if size > maxFrame {
		return nil, fmt.Errorf("frame of %d bytes is too large", size)
	}
	b := make([]byte, size)
	_, err := io.ReadFull(r, b)
	return b, err
}

func encodeRequest(sampleRate int, pcm []int16) []byte {
	b := make([]byte, 4+2*len(pcm))
	binary.LittleEndian.PutUint32(b, uint32(sampleRate))
	for i, v := range pcm {
		binary.LittleEndian.PutUint16(b[4+2*i:], uint16(v))
	}
	return b
}

func decodeRequest(b []byte) (int, []float32, error) {
	if len(b) < 4 || (len(b)-4)%2 != 0 {
		return 0, nil, errors.New("malformed request")
	}
	rate := int(binary.LittleEndian.Uint32(b))
	samples := make([]float32, (len(b)-4)/2)
	for i := range samples {
		samples[i] = float32(int16(binary.LittleEndian.Uint16(b[4+2*i:]))) / math.MaxInt16
	}
	return rate, samples, nil
}

// RunWorker is the asr-worker subcommand: load the model named by the first
// frame, then answer requests until stdin closes.
func RunWorker() error {
	return serveWorker(os.Stdin, os.Stdout, func(cfg WorkerConfig) (transcriber, error) {
		lib, err := loadSherpa(cfg.LibDir, cfg.Library)
		if err != nil {
			return nil, err
		}
		return newRecognizer(lib, cfg)
	})
}

type transcriber interface {
	transcribe(sampleRate int, samples []float32) (string, error)
	close()
}

func serveWorker(in io.Reader, out io.Writer, load func(WorkerConfig) (transcriber, error)) error {
	r := bufio.NewReader(in)
	w := bufio.NewWriter(out)
	reply := func(v workerReply) error {
		b, _ := json.Marshal(v)
		if _, err := w.Write(append(b, '\n')); err != nil {
			return err
		}
		return w.Flush()
	}
	b, err := readFrame(r)
	if err != nil {
		return err
	}
	var cfg WorkerConfig
	if err := json.Unmarshal(b, &cfg); err != nil {
		return reply(workerReply{Error: err.Error()})
	}
	start := time.Now()
	t, err := load(cfg)
	if err != nil {
		return reply(workerReply{Error: err.Error()})
	}
	defer t.close()
	if err := reply(workerReply{Ready: true, LoadMs: time.Since(start).Milliseconds()}); err != nil {
		return err
	}
	for {
		b, err := readFrame(r)
		if errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF) {
			return nil
		}
		if err != nil {
			return err
		}
		rate, samples, err := decodeRequest(b)
		if err != nil {
			if err := reply(workerReply{Error: err.Error()}); err != nil {
				return err
			}
			continue
		}
		text, err := t.transcribe(rate, samples)
		rep := workerReply{Text: text}
		if err != nil {
			rep.Error = err.Error()
		}
		if err := reply(rep); err != nil {
			return err
		}
	}
}
