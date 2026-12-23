package asr

import (
	"archive/tar"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"fmt"
	"log"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// TestMain doubles as a fake worker: the manager tests start this test
// binary with ASR_FAKE_WORKER set.
func TestMain(m *testing.M) {
	if mode := os.Getenv("ASR_FAKE_WORKER"); mode != "" {
		err := serveWorker(os.Stdin, os.Stdout, func(cfg WorkerConfig) (transcriber, error) {
			if mode == "fail" {
				return nil, errors.New("no model here")
			}
			return fakeTranscriber{cfg: cfg, mode: mode}, nil
		})
		if err != nil {
			os.Exit(1)
		}
		os.Exit(0)
	}
	os.Exit(m.Run())
}

// fakeTranscriber answers "<tier>:<samples>" (and the hotwords when asked);
// "crash" exits on the first request.
type fakeTranscriber struct {
	cfg  WorkerConfig
	mode string
}

func (f fakeTranscriber) transcribe(rate int, samples []float32) (string, error) {
	switch f.mode {
	case "crash":
		os.Exit(3)
	case "hot":
		return f.cfg.Hotwords, nil
	case "upper":
		return "USE EFFECT 和 JSON", nil
	}
	return fmt.Sprintf("%s:%d@%d", f.cfg.Tier, len(samples), rate), nil
}

func (fakeTranscriber) close() {}

func fakeCommand(mode string) Command {
	return func() *exec.Cmd {
		cmd := exec.Command(os.Args[0], "-test.run=^$")
		cmd.Env = append(os.Environ(), "ASR_FAKE_WORKER="+mode)
		return cmd
	}
}

func installedLayout(t *testing.T) Layout {
	t.Helper()
	l := Layout{Root: t.TempDir()}
	for _, dir := range []string{l.RuntimeDir(), l.ModelDir(Accurate), l.ModelDir(Light)} {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, completeMarker), nil, 0o644); err != nil {
			t.Fatal(err)
		}
	}
	return l
}

func TestSplitCutsLongRecordingsAtPauses(t *testing.T) {
	// 40 s of tone with silence at 20 s: one cut, at the silence.
	pcm := make([]int16, 40*SampleRate)
	for i := range pcm {
		pcm[i] = 8000
	}
	for i := 20 * SampleRate; i < 20*SampleRate+SampleRate/2; i++ {
		pcm[i] = 0
	}
	segs := split(pcm)
	if len(segs) != 2 {
		t.Fatalf("got %d segments", len(segs))
	}
	cut := len(segs[0])
	if cut < 20*SampleRate || cut > 20*SampleRate+SampleRate/2 {
		t.Fatalf("cut at %.2fs, want inside the silence at 20s", float64(cut)/SampleRate)
	}
	for _, s := range segs {
		if len(s) > maxSegment {
			t.Fatalf("segment of %d samples exceeds %d", len(s), maxSegment)
		}
	}
	if got := len(split(make([]int16, 10*SampleRate))); got != 1 {
		t.Fatalf("short recording split into %d", got)
	}
	if got := len(split(make([]int16, 300*SampleRate))); got < 12 {
		t.Fatalf("five minutes split into only %d segments", got)
	}
}

func TestJoinSpacesOnlyBetweenLatinWords(t *testing.T) {
	cases := map[string][]string{
		"把依赖改一下。然后运行":              {"把依赖改一下。", "然后运行"},
		"run the tests then build": {"run the tests", "then build"},
		"用 pnpm 安装 React组件":        {"用 pnpm 安装 React", "组件"},
		"hello":                    {"", " hello ", ""},
	}
	for want, parts := range cases {
		if got := join(parts); got != want {
			t.Errorf("join(%q) = %q, want %q", parts, got, want)
		}
	}
}

func TestFixCaseUsesHotwordSpelling(t *testing.T) {
	got := fixCase("把 USE EFFECT 里面的 JSON 和 GITHUB 改一下 README", "useEffect,JSON,GitHub")
	want := "把 use effect 里面的 JSON 和 GitHub 改一下 readme"
	if got != want {
		t.Fatalf("got %q\nwant %q", got, want)
	}
	if got := fixCase("Hello World", ""); got != "Hello World" {
		t.Fatalf("mixed case changed: %q", got)
	}
}

