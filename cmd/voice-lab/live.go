package main

import (
	"encoding/binary"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"cc-remote/internal/asr"

	"github.com/coder/websocket"
)

// Streaming-model experiment: with --online DIR (a directory holding
// chunk-<ms>-model/ folders of a sherpa-onnx streaming transducer such as
// X-ASR-zh-en), the page can stream the microphone to GET /api/live and see
// the text grow as it is spoken. After stopping, the accurate tier
// recognizes the same audio for comparison.

type liveModels struct {
	dir     string
	lab     *lab
	threads int

	mu     sync.Mutex
	loaded map[int]*asr.OnlineModel
}

// chunks lists the chunk sizes (ms) found in the directory.
func (lm *liveModels) chunks() []int {
	var out []int
	entries, _ := os.ReadDir(lm.dir)
	for _, e := range entries {
		name := e.Name()
		if ms, ok := strings.CutPrefix(name, "chunk-"); ok && e.IsDir() {
			if n, err := strconv.Atoi(strings.TrimSuffix(ms, "ms-model")); err == nil {
				out = append(out, n)
			}
		}
	}
	sort.Ints(out)
	return out
}

func (lm *liveModels) get(chunk int) (*asr.OnlineModel, time.Duration, error) {
	lm.mu.Lock()
	defer lm.mu.Unlock()
	if m := lm.loaded[chunk]; m != nil {
		return m, 0, nil
	}
	rt, ok := asr.RuntimeFor(runtime.GOOS, runtime.GOARCH)
	if !ok || !asr.RuntimeInstalled(lm.lab.layout) {
		return nil, 0, fmt.Errorf("download a model above first (that also downloads the sherpa-onnx library)")
	}
	d := filepath.Join(lm.dir, fmt.Sprintf("chunk-%dms-model", chunk))
	pick := func(prefix string) string {
		int8 := filepath.Join(d, fmt.Sprintf("%s-%dms.int8.onnx", prefix, chunk))
		if _, err := os.Stat(int8); err == nil {
			return int8
		}
		return filepath.Join(d, fmt.Sprintf("%s-%dms.onnx", prefix, chunk))
	}
	start := time.Now()
	m, err := asr.OpenOnline(lm.lab.layout.RuntimeDir(), rt.Library, asr.OnlineFiles{
		Encoder: pick("encoder"), Decoder: pick("decoder"), Joiner: pick("joiner"), Tokens: filepath.Join(d, "tokens.txt"),
	}, lm.threads)
	if err != nil {
		return nil, 0, err
	}
	if lm.loaded == nil {
		lm.loaded = map[int]*asr.OnlineModel{}
	}
	lm.loaded[chunk] = m
	return m, time.Since(start), nil
}

func (lm *liveModels) info(w http.ResponseWriter, r *http.Request) {
	respond(w, http.StatusOK, map[string]any{"chunks": lm.chunks()})
}

type liveMsg struct {
	Text    string `json:"text,omitempty"`
	AudioMS int    `json:"audioMs"`         // audio received when this text was produced
	MS      int64  `json:"ms"`              // decode time of this update
	Final   bool   `json:"final,omitempty"` // the streaming model's last word
	Qwen    string `json:"qwen,omitempty"`  // the accurate tier on the whole recording
	QwenMS  int64  `json:"qwenMs,omitempty"`
	LoadMS  int64  `json:"loadMs,omitempty"`
	Error   string `json:"error,omitempty"`
}

// live is GET /api/live?chunk=480: binary 16 kHz PCM in, {"text"} updates out;
// the text frame "stop" ends it with the final text, then the accurate tier's.
func (lm *liveModels) live(w http.ResponseWriter, r *http.Request) {
	chunk, _ := strconv.Atoi(r.URL.Query().Get("chunk"))
	ws, err := websocket.Accept(w, r, &websocket.AcceptOptions{InsecureSkipVerify: true}) // the token was checked
	if err != nil {
		return
	}
	defer ws.CloseNow()
	ws.SetReadLimit(1 << 20)
	ctx := r.Context()
	send := func(m liveMsg) { b, _ := json.Marshal(m); _ = ws.Write(ctx, websocket.MessageText, b) }
	m, load, err := lm.get(chunk)
	if err != nil {
		send(liveMsg{Error: err.Error()})
		return
	}
	if load > 0 {
		send(liveMsg{LoadMS: load.Milliseconds()})
	}
	s, err := m.NewStream()
	if err != nil {
		send(liveMsg{Error: err.Error()})
		return
	}
	defer s.Close()
	var all []int16
	last := ""
	for {
		kind, data, err := ws.Read(ctx)
		if err != nil {
			return
		}
		if kind == websocket.MessageText {
			break // stop
		}
		pcm := make([]int16, len(data)/2)
		for i := range pcm {
			pcm[i] = int16(binary.LittleEndian.Uint16(data[2*i:]))
		}
		all = append(all, pcm...)
		start := time.Now()
		text := s.Write(pcm)
		if text != last {
			last = text
			send(liveMsg{Text: text, AudioMS: len(all) * 1000 / asr.SampleRate, MS: time.Since(start).Milliseconds()})
		}
	}
	start := time.Now()
	send(liveMsg{Text: s.Finish(), Final: true, AudioMS: len(all) * 1000 / asr.SampleRate, MS: time.Since(start).Milliseconds()})
	if len(all) > asr.SampleRate/2 && asr.Installed(lm.lab.layout, asr.Accurate) {
		start = time.Now()
		text, err := lm.lab.manager.Transcribe(ctx, asr.Accurate, all)
		if err != nil {
			send(liveMsg{Error: "精准档：" + err.Error()})
		} else {
			send(liveMsg{Qwen: text, QwenMS: time.Since(start).Milliseconds()})
		}
	}
	ws.Close(websocket.StatusNormalClosure, "")
}
