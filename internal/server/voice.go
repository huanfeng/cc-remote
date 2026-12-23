package server

// Voice input: the page records, the host recognizes speech with a local model
// (internal/asr) run in a companion process, and the text goes back into the
// message box. Nothing is sent: the person reviews and sends it.

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log"
	"net/http"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"cc-remote/internal/asr"
	"cc-remote/internal/netproxy"
)

const (
	// maxVoiceUpload holds a little over two minutes of 16 kHz mono 16-bit
	// WAV, with room for a file the browser decoded at a higher rate.
	maxVoiceUpload   = 32 << 20
	maxVoiceSeconds  = 130 // the page stops at 120
	maxHotwordsChars = 2000
	maxPolishChars   = 8000
)

type voiceSettings struct {
	Tier        asr.Tier `json:"tier"`
	Hotwords    string   `json:"hotwords"` // the person's, added to asr.BuiltinHotwords
	IdleMinutes int      `json:"idleMinutes"`
	Clean       bool     `json:"clean"`
	// Live shows a preview from the light model while the person speaks and
	// recognizes each utterance at its pause (voice_stream.go).
	Live   bool             `json:"live"`
	Polish asr.PolishConfig `json:"polish"`
}

func defaultVoiceSettings() voiceSettings {
	return voiceSettings{Tier: asr.Accurate, IdleMinutes: 10, Clean: true, Live: true}
}

type voiceJob struct {
	Tier      asr.Tier `json:"tier"`
	Active    bool     `json:"active"`
	Done      int64    `json:"done"`
	Total     int64    `json:"total"`
	Error     string   `json:"error,omitempty"`
	Cancelled bool     `json:"cancelled,omitempty"`
	progress  *asr.Progress
	cancel    context.CancelFunc
}

type voiceService struct {
	layout    asr.Layout
	installer *asr.Installer
	manager   *asr.Manager
	client    *http.Client // the AI rewrite

	tickets downloadTickets // live streams, once each

	mu       sync.Mutex
	job      *voiceJob
	settings voiceSettings
}

func newVoiceService(dataDir string, command asr.Command, saved string) *voiceService {
	v := &voiceService{layout: asr.Layout{Root: filepath.Join(dataDir, "asr")}, settings: defaultVoiceSettings()}
	if saved != "" {
		if err := json.Unmarshal([]byte(saved), &v.settings); err != nil {
			log.Printf("voice input settings: %v", err)
		}
		v.settings = v.settings.normalized()
	}
	transport := netproxy.Transport()
	transport.ResponseHeaderTimeout = 30 * time.Second
	v.installer = &asr.Installer{Layout: v.layout, Client: &http.Client{Transport: transport}}
	v.client = &http.Client{Transport: netproxy.Transport(), Timeout: 60 * time.Second}
	v.manager = asr.NewManager(asr.Options{Layout: v.layout, Command: command, Idle: time.Duration(v.settings.IdleMinutes) * time.Minute, Hotwords: v.hotwords})
	return v
}

func (v voiceSettings) normalized() voiceSettings {
	if _, ok := asr.ParseTier(string(v.Tier)); !ok {
		v.Tier = asr.Accurate
	}
	if v.IdleMinutes < 1 || v.IdleMinutes > 240 {
		v.IdleMinutes = 10
	}
	return v
}

func (v *voiceService) current() voiceSettings {
	v.mu.Lock()
	defer v.mu.Unlock()
	return v.settings
}

// hotwords is the built-in list plus the person's words.
func (v *voiceService) hotwords() string {
	words := asr.BuiltinHotwords
	for _, w := range strings.FieldsFunc(v.current().Hotwords, func(r rune) bool { return r == ',' || r == '\n' || r == '，' || r == '、' }) {
		if w = strings.TrimSpace(w); w != "" && !strings.Contains(","+words+",", ","+w+",") {
			words += "," + w
		}
	}
	return words
}

func (v *voiceService) close() {
	v.mu.Lock()
	if v.job != nil && v.job.Active {
		v.job.cancel()
	}
	v.mu.Unlock()
	v.manager.Close()
}

// voiceReady answers for the handlers when this host cannot recognize speech.
func (s *Server) voiceReady(w http.ResponseWriter, r *http.Request) bool {
	if s.voice == nil || !asr.Supported() {
		fail(w, http.StatusNotImplemented, s.lang(r).T("Voice input is not available on this host's system", "此主机的系统不支持语音输入"))
		return false
	}
	return true
}