func wav(rate, channels int, samples []int16) []byte {
	var b bytes.Buffer
	data := len(samples) * 2
	b.WriteString("RIFF")
	_ = binary.Write(&b, binary.LittleEndian, uint32(36+data))
	b.WriteString("WAVEfmt ")
	for _, v := range []any{uint32(16), uint16(1), uint16(channels), uint32(rate), uint32(rate * channels * 2), uint16(channels * 2), uint16(16)} {
		_ = binary.Write(&b, binary.LittleEndian, v)
	}
	b.WriteString("data")
	_ = binary.Write(&b, binary.LittleEndian, uint32(data))
	_ = binary.Write(&b, binary.LittleEndian, samples)
	return b.Bytes()
}

func TestDecodeWAV(t *testing.T) {
	got, err := DecodeWAV(wav(16000, 1, []int16{1, 2, 3}))
	if err != nil || len(got) != 3 || got[2] != 3 {
		t.Fatalf("mono 16k: %v %v", got, err)
	}
	got, err = DecodeWAV(wav(16000, 2, []int16{100, 300, -100, -300}))
	if err != nil || len(got) != 2 || got[0] != 200 || got[1] != -200 {
		t.Fatalf("stereo downmix: %v %v", got, err)
	}
	got, err = DecodeWAV(wav(48000, 1, make([]int16, 48000)))
	if err != nil || len(got) != 16000 {
		t.Fatalf("48k resample: %d samples, %v", len(got), err)
	}
	for _, bad := range [][]byte{nil, []byte("RIFF....WAVE"), []byte("not a wav file at all")} {
		if _, err := DecodeWAV(bad); !errors.Is(err, ErrBadAudio) {
			t.Fatalf("DecodeWAV(%q) err = %v", bad, err)
		}
	}
}

func TestManagerTranscribesThroughWorker(t *testing.T) {
	m := NewManager(Options{Layout: installedLayout(t), Command: fakeCommand("echo")})
	defer m.Close()
	got, err := m.Transcribe(context.Background(), Light, make([]int16, 3200))
	if err != nil || got != "light:3200@16000" {
		t.Fatalf("got %q, %v", got, err)
	}
	if s := m.State(Light); s != WorkerReady {
		t.Fatalf("state %s", s)
	}
	// A long recording goes in segments, joined.
	got, err = m.Transcribe(context.Background(), Accurate, make([]int16, 30*SampleRate))
	if err != nil || strings.Count(got, "accurate:") != 2 {
		t.Fatalf("segments: %q, %v", got, err)
	}
	m.Stop(Light)
	if s := m.State(Light); s != WorkerStopped {
		t.Fatalf("after stop: %s", s)
	}
}

func TestManagerPassesHotwordsToAccurateOnly(t *testing.T) {
	m := NewManager(Options{Layout: installedLayout(t), Command: fakeCommand("hot"), Hotwords: func() string { return "pnpm,OAuth" }})
	defer m.Close()
	if got, _ := m.Transcribe(context.Background(), Accurate, make([]int16, 160)); got != "pnpm,OAuth" {
		t.Fatalf("accurate hotwords %q", got)
	}
	if got, _ := m.Transcribe(context.Background(), Light, make([]int16, 160)); got != "" {
		t.Fatalf("light got hotwords %q", got)
	}
}

func TestManagerFixesLightCase(t *testing.T) {
	m := NewManager(Options{Layout: installedLayout(t), Command: fakeCommand("upper"), Hotwords: func() string { return "useEffect,JSON" }})
	defer m.Close()
	got, err := m.Transcribe(context.Background(), Light, make([]int16, 160))
	if err != nil || got != "useEffect 和 JSON" && got != "use effect 和 JSON" {
		t.Fatalf("got %q, %v", got, err)
	}
}

