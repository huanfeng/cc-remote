package server

import (
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"log"
	"net/http"
	"strings"
	"sync"
	"time"

	"cc-remote/internal/asr"

	"github.com/coder/websocket"
)

// Live voice input: POST /api/voice/stream/ticket, then a WebSocket to
// /api/voice/stream?ticket=… (a browser WebSocket cannot send the token).
//
// The page sends binary frames of 16 kHz mono 16-bit little-endian PCM while
// the person speaks, then the text frame {"type":"stop"}; closing instead
// cancels. The host answers with text frames:
//
//	{"type":"preview","seg":n,"text":…}  utterance n from the light model, until its final arrives
//	{"type":"final","seg":n,"text":…}    utterance n recognized by the chosen model
//	{"type":"done","text":…,"raw":…,"tier":…,"ms":…,"audioMs":…,"coldStart":…}
//	{"type":"error","error":…,"code":…}  then the host closes
const (
	voiceStreamPath     = "/api/voice/stream"
	maxLiveVoiceSeconds = 600 // the page stops at 10 minutes
	livePreviewEvery    = 250 * time.Millisecond
	livePreviewMax      = 15 * asr.SampleRate // re-read at most the last 15 s
	voiceStreamFrame    = 1 << 20
)

func voiceStreamTicket(r *http.Request) bool {
	return r.URL.Path == voiceStreamPath && r.Method == http.MethodGet && r.URL.Query().Get("ticket") != ""
}

func (s *Server) voiceStreamTicket(w http.ResponseWriter, r *http.Request) {
	if !s.voiceReady(w, r) {
		return
	}
	ticket := s.voice.tickets.add(downloadTicket{expires: time.Now().Add(streamTicketTTL)})
	respond(w, http.StatusOK, map[string]string{"ticket": ticket})
}

type liveFrame struct {
	Type      string   `json:"type"`
	Seg       int      `json:"seg"`
	Text      string   `json:"text,omitempty"`
	Raw       string   `json:"raw,omitempty"`
	Tier      asr.Tier `json:"tier,omitempty"`
	MS        int64    `json:"ms,omitempty"`
	AudioMS   int      `json:"audioMs,omitempty"`
	ColdStart bool     `json:"coldStart,omitempty"`
	Error     string   `json:"error,omitempty"`
	Code      string   `json:"code,omitempty"`
}

// previewTier is the model that shows text while the person speaks, if any.
func (v *voiceService) previewTier(set voiceSettings) (asr.Tier, bool) {
	if !set.Live || !asr.Installed(v.layout, asr.Light) {
		return "", false
	}
	return asr.Light, true
}