type voiceTierStatus struct {
	Tier      asr.Tier        `json:"tier"`
	Installed bool            `json:"installed"`
	Size      int64           `json:"size"`
	Need      int64           `json:"need"`
	RAMMiB    int             `json:"ramMiB"`
	Worker    asr.WorkerState `json:"worker"`
}

type voicePolishStatus struct {
	BaseURL string `json:"baseUrl"`
	Model   string `json:"model"`
	HasKey  bool   `json:"hasKey"`
}

type voiceStatus struct {
	Supported       bool              `json:"supported"`
	Tiers           []voiceTierStatus `json:"tiers"`
	Install         *voiceJob         `json:"install"`
	Tier            asr.Tier          `json:"tier"`
	Hotwords        string            `json:"hotwords"`
	BuiltinHotwords string            `json:"builtinHotwords"`
	IdleMinutes     int               `json:"idleMinutes"`
	Clean           bool              `json:"clean"`
	Live            bool              `json:"live"`
	Polish          voicePolishStatus `json:"polish"`
}

func (s *Server) voiceStatus(w http.ResponseWriter, r *http.Request) {
	v := s.voice
	if v == nil {
		respond(w, http.StatusOK, voiceStatus{Tiers: []voiceTierStatus{}})
		return
	}
	respond(w, http.StatusOK, v.status())
}

func (v *voiceService) status() voiceStatus {
	st := voiceStatus{Supported: asr.Supported(), Tiers: []voiceTierStatus{}, BuiltinHotwords: asr.BuiltinHotwords}
	for _, t := range asr.Tiers {
		m := asr.ModelOf(t)
		st.Tiers = append(st.Tiers, voiceTierStatus{t, asr.Installed(v.layout, t), m.Size(), v.installer.Need(t), m.RAMMiB, v.manager.State(t)})
	}
	v.mu.Lock()
	defer v.mu.Unlock()
	if v.job != nil {
		j := *v.job
		j.Done, j.Total = j.progress.Done.Load(), j.progress.Total.Load()
		st.Install = &j
	}
	set := v.settings
	st.Tier, st.Hotwords, st.IdleMinutes, st.Clean, st.Live = set.Tier, set.Hotwords, set.IdleMinutes, set.Clean, set.Live
	st.Polish = voicePolishStatus{set.Polish.BaseURL, set.Polish.Model, set.Polish.APIKey != ""}
	return st
}

type voiceSettingsRequest struct {
	Tier        asr.Tier `json:"tier"`
	Hotwords    string   `json:"hotwords"`
	IdleMinutes int      `json:"idleMinutes"`
	Clean       bool     `json:"clean"`
	Live        *bool    `json:"live"` // absent (an older page): keep it
	Polish      struct {
		BaseURL string  `json:"baseUrl"`
		Model   string  `json:"model"`
		APIKey  *string `json:"apiKey"` // absent: keep the saved key; "": remove it
	} `json:"polish"`
}