func TestManagerReportsLoadFailureAndNotInstalled(t *testing.T) {
	m := NewManager(Options{Layout: installedLayout(t), Command: fakeCommand("fail")})
	defer m.Close()
	if _, err := m.Transcribe(context.Background(), Light, make([]int16, 160)); err == nil || !strings.Contains(err.Error(), "no model here") {
		t.Fatalf("load failure: %v", err)
	}
	empty := NewManager(Options{Layout: Layout{Root: t.TempDir()}, Command: fakeCommand("echo")})
	if _, err := empty.Transcribe(context.Background(), Light, make([]int16, 160)); !errors.Is(err, ErrNotInstalled) {
		t.Fatalf("not installed: %v", err)
	}
}

func TestManagerRestartsAfterCrashAndIdle(t *testing.T) {
	var starts atomic.Int32
	var mode atomic.Value
	mode.Store("crash")
	m := NewManager(Options{Layout: installedLayout(t), Idle: 200 * time.Millisecond, Command: func() *exec.Cmd {
		starts.Add(1)
		return fakeCommand(mode.Load().(string))()
	}})
	defer m.Close()
	// Crashes on the request, restarts once, crashes again: an error, not a hang.
	if _, err := m.Transcribe(context.Background(), Light, make([]int16, 160)); err == nil {
		t.Fatal("expected an error from a crashing worker")
	}
	if n := starts.Load(); n != 2 {
		t.Fatalf("started %d times, want 2", n)
	}
	mode.Store("echo")
	if _, err := m.Transcribe(context.Background(), Light, make([]int16, 160)); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(5 * time.Second)
	for m.State(Light) != WorkerStopped {
		if time.Now().After(deadline) {
			t.Fatal("idle worker did not exit")
		}
		time.Sleep(50 * time.Millisecond)
	}
	if _, err := m.Transcribe(context.Background(), Light, make([]int16, 160)); err != nil {
		t.Fatalf("after idle exit: %v", err)
	}
}

func sum(b []byte) string { h := sha256.Sum256(b); return hex.EncodeToString(h[:]) }

func libArchive(t *testing.T, libName string) []byte {
	t.Helper()
	var raw bytes.Buffer
	tw := tar.NewWriter(&raw)
	for name, body := range map[string]string{"pkg/lib/" + libName: "lib", "pkg/lib/libonnxruntime.so": "ort", "pkg/include/x.h": "h"} {
		_ = tw.WriteHeader(&tar.Header{Name: name, Mode: 0o644, Size: int64(len(body)), Typeflag: tar.TypeReg})
		_, _ = tw.Write([]byte(body))
	}
	_ = tw.Close()
	// Go has no bzip2 writer; use the system's when present.
	bz, err := exec.LookPath("bzip2")
	if err != nil {
		t.Skip("bzip2 not available")
	}
	cmd := exec.Command(bz, "-c")
	cmd.Stdin = &raw
	out, err := cmd.Output()
	if err != nil {
		t.Skip("bzip2 failed: ", err)
	}
	return out
}

