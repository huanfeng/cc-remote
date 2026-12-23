// Command voice-lab is a standalone test bench for host-side speech input:
// download the models, record in the browser, and compare the two tiers,
// without the cc-remote host. It uses the same internal/asr package the host
// will use, including its companion worker process.
//
//	voice-lab                 # http://127.0.0.1:8790
//	voice-lab --lan           # https on all addresses (self-signed), for phones
package main

import (
	"context"
	"crypto/rand"
	"crypto/subtle"
	"embed"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"cc-remote/internal/asr"
)

//go:embed index.html
var page embed.FS

func main() {
	if len(os.Args) > 1 && os.Args[1] == "asr-worker" {
		if err := asr.RunWorker(); err != nil {
			log.Fatal(err)
		}
		return
	}
	cache, _ := os.UserCacheDir()
	dataDir := flag.String("data-dir", filepath.Join(cache, "cc-remote-voice-lab"), "where the library and models are downloaded")
	listen := flag.String("listen", "", "listen address (default 127.0.0.1:8790, or 0.0.0.0:8790 with --lan)")
	lan := flag.Bool("lan", false, "serve HTTPS with a self-signed certificate on all addresses, so phones can record")
	threads := flag.Int("threads", 0, "decoder threads (default: half the CPUs, at most 4)")
	online := flag.String("online", "", "directory with chunk-<ms>-model/ folders of a streaming transducer (X-ASR-zh-en), to try live recognition")
	onlineThreads := flag.Int("online-threads", 2, "threads for the streaming model")
	flag.Parse()
	if *listen == "" {
		*listen = "127.0.0.1:8790"
		if *lan {
			*listen = "0.0.0.0:8790"
		}
	}
	lab := newLab(*dataDir, *threads)
	defer lab.manager.Close()

	token := ""
	if *lan {
		b := make([]byte, 12)
		_, _ = rand.Read(b)
		token = hex.EncodeToString(b)
	}
	mux := http.NewServeMux()
	mux.HandleFunc("GET /{$}", func(w http.ResponseWriter, r *http.Request) {
		b, _ := page.ReadFile("index.html")
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.Header().Set("Cache-Control", "no-store")
		_, _ = w.Write(b)
	})
	api := http.NewServeMux()
	api.HandleFunc("GET /api/status", lab.status)
	api.HandleFunc("POST /api/install/{tier}", lab.install)
	api.HandleFunc("DELETE /api/install", lab.cancelInstall)
	api.HandleFunc("DELETE /api/models/{tier}", lab.remove)
	api.HandleFunc("POST /api/workers/{tier}/stop", lab.stopWorker)
	api.HandleFunc("POST /api/workers/{tier}/warm", lab.warmWorker)
	api.HandleFunc("PUT /api/settings", lab.settings)
	api.HandleFunc("POST /api/transcribe/{tier}", lab.transcribe)
	live := &liveModels{dir: *online, lab: lab, threads: *onlineThreads}
	if *online != "" {
		api.HandleFunc("GET /api/live/info", live.info)
		api.HandleFunc("GET /api/live", live.live)
	}
	mux.Handle("/api/", requireToken(token, api))

	ln, err := net.Listen("tcp", *listen)
	if err != nil {
		log.Fatal(err)
	}
	srv := &http.Server{Handler: mux, ReadHeaderTimeout: 10 * time.Second}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt)
	defer stop()
	go func() { <-ctx.Done(); _ = srv.Close() }()

	fmt.Printf("voice-lab: data in %s\n", *dataDir)
	if *lan {
		cert, err := selfSigned()
		if err != nil {
			log.Fatal(err)
		}
		srv.TLSConfig = cert
		for _, u := range lanURLs(ln.Addr(), token) {
			fmt.Println("  open", u, "(accept the certificate warning once)")
		}
		err = srv.ServeTLS(ln, "", "")
		if !errors.Is(err, http.ErrServerClosed) {
			log.Fatal(err)
		}
		return
	}
	fmt.Printf("  open http://%s/\n", ln.Addr())
	if err := srv.Serve(ln); !errors.Is(err, http.ErrServerClosed) {
		log.Fatal(err)
	}
}

