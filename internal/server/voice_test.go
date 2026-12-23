package server

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"cc-remote/internal/asr"
	"cc-remote/internal/store"

	"github.com/coder/websocket"
)

func setupVoice(t *testing.T) (*Server, *httptest.Server, *store.Store) {
	t.Helper()
	if !asr.Supported() {
		t.Skip("no speech runtime for this platform")
	}
	st, err := store.Open(filepath.Join(t.TempDir(), "test.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	s := New(st, Config{Token: testToken, Cwd: t.TempDir(), DataDir: t.TempDir()})
	ts := httptest.NewServer(s.Handler())
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		_ = s.Close(ctx)
		ts.Close()
		st.Close()
	})
	return s, ts, st
}

func voiceStatusOf(t *testing.T, ts *httptest.Server) voiceStatus {
	t.Helper()
	code, body := request(t, ts, http.MethodGet, "/api/voice", nil, testToken)
	var st voiceStatus
	if code != http.StatusOK || json.Unmarshal(body, &st) != nil {
		t.Fatalf("status: %d %s", code, body)
	}
	return st
}

func TestVoiceStatusAndSettings(t *testing.T) {
	s, ts, st := setupVoice(t)
	if code, _ := request(t, ts, http.MethodGet, "/api/voice", nil, ""); code != http.StatusUnauthorized {
		t.Fatalf("unauthenticated: %d", code)
	}
	got := voiceStatusOf(t, ts)
	if !got.Supported || got.Tier != asr.Accurate || !got.Clean || got.IdleMinutes != 10 || len(got.Tiers) != 2 || got.Tiers[0].Installed || got.Tiers[0].Need == 0 {
		t.Fatalf("defaults: %+v", got)
	}

	save := func(body string) (int, []byte) {
		var v any
		_ = json.Unmarshal([]byte(body), &v)
		return request(t, ts, http.MethodPut, "/api/voice/settings", v, testToken)
	}
	for _, bad := range []string{
		`{"tier":"huge","idleMinutes":10}`,
		`{"tier":"light","idleMinutes":0}`,
		`{"tier":"light","idleMinutes":10,"hotwords":"` + strings.Repeat("词", maxHotwordsChars+1) + `"}`,
		`{"tier":"light","idleMinutes":10,"polish":{"baseUrl":"ftp://x"}}`,
	} {
		if code, body := save(bad); code != http.StatusBadRequest {
			t.Fatalf("%s: %d %s", bad, code, body)
		}
	}
	if code, body := save(`{"tier":"light","idleMinutes":5,"clean":false,"hotwords":"Herdr, 本地模型","polish":{"baseUrl":"https://api.example.com/v1","model":"m","apiKey":"fixture-key-not-real"}}`); code != http.StatusOK {
		t.Fatalf("save: %d %s", code, body)
	} else if strings.Contains(string(body), "fixture-key-not-real") {
		t.Fatal("the API key was sent back")
	}
	got = voiceStatusOf(t, ts)
	if got.Tier != asr.Light || got.Clean || got.IdleMinutes != 5 || got.Hotwords != "Herdr, 本地模型" || got.Polish.Model != "m" || !got.Polish.HasKey {
		t.Fatalf("saved: %+v", got)
	}
	if h := s.voice.hotwords(); !strings.HasSuffix(h, ",Herdr,本地模型") || !strings.HasPrefix(h, asr.BuiltinHotwords) {
		t.Fatalf("hotwords %q", h)
	}

	// Saving without a key keeps it; an empty key removes it.
	if code, body := save(`{"tier":"light","idleMinutes":5,"polish":{"baseUrl":"https://api.example.com/v1","model":"m2"}}`); code != http.StatusOK {
		t.Fatalf("save: %d %s", code, body)
	}
	if s.voice.current().Polish.APIKey != "fixture-key-not-real" {
		t.Fatal("key lost")
	}
	saved, _ := st.VoiceInput()
	if !strings.Contains(saved, `"model":"m2"`) {
		t.Fatalf("stored %s", saved)
	}
	// A restarted host reads the saved settings.
	if again := newVoiceService(t.TempDir(), nil, saved); again.current().Tier != asr.Light || again.current().Polish.APIKey != "fixture-key-not-real" {
		t.Fatalf("reloaded %+v", again.current())
	}
	if code, _ := save(`{"tier":"light","idleMinutes":5,"polish":{"apiKey":""}}`); code != http.StatusOK || voiceStatusOf(t, ts).Polish.HasKey {
		t.Fatal("key not removed")
	}
}