func TestInstallerDownloadsResumesAndVerifies(t *testing.T) {
	rt, ok := RuntimeFor(runtime.GOOS, runtime.GOARCH)
	if !ok {
		t.Skip("no runtime for this platform")
	}
	archive := libArchive(t, rt.Library)
	model := []byte(strings.Repeat("model-bytes-", 5000))
	tokens := []byte("tokens")

	// Pin fake files for this test.
	oldModels, oldRuntimes := models[Light], runtimes[runtime.GOOS+"/"+runtime.GOARCH]
	t.Cleanup(func() { models[Light], runtimes[runtime.GOOS+"/"+runtime.GOARCH] = oldModels, oldRuntimes })
	models[Light] = Model{ID: "fake-light", Repo: "me/fake", Revision: "rev", Files: []File{
		{"model.int8.onnx", int64(len(model)), sum(model)}, {"sub/tokens.txt", int64(len(tokens)), sum(tokens)},
	}}
	runtimes[runtime.GOOS+"/"+runtime.GOARCH] = Runtime{Archive: "lib.tar.bz2", Size: int64(len(archive)), SHA256: sum(archive), Library: rt.Library}

	var primaryHits, mirrorHits, ranges atomic.Int32
	serve := func(hits *atomic.Int32, fail bool) http.HandlerFunc {
		return func(w http.ResponseWriter, r *http.Request) {
			hits.Add(1)
			if fail {
				http.NotFound(w, r)
				return
			}
			var body []byte
			switch {
			case strings.HasSuffix(r.URL.Path, "/me/fake/resolve/rev/model.int8.onnx"):
				body = model
			case strings.HasSuffix(r.URL.Path, "/me/fake/resolve/rev/sub/tokens.txt"):
				body = tokens
			case strings.HasSuffix(r.URL.Path, "/lib.tar.bz2"):
				body = archive
			default:
				http.NotFound(w, r)
				return
			}
			if rg := r.Header.Get("Range"); rg != "" {
				ranges.Add(1)
				from, _ := strconv.Atoi(strings.TrimSuffix(strings.TrimPrefix(rg, "bytes="), "-"))
				w.WriteHeader(http.StatusPartialContent)
				_, _ = w.Write(body[from:])
				return
			}
			_, _ = w.Write(body)
		}
	}
	primary := httptest.NewServer(serve(&primaryHits, true)) // the first source lacks the files
	defer primary.Close()
	mirror := httptest.NewServer(serve(&mirrorHits, false))
	defer mirror.Close()

	l := Layout{Root: t.TempDir()}
	// An earlier download stopped halfway through the model.
	dst := filepath.Join(l.ModelDir(Light), "model.int8.onnx")
	_ = os.MkdirAll(filepath.Dir(dst), 0o755)
	_ = os.WriteFile(dst+".part", model[:1000], 0o644)

	in := &Installer{Layout: l, ModelSources: []string{primary.URL, mirror.URL}, RuntimeSource: mirror.URL + "/"}
	if need := in.Need(Light); need != int64(len(archive)+len(model)-1000+len(tokens)) {
		t.Fatalf("need %d", need)
	}
	var p Progress
	if err := in.Install(context.Background(), Light, &p); err != nil {
		t.Fatal(err)
	}
	if !Installed(l, Light) || Installed(l, Accurate) {
		t.Fatal("installed state wrong")
	}
	if p.Done.Load() != p.Total.Load() {
		t.Fatalf("progress %d/%d", p.Done.Load(), p.Total.Load())
	}
	if ranges.Load() != 1 {
		t.Fatalf("resumed %d downloads, want 1", ranges.Load())
	}
	if primaryHits.Load() == 0 || mirrorHits.Load() == 0 {
		t.Fatal("did not fall back to the mirror")
	}
	if b, _ := os.ReadFile(filepath.Join(l.RuntimeDir(), rt.Library)); string(b) != "lib" {
		t.Fatalf("library not unpacked: %q", b)
	}
	if _, err := os.Stat(filepath.Join(l.RuntimeDir(), "x.h")); err == nil {
		t.Fatal("headers unpacked")
	}
	if in.Need(Light) != 0 {
		t.Fatal("still needs bytes after install")
	}

	// A damaged file is rejected and removed.
	if err := Remove(l, Light); err != nil {
		t.Fatal(err)
	}
	models[Light].Files[1].SHA256 = sum([]byte("other"))
	if err := in.Install(context.Background(), Light, &Progress{}); err == nil || !strings.Contains(err.Error(), "tokens.txt") {
		t.Fatalf("checksum mismatch: %v", err)
	}
	if _, err := os.Stat(filepath.Join(l.ModelDir(Light), "sub", "tokens.txt.part")); err == nil {
		t.Fatal("damaged part kept")
	}
}

func TestCatalogIsConsistent(t *testing.T) {
	for _, tier := range Tiers {
		m := ModelOf(tier)
		if m.ID == "" || m.Repo == "" || len(m.Revision) != 40 || len(m.Files) == 0 {
			t.Fatalf("%s: incomplete model %+v", tier, m)
		}
		for _, f := range m.Files {
			if f.Size <= 0 || len(f.SHA256) != 64 {
				t.Fatalf("%s: bad file %+v", tier, f)
			}
		}
	}
	for key, r := range runtimes {
		if r.Size <= 0 || len(r.SHA256) != 64 || !strings.HasSuffix(r.Archive, "-lib.tar.bz2") {
			t.Fatalf("%s: bad runtime %+v", key, r)
		}
	}
}