func (s *Server) saveVoiceSettings(w http.ResponseWriter, r *http.Request) {
	if !s.voiceReady(w, r) {
		return
	}
	l := s.lang(r)
	var req voiceSettingsRequest
	if !decode(w, r, &req) {
		return
	}
	if _, ok := asr.ParseTier(string(req.Tier)); !ok {
		fail(w, http.StatusBadRequest, l.T("Unknown recognition model", "未知的识别模型"))
		return
	}
	if len([]rune(req.Hotwords)) > maxHotwordsChars {
		fail(w, http.StatusBadRequest, l.F("Hotwords are limited to %d characters", "热词最多 %d 个字符", maxHotwordsChars))
		return
	}
	if req.IdleMinutes < 1 || req.IdleMinutes > 240 {
		fail(w, http.StatusBadRequest, l.T("Enter a whole number of minutes between 1 and 240", "请输入 1 到 240 之间的分钟数"))
		return
	}
	base := strings.TrimSpace(req.Polish.BaseURL)
	if base != "" && !strings.HasPrefix(base, "https://") && !strings.HasPrefix(base, "http://") {
		fail(w, http.StatusBadRequest, l.T("The AI address must start with https:// or http://", "AI 接口地址必须以 https:// 或 http:// 开头"))
		return
	}
	v := s.voice
	v.mu.Lock()
	old := v.settings
	next := voiceSettings{Tier: req.Tier, Hotwords: strings.TrimSpace(req.Hotwords), IdleMinutes: req.IdleMinutes, Clean: req.Clean, Live: old.Live,
		Polish: asr.PolishConfig{BaseURL: base, Model: strings.TrimSpace(req.Polish.Model), APIKey: old.Polish.APIKey}}
	if req.Live != nil {
		next.Live = *req.Live
	}
	if req.Polish.APIKey != nil {
		next.Polish.APIKey = strings.TrimSpace(*req.Polish.APIKey)
	}
	b, _ := json.Marshal(next)
	if err := s.store.SetVoiceInput(string(b)); err != nil {
		v.mu.Unlock()
		fail(w, http.StatusInternalServerError, l.T("Could not save the voice input settings", "无法保存语音输入设置"))
		return
	}
	v.settings = next
	v.mu.Unlock()
	v.manager.SetIdle(time.Duration(next.IdleMinutes) * time.Minute)
	if old.Hotwords != next.Hotwords {
		v.manager.Stop(asr.Accurate) // hotwords are read when the model loads
	}
	preview, live := v.previewTier(next)
	for _, t := range asr.Tiers {
		if t != next.Tier && (!live || t != preview) {
			v.manager.Stop(t) // free the model no longer used
		}
	}
	respond(w, http.StatusOK, v.status())
}

func (s *Server) voiceTier(w http.ResponseWriter, r *http.Request) (asr.Tier, bool) {
	t, ok := asr.ParseTier(r.PathValue("tier"))
	if !ok {
		fail(w, http.StatusBadRequest, s.lang(r).T("Unknown recognition model", "未知的识别模型"))
	}
	return t, ok
}

func (s *Server) installVoice(w http.ResponseWriter, r *http.Request) {
	if !s.voiceReady(w, r) {
		return
	}
	t, ok := s.voiceTier(w, r)
	if !ok {
		return
	}
	v := s.voice
	v.mu.Lock()
	defer v.mu.Unlock()
	if v.job != nil && v.job.Active {
		fail(w, http.StatusConflict, s.lang(r).T("A download is already running", "已有下载正在进行"))
		return
	}
	ctx, cancel := context.WithCancel(context.Background())
	job := &voiceJob{Tier: t, Active: true, progress: &asr.Progress{}, cancel: cancel}
	v.job = job
	go func() {
		defer cancel()
		start := time.Now()
		err := v.installer.Install(ctx, t, job.progress)
		v.mu.Lock()
		job.Active = false
		switch {
		case errors.Is(err, context.Canceled):
			job.Cancelled = true
		case err != nil:
			job.Error = err.Error()
		}
		v.mu.Unlock()
		if err != nil && !errors.Is(err, context.Canceled) {
			log.Printf("voice input: downloading the %s model failed after %s: %v", t, time.Since(start).Round(time.Second), err)
		} else if err == nil {
			log.Printf("voice input: the %s model is installed (%s)", t, time.Since(start).Round(time.Second))
		}
	}()
	respond(w, http.StatusAccepted, map[string]any{"tier": t})
}

func (s *Server) cancelVoiceInstall(w http.ResponseWriter, r *http.Request) {
	if v := s.voice; v != nil {
		v.mu.Lock()
		if v.job != nil && v.job.Active {
			v.job.cancel()
		}
		v.mu.Unlock()
	}
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) removeVoiceModel(w http.ResponseWriter, r *http.Request) {
	if !s.voiceReady(w, r) {
		return
	}
	t, ok := s.voiceTier(w, r)
	if !ok {
		return
	}
	v := s.voice
	v.mu.Lock()
	busy := v.job != nil && v.job.Active && v.job.Tier == t
	v.mu.Unlock()
	if busy {
		fail(w, http.StatusConflict, s.lang(r).T("This model is downloading; cancel the download first", "这个模型正在下载，请先取消下载"))
		return
	}
	v.manager.Stop(t)
	if err := asr.Remove(v.layout, t); err != nil {
		fail(w, http.StatusInternalServerError, s.lang(r).T("Could not delete the model", "无法删除模型"))
		return
	}
	respond(w, http.StatusOK, v.status())
}