func requireToken(token string, next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		got := r.Header.Get("X-Lab-Token")
		if got == "" {
			got = r.URL.Query().Get("token") // a browser WebSocket cannot send the header
		}
		if token != "" && subtle.ConstantTimeCompare([]byte(got), []byte(token)) != 1 {
			http.Error(w, "missing or wrong token (open the URL printed by voice-lab)", http.StatusUnauthorized)
			return
		}
		next.ServeHTTP(w, r)
	})
}

type installJob struct {
	Tier   asr.Tier `json:"tier"`
	Done   int64    `json:"done"`
	Total  int64    `json:"total"`
	Error  string   `json:"error,omitempty"`
	Active bool     `json:"active"`

	progress *asr.Progress
	cancel   context.CancelFunc
}

type lab struct {
	layout    asr.Layout
	installer *asr.Installer
	manager   *asr.Manager

	mu       sync.Mutex
	job      *installJob
	hotwords string // the user's, added to the built-in list
	idle     int    // minutes
}

func newLab(dataDir string, threads int) *lab {
	l := &lab{layout: asr.Layout{Root: filepath.Join(dataDir, "asr")}, idle: 10}
	l.installer = &asr.Installer{Layout: l.layout}
	l.manager = asr.NewManager(asr.Options{Layout: l.layout, Threads: threads, Hotwords: l.allHotwords})
	return l
}

func (l *lab) allHotwords() string {
	l.mu.Lock()
	defer l.mu.Unlock()
	words := asr.BuiltinHotwords
	for _, w := range strings.FieldsFunc(l.hotwords, func(r rune) bool { return r == ',' || r == '\n' || r == '，' }) {
		if w = strings.TrimSpace(w); w != "" {
			words += "," + w
		}
	}
	return words
}

func respond(w http.ResponseWriter, code int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(v)
}

func fail(w http.ResponseWriter, code int, msg string) {
	respond(w, code, map[string]string{"error": msg})
}

func tierOf(w http.ResponseWriter, r *http.Request) (asr.Tier, bool) {
	t, ok := asr.ParseTier(r.PathValue("tier"))
	if !ok {
		fail(w, http.StatusBadRequest, "unknown tier")
	}
	return t, ok
}

type tierStatus struct {
	Tier      asr.Tier        `json:"tier"`
	Installed bool            `json:"installed"`
	Size      int64           `json:"size"`
	Need      int64           `json:"need"`
	RAMMiB    int             `json:"ramMiB"`
	Worker    asr.WorkerState `json:"worker"`
}

func (l *lab) status(w http.ResponseWriter, r *http.Request) {
	var tiers []tierStatus
	for _, t := range asr.Tiers {
		m := asr.ModelOf(t)
		tiers = append(tiers, tierStatus{t, asr.Installed(l.layout, t), m.Size(), l.installer.Need(t), m.RAMMiB, l.manager.State(t)})
	}
	l.mu.Lock()
	var job *installJob
	if l.job != nil {
		j := *l.job
		j.Done, j.Total = j.progress.Done.Load(), j.progress.Total.Load()
		job = &j
	}
	hot, idle := l.hotwords, l.idle
	l.mu.Unlock()
	respond(w, http.StatusOK, map[string]any{
		"supported": asr.Supported(), "runtimeInstalled": asr.RuntimeInstalled(l.layout),
		"tiers": tiers, "install": job, "hotwords": hot, "builtinHotwords": asr.BuiltinHotwords, "idleMinutes": idle,
		"dataDir": l.layout.Root,
	})
}