func wavOf(samples []int16) []byte {
	var b bytes.Buffer
	b.WriteString("RIFF")
	_ = binary.Write(&b, binary.LittleEndian, uint32(36+len(samples)*2))
	b.WriteString("WAVEfmt ")
	for _, v := range []any{uint32(16), uint16(1), uint16(1), uint32(asr.SampleRate), uint32(asr.SampleRate * 2), uint16(2), uint16(16)} {
		_ = binary.Write(&b, binary.LittleEndian, v)
	}
	b.WriteString("data")
	_ = binary.Write(&b, binary.LittleEndian, uint32(len(samples)*2))
	for _, s := range samples {
		_ = binary.Write(&b, binary.LittleEndian, s)
	}
	return b.Bytes()
}

func postRaw(t *testing.T, ts *httptest.Server, path string, body []byte) (int, []byte) {
	t.Helper()
	req, _ := http.NewRequest(http.MethodPost, ts.URL+path, bytes.NewReader(body))
	req.Header.Set("Authorization", "Bearer "+testToken)
	resp, err := ts.Client().Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	var out bytes.Buffer
	_, _ = out.ReadFrom(resp.Body)
	return resp.StatusCode, out.Bytes()
}

func TestVoiceTranscribeChecksAudioAndModel(t *testing.T) {
	_, ts, _ := setupVoice(t)
	if code, body := postRaw(t, ts, "/api/voice/transcribe", []byte("not audio")); code != http.StatusBadRequest {
		t.Fatalf("bad audio: %d %s", code, body)
	}
	long := make([]int16, (maxVoiceSeconds+1)*asr.SampleRate)
	if code, _ := postRaw(t, ts, "/api/voice/transcribe", wavOf(long)); code != http.StatusRequestEntityTooLarge {
		t.Fatalf("long audio: %d", code)
	}
	code, body := postRaw(t, ts, "/api/voice/transcribe", wavOf(make([]int16, asr.SampleRate)))
	if code != http.StatusConflict || !strings.Contains(string(body), `"not-installed"`) {
		t.Fatalf("not installed: %d %s", code, body)
	}
	if code, _ := postRaw(t, ts, "/api/voice/warm", nil); code != http.StatusNoContent {
		t.Fatalf("warm: %d", code)
	}
	if code, _ := request(t, ts, http.MethodDelete, "/api/voice/models/huge", nil, testToken); code != http.StatusBadRequest {
		t.Fatalf("unknown tier: %d", code)
	}
	if code, _ := request(t, ts, http.MethodDelete, "/api/voice/models/light", nil, testToken); code != http.StatusOK {
		t.Fatalf("remove missing model: %d", code)
	}
}