func TestWarmLoadsBeforeTheFirstRequest(t *testing.T) {
	m := NewManager(Options{Layout: installedLayout(t), Command: fakeCommand("echo")})
	defer m.Close()
	if err := m.Warm(Accurate); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(5 * time.Second)
	for m.State(Accurate) != WorkerReady {
		if time.Now().After(deadline) {
			t.Fatalf("state %s after warm", m.State(Accurate))
		}
		time.Sleep(20 * time.Millisecond)
	}
	if m.State(Light) != WorkerStopped {
		t.Fatal("warming one tier started another")
	}
	empty := NewManager(Options{Layout: Layout{Root: t.TempDir()}, Command: fakeCommand("echo")})
	if err := empty.Warm(Light); !errors.Is(err, ErrNotInstalled) {
		t.Fatalf("warm without model: %v", err)
	}
}

func TestLogWriterPrintsEachLineOnce(t *testing.T) {
	var out bytes.Buffer
	log.SetOutput(&out)
	defer log.SetOutput(os.Stderr)
	l := &logWriter{prefix: "w: "}
	_, _ = l.Write([]byte("note\nnote\nother\nno"))
	_, _ = l.Write([]byte("te\n"))
	if got := strings.Count(out.String(), "w: note"); got != 1 {
		t.Fatalf("note printed %d times:\n%s", got, out.String())
	}
	if !strings.Contains(out.String(), "w: other") {
		t.Fatalf("other line missing:\n%s", out.String())
	}
}

func TestFetchKeepsResumingWhileItMakesProgress(t *testing.T) {
	oldDelay, oldStall := retryDelay, stallTimeout
	t.Cleanup(func() { retryDelay, stallTimeout = oldDelay, oldStall })
	retryDelay = func(int) time.Duration { return time.Millisecond }
	stallTimeout = 200 * time.Millisecond

	body := []byte(strings.Repeat("0123456789", 3000))
	var hits atomic.Int32
	// Each response sends a little and then either drops the connection or
	// hangs without closing it, as a flaky CDN does.
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		n := hits.Add(1)
		from := 0
		if rg := r.Header.Get("Range"); rg != "" {
			from, _ = strconv.Atoi(strings.TrimSuffix(strings.TrimPrefix(rg, "bytes="), "-"))
		}
		end := min(from+3000, len(body))
		w.Header().Set("Content-Length", strconv.Itoa(len(body)-from))
		if from > 0 {
			w.WriteHeader(http.StatusPartialContent)
		}
		_, _ = w.Write(body[from:end])
		if end == len(body) {
			return
		}
		w.(http.Flusher).Flush()
		if n%2 == 0 {
			<-r.Context().Done() // hang until the client gives up
		}
		panic(http.ErrAbortHandler) // drop the connection
	}))
	defer srv.Close()

	dst := filepath.Join(t.TempDir(), "model.onnx")
	f := File{Path: "model.onnx", Size: int64(len(body)), SHA256: sum(body)}
	in := &Installer{}
	if err := in.fetch(context.Background(), []string{srv.URL + "/m"}, dst, f, &Progress{}); err != nil {
		t.Fatal(err)
	}
	if b, _ := os.ReadFile(dst); !bytes.Equal(b, body) {
		t.Fatal("content differs")
	}
	if hits.Load() != 10 {
		t.Fatalf("%d requests, want 10", hits.Load())
	}
}

func TestFetchGivesUpOnASourceThatMakesNoProgress(t *testing.T) {
	oldDelay := retryDelay
	t.Cleanup(func() { retryDelay = oldDelay })
	retryDelay = func(int) time.Duration { return time.Millisecond }

	var hits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		w.WriteHeader(http.StatusBadGateway)
	}))
	defer srv.Close()
	err := (&Installer{}).fetch(context.Background(), []string{srv.URL + "/m"}, filepath.Join(t.TempDir(), "m"), File{Path: "m", Size: 10, SHA256: "x"}, &Progress{})
	if err == nil || hits.Load() != maxStalls {
		t.Fatalf("err %v after %d requests, want failure after %d", err, hits.Load(), maxStalls)
	}
}