// warmVoice loads the model while the person is still speaking.
func (s *Server) warmVoice(w http.ResponseWriter, r *http.Request) {
	if v := s.voice; v != nil && asr.Supported() {
		_ = v.manager.Warm(v.current().Tier) // not installed: transcribe says so
	}
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) releaseVoice(w http.ResponseWriter, r *http.Request) {
	if v := s.voice; v != nil {
		for _, t := range asr.Tiers {
			v.manager.Stop(t)
		}
	}
	w.WriteHeader(http.StatusNoContent)
}

type voiceTranscript struct {
	Text      string   `json:"text"`
	Raw       string   `json:"raw"`
	Tier      asr.Tier `json:"tier"`
	MS        int64    `json:"ms"`
	AudioMS   int      `json:"audioMs"`
	ColdStart bool     `json:"coldStart"`
}

func (s *Server) transcribeVoice(w http.ResponseWriter, r *http.Request) {
	if !s.voiceReady(w, r) {
		return
	}
	l := s.lang(r)
	v := s.voice
	set := v.current()
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, maxVoiceUpload))
	if err != nil {
		fail(w, http.StatusRequestEntityTooLarge, l.T("The recording is too long", "录音太长"))
		return
	}
	pcm, err := asr.DecodeWAV(body)
	if err != nil {
		fail(w, http.StatusBadRequest, l.T("The recording could not be read: send 16-bit PCM WAV", "无法读取录音，请使用 16 位 PCM WAV"))
		return
	}
	if len(pcm) > maxVoiceSeconds*asr.SampleRate {
		fail(w, http.StatusRequestEntityTooLarge, l.T("The recording is too long", "录音太长"))
		return
	}
	cold := v.manager.State(set.Tier) != asr.WorkerReady
	start := time.Now()
	raw, err := v.manager.Transcribe(r.Context(), set.Tier, pcm)
	ms := time.Since(start).Milliseconds()
	switch {
	case errors.Is(err, asr.ErrNotInstalled):
		respond(w, http.StatusConflict, map[string]string{"error": l.T("The speech model is not downloaded yet", "语音模型还没有下载"), "code": "not-installed"})
		return
	case r.Context().Err() != nil:
		return // the page gave up
	case err != nil:
		log.Printf("voice input: %v", err)
		fail(w, http.StatusInternalServerError, l.F("Speech recognition failed: %v", "语音识别失败：%v", err))
		return
	}
	text := raw
	if set.Clean {
		text = asr.Clean(raw, v.hotwords())
	}
	log.Printf("voice input: %.1fs of audio recognized in %dms (%s, cold=%v)", float64(len(pcm))/asr.SampleRate, ms, set.Tier, cold)
	respond(w, http.StatusOK, voiceTranscript{text, raw, set.Tier, ms, len(pcm) * 1000 / asr.SampleRate, cold})
}

func (s *Server) polishVoice(w http.ResponseWriter, r *http.Request) {
	if !s.voiceReady(w, r) {
		return
	}
	l := s.lang(r)
	var req struct {
		Text string `json:"text"`
	}
	if !decode(w, r, &req) {
		return
	}
	text := strings.TrimSpace(req.Text)
	if text == "" || len([]rune(text)) > maxPolishChars {
		fail(w, http.StatusBadRequest, l.F("Send between 1 and %d characters", "文字长度应在 1 到 %d 个字符之间", maxPolishChars))
		return
	}
	v := s.voice
	cfg := v.current().Polish
	if !cfg.Ready() {
		respond(w, http.StatusConflict, map[string]string{"error": l.T("Set up the AI rewrite in Settings first", "请先在设置里配置 AI 润色"), "code": "not-configured"})
		return
	}
	start := time.Now()
	out, err := asr.Polish(r.Context(), v.client, cfg, text, v.hotwords())
	if err != nil {
		if r.Context().Err() == nil {
			log.Printf("voice input: AI rewrite: %v", err)
		}
		fail(w, http.StatusBadGateway, l.F("The AI rewrite failed: %v", "AI 润色失败：%v", err))
		return
	}
	if out == "" {
		out = text
	}
	respond(w, http.StatusOK, map[string]any{"text": out, "ms": time.Since(start).Milliseconds()})
}