func (l *lab) install(w http.ResponseWriter, r *http.Request) {
	t, ok := tierOf(w, r)
	if !ok {
		return
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.job != nil && l.job.Active {
		fail(w, http.StatusConflict, "a download is already running")
		return
	}
	ctx, cancel := context.WithCancel(context.Background())
	job := &installJob{Tier: t, Active: true, progress: &asr.Progress{}, cancel: cancel}
	l.job = job
	go func() {
		start := time.Now()
		err := l.installer.Install(ctx, t, job.progress)
		l.mu.Lock()
		job.Active = false
		if err != nil {
			job.Error = err.Error()
			if errors.Is(err, context.Canceled) {
				job.Error = "cancelled"
			}
		}
		l.mu.Unlock()
		log.Printf("install %s: %v after %s", t, err, time.Since(start).Round(time.Second))
	}()
	respond(w, http.StatusAccepted, map[string]any{"tier": t})
}

func (l *lab) cancelInstall(w http.ResponseWriter, r *http.Request) {
	l.mu.Lock()
	if l.job != nil && l.job.Active {
		l.job.cancel()
	}
	l.mu.Unlock()
	w.WriteHeader(http.StatusNoContent)
}

func (l *lab) remove(w http.ResponseWriter, r *http.Request) {
	t, ok := tierOf(w, r)
	if !ok {
		return
	}
	l.manager.Stop(t)
	if err := asr.Remove(l.layout, t); err != nil {
		fail(w, http.StatusInternalServerError, err.Error())
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (l *lab) stopWorker(w http.ResponseWriter, r *http.Request) {
	if t, ok := tierOf(w, r); ok {
		l.manager.Stop(t)
		w.WriteHeader(http.StatusNoContent)
	}
}

func (l *lab) warmWorker(w http.ResponseWriter, r *http.Request) {
	if t, ok := tierOf(w, r); ok {
		if err := l.manager.Warm(t); err != nil {
			fail(w, http.StatusConflict, err.Error())
			return
		}
		w.WriteHeader(http.StatusNoContent)
	}
}

func (l *lab) settings(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Hotwords    string `json:"hotwords"`
		IdleMinutes int    `json:"idleMinutes"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 64<<10)).Decode(&req); err != nil {
		fail(w, http.StatusBadRequest, err.Error())
		return
	}
	if len(req.Hotwords) > 2000 {
		fail(w, http.StatusBadRequest, "hotwords are limited to 2000 characters")
		return
	}
	l.mu.Lock()
	changed := l.hotwords != req.Hotwords
	l.hotwords = req.Hotwords
	if req.IdleMinutes > 0 {
		l.idle = req.IdleMinutes
	}
	idle := l.idle
	l.mu.Unlock()
	l.manager.SetIdle(time.Duration(idle) * time.Minute)
	if changed {
		l.manager.Stop(asr.Accurate) // hotwords are read when a worker starts
	}
	w.WriteHeader(http.StatusNoContent)
}

// maxUpload holds a little over two minutes of 16 kHz mono 16-bit WAV, plus
// room for a browser-decoded file at a higher rate.
const maxUpload = 32 << 20

func (l *lab) transcribe(w http.ResponseWriter, r *http.Request) {
	t, ok := tierOf(w, r)
	if !ok {
		return
	}
	body, err := io.ReadAll(io.LimitReader(r.Body, maxUpload+1))
	if err != nil {
		fail(w, http.StatusBadRequest, err.Error())
		return
	}
	if len(body) > maxUpload {
		fail(w, http.StatusRequestEntityTooLarge, "recording too long")
		return
	}
	pcm, err := asr.DecodeWAV(body)
	if err != nil {
		fail(w, http.StatusBadRequest, err.Error())
		return
	}
	state := l.manager.State(t)
	start := time.Now()
	text, err := l.manager.Transcribe(r.Context(), t, pcm)
	ms := time.Since(start).Milliseconds()
	if errors.Is(err, asr.ErrNotInstalled) {
		fail(w, http.StatusConflict, "not installed")
		return
	}
	if err != nil {
		fail(w, http.StatusInternalServerError, err.Error())
		return
	}
	log.Printf("%s: %.1fs audio in %dms (worker was %s): %s", t, float64(len(pcm))/asr.SampleRate, ms, state, text)
	respond(w, http.StatusOK, map[string]any{"tier": t, "text": text, "ms": ms, "audioMs": len(pcm) * 1000 / asr.SampleRate, "coldStart": state != asr.WorkerReady})
}