func (s *Server) voiceStream(w http.ResponseWriter, r *http.Request) {
	l := s.lang(r)
	if s.voice == nil || !asr.Supported() {
		fail(w, http.StatusNotImplemented, l.T("Voice input is not available on this host's system", "此主机的系统不支持语音输入"))
		return
	}
	if _, ok := s.voice.tickets.take(r.URL.Query().Get("ticket")); !ok {
		fail(w, http.StatusUnauthorized, l.T("The voice input link has expired; try again", "语音输入链接已过期，请重试"))
		return
	}
	v := s.voice
	set := v.current()
	ws, err := websocket.Accept(w, r, &websocket.AcceptOptions{InsecureSkipVerify: true}) // Bearer and Origin were checked before
	if err != nil {
		return
	}
	defer ws.CloseNow()
	ws.SetReadLimit(voiceStreamFrame)
	ctx, cancel := context.WithCancel(r.Context())
	defer cancel()

	var wmu sync.Mutex
	send := func(f liveFrame) {
		b, _ := json.Marshal(f)
		wmu.Lock()
		defer wmu.Unlock()
		_ = ws.Write(r.Context(), websocket.MessageText, b)
	}
	if !asr.Installed(v.layout, set.Tier) {
		send(liveFrame{Type: "error", Error: l.T("The speech model is not downloaded yet", "语音模型还没有下载"), Code: "not-installed"})
		ws.Close(websocket.StatusNormalClosure, "")
		return
	}
	preview, live := v.previewTier(set)
	cold := v.manager.State(set.Tier) != asr.WorkerReady
	go func() { _ = v.manager.Warm(set.Tier) }()
	if live && preview != set.Tier {
		go func() { _ = v.manager.Warm(preview) }()
	}

	// Utterances are recognized in order, one at a time, while audio keeps coming.
	type utterance struct {
		n   int
		pcm []int16
	}
	queue := make(chan utterance, 64)
	var (
		raws    []string
		failure error      // set by the recognizer goroutine, read after finals closes
		mu      sync.Mutex // guards seg, pending, dirty, busy below
		seg     int        // the utterance in progress
		pending []int16
		dirty   bool
		busy    bool
	)
	finals := make(chan struct{})
	go func() {
		defer close(finals)
		for u := range queue {
			if failure != nil {
				continue
			}
			raw, err := v.manager.Transcribe(ctx, set.Tier, u.pcm)
			if err != nil {
				failure = err
				if ctx.Err() == nil {
					// Say so now rather than after the person finishes talking.
					if errors.Is(err, asr.ErrNotInstalled) {
						send(liveFrame{Type: "error", Error: l.T("The speech model is not downloaded yet", "语音模型还没有下载"), Code: "not-installed"})
					} else {
						log.Printf("voice input: %v", err)
						send(liveFrame{Type: "error", Error: l.F("Speech recognition failed: %v", "语音识别失败：%v", err)})
					}
					ws.Close(websocket.StatusNormalClosure, "")
				}
				cancel()
				continue
			}
			raws = append(raws, raw)
			text := raw
			if set.Clean {
				text = asr.Clean(raw, v.hotwords())
			}
			send(liveFrame{Type: "final", Seg: u.n, Text: text})
		}
	}()

	// The preview re-reads the utterance in progress a few times a second.
	if live {
		ticker := time.NewTicker(livePreviewEvery)
		defer ticker.Stop()
		go func() {
			for {
				select {
				case <-ctx.Done():
					return
				case <-ticker.C:
				}
				mu.Lock()
				if !dirty || busy || len(pending) == 0 {
					mu.Unlock()
					continue
				}
				n, pcm := seg, append([]int16(nil), pending[max(0, len(pending)-livePreviewMax):]...)
				dirty, busy = false, true
				mu.Unlock()
				text, err := v.manager.Transcribe(ctx, preview, pcm)
				mu.Lock()
				busy = false
				current := n == seg
				mu.Unlock()
				if err == nil && current && strings.TrimSpace(text) != "" {
					send(liveFrame{Type: "preview", Seg: n, Text: text})
				}
			}
		}()
	}

	var segmenter asr.Segmenter
	total := 0
	stopped := false
	for !stopped {
		kind, data, err := ws.Read(ctx)
		if err != nil {
			close(queue)
			cancel() // the page cancelled or went away
			<-finals
			return
		}
		if kind == websocket.MessageText {
			var m struct{ Type string }
			stopped = json.Unmarshal(data, &m) == nil && m.Type == "stop"
			continue
		}
		pcm := make([]int16, len(data)/2)
		for i := range pcm {
			pcm[i] = int16(binary.LittleEndian.Uint16(data[2*i:]))
		}
		total += len(pcm)
		if total > maxLiveVoiceSeconds*asr.SampleRate {
			stopped = true // what came before is still recognized
			pcm = pcm[:max(0, len(pcm)-(total-maxLiveVoiceSeconds*asr.SampleRate))]
		}
		done := segmenter.Write(pcm)
		mu.Lock()
		for _, u := range done {
			if live {
				// The words just before the pause were never previewed: show
				// them now rather than when the accurate model gets there.
				go func(n int, pcm []int16) {
					if text, err := v.manager.Transcribe(ctx, preview, pcm); err == nil && strings.TrimSpace(text) != "" {
						send(liveFrame{Type: "preview", Seg: n, Text: text})
					}
				}(seg, u)
			}
			queue <- utterance{seg, u}
			seg++
		}
		pending = segmenter.Pending()
		pending = append([]int16(nil), pending...)
		dirty = true
		mu.Unlock()
	}
	start := time.Now()
	mu.Lock()
	if last := segmenter.Flush(); last != nil {
		queue <- utterance{seg, last}
	}
	seg++ // a late preview belongs to nothing now
	pending = nil
	mu.Unlock()
	close(queue)
	<-finals
	ms := time.Since(start).Milliseconds()
	if failure != nil {
		return // reported when it happened
	}
	raw := asr.Join(raws)
	text := raw
	if set.Clean {
		text = asr.Clean(raw, v.hotwords())
	}
	log.Printf("voice input: %.1fs of live audio in %d utterances, last done %dms after stop (%s, preview=%v, cold=%v)",
		float64(total)/asr.SampleRate, len(raws), ms, set.Tier, live, cold)
	send(liveFrame{Type: "done", Text: text, Raw: raw, Tier: set.Tier, MS: ms, AudioMS: total * 1000 / asr.SampleRate, ColdStart: cold})
	ws.Close(websocket.StatusNormalClosure, "")
}