func TestVoicePolish(t *testing.T) {
	_, ts, _ := setupVoice(t)
	if code, body := request(t, ts, http.MethodPost, "/api/voice/polish", map[string]string{"text": "x"}, testToken); code != http.StatusConflict || !strings.Contains(string(body), "not-configured") {
		t.Fatalf("unconfigured: %d %s", code, body)
	}
	llm := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(`{"choices":[{"message":{"content":"打开 Claude Code。"}}]}`))
	}))
	defer llm.Close()
	if code, body := request(t, ts, http.MethodPut, "/api/voice/settings", map[string]any{"tier": "accurate", "idleMinutes": 10, "clean": true,
		"polish": map[string]string{"baseUrl": llm.URL, "model": "m", "apiKey": "fixture-key-not-real"}}, testToken); code != http.StatusOK {
		t.Fatalf("save: %d %s", code, body)
	}
	if code, _ := request(t, ts, http.MethodPost, "/api/voice/polish", map[string]string{"text": " "}, testToken); code != http.StatusBadRequest {
		t.Fatalf("empty: %d", code)
	}
	code, body := request(t, ts, http.MethodPost, "/api/voice/polish", map[string]string{"text": "打开cloud code"}, testToken)
	var out struct{ Text string }
	if code != http.StatusOK || json.Unmarshal(body, &out) != nil || out.Text != "打开 Claude Code。" {
		t.Fatalf("polish: %d %s", code, body)
	}
}

func TestVoiceFeatureNeedsADataDirectory(t *testing.T) {
	_, plain, _ := setup(t, nil)
	if _, body := request(t, plain, http.MethodGet, "/api/info", nil, testToken); strings.Contains(string(body), "voice-input") {
		t.Fatal("voice input offered without a data directory")
	}
	if code, _ := request(t, plain, http.MethodPost, "/api/voice/transcribe", nil, testToken); code != http.StatusNotImplemented {
		t.Fatalf("transcribe without voice: %d", code)
	}
	_, ts, _ := setupVoice(t)
	if _, body := request(t, ts, http.MethodGet, "/api/info", nil, testToken); !strings.Contains(string(body), "voice-input") {
		t.Fatal("voice input not offered")
	}
}

func TestVoiceStreamNeedsATicketAndAModel(t *testing.T) {
	_, ts, _ := setupVoice(t)
	if st := voiceStatusOf(t, ts); !st.Live {
		t.Fatal("live preview should be on by default")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	url := "ws" + strings.TrimPrefix(ts.URL, "http") + voiceStreamPath
	if _, resp, err := websocket.Dial(ctx, url+"?ticket=made-up", nil); err == nil || resp == nil || resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("a made-up ticket should be refused: %v", err)
	}
	if code, _ := request(t, ts, http.MethodPost, voiceStreamPath+"/ticket", nil, ""); code != http.StatusUnauthorized {
		t.Fatalf("a ticket needs the token: %d", code)
	}
	code, body := request(t, ts, http.MethodPost, voiceStreamPath+"/ticket", nil, testToken)
	var ticket struct{ Ticket string }
	if code != http.StatusOK || json.Unmarshal(body, &ticket) != nil || ticket.Ticket == "" {
		t.Fatalf("ticket: %d %s", code, body)
	}
	c, _, err := websocket.Dial(ctx, url+"?ticket="+ticket.Ticket, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer c.CloseNow()
	_, data, err := c.Read(ctx)
	if err != nil || !strings.Contains(string(data), `"not-installed"`) {
		t.Fatalf("without a model: %v %s", err, data)
	}
	if _, resp, err := websocket.Dial(ctx, url+"?ticket="+ticket.Ticket, nil); err == nil || resp.StatusCode != http.StatusUnauthorized {
		t.Fatal("a ticket opens one stream only")
	}

	// An older page leaves the live setting alone.
	if code, body := request(t, ts, http.MethodPut, "/api/voice/settings", map[string]any{"tier": "accurate", "idleMinutes": 10, "clean": true, "live": false,
		"polish": map[string]string{}}, testToken); code != http.StatusOK || strings.Contains(string(body), `"live":true`) {
		t.Fatalf("turn off: %d %s", code, body)
	}
	if code, body := request(t, ts, http.MethodPut, "/api/voice/settings", map[string]any{"tier": "accurate", "idleMinutes": 10, "clean": true,
		"polish": map[string]string{}}, testToken); code != http.StatusOK || !strings.Contains(string(body), `"live":false`) {
		t.Fatalf("keep: %d %s", code, body)
	}
}
