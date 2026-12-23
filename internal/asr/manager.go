package asr

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"io"
	"log"
	"os"
	"os/exec"
	"runtime"
	"strings"
	"sync"
	"time"

	"cc-remote/internal/i18n"
)

// WorkerState is what a tier's worker is doing, for the settings page.
type WorkerState string

const (
	WorkerStopped WorkerState = "stopped"
	WorkerLoading WorkerState = "loading"
	WorkerReady   WorkerState = "ready"
)

// ErrNotInstalled reports a tier whose files are not downloaded yet.
var ErrNotInstalled = errors.New("speech recognition is not installed")

// Command starts a worker process; tests replace it.
type Command func() *exec.Cmd

// Options configure a Manager.
type Options struct {
	Layout  Layout
	Command Command       // nil: this executable's asr-worker subcommand
	Idle    time.Duration // a worker unused this long exits; 0 = 10 minutes
	Threads int           // 0 = half the CPUs, at most 4
	// Hotwords returns the accurate tier's hotwords when a worker starts.
	Hotwords func() string
}

// Manager runs one worker per tier on demand.
type Manager struct {
	opts    Options
	mu      sync.Mutex
	workers map[Tier]*worker
	closed  bool
}

func NewManager(o Options) *Manager {
	if o.Command == nil {
		o.Command = func() *exec.Cmd {
			exe, err := os.Executable()
			if err != nil {
				exe = os.Args[0]
			}
			return exec.Command(exe, "asr-worker")
		}
	}
	if o.Idle <= 0 {
		o.Idle = 10 * time.Minute
	}
	if o.Threads <= 0 {
		o.Threads = min(4, max(1, runtime.NumCPU()/2))
	}
	if o.Hotwords == nil {
		o.Hotwords = func() string { return BuiltinHotwords }
	}
	return &Manager{opts: o, workers: map[Tier]*worker{}}
}

// SetIdle changes how long an unused worker stays loaded.
func (m *Manager) SetIdle(d time.Duration) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if d > 0 {
		m.opts.Idle = d
	}
}

// State reports the worker of a tier.
func (m *Manager) State(t Tier) WorkerState {
	m.mu.Lock()
	w := m.workers[t]
	m.mu.Unlock()
	if w == nil {
		return WorkerStopped
	}
	return w.state()
}

// Stop ends a tier's worker (hotwords changed, model deleted); the next
// request starts a new one.
func (m *Manager) Stop(t Tier) {
	m.mu.Lock()
	w := m.workers[t]
	delete(m.workers, t)
	m.mu.Unlock()
	if w != nil {
		w.stop()
	}
}

// Close ends every worker; later requests fail.
func (m *Manager) Close() {
	m.mu.Lock()
	m.closed = true
	ws := m.workers
	m.workers = map[Tier]*worker{}
	m.mu.Unlock()
	for _, w := range ws {
		w.stop()
	}
}

// Warm starts loading a tier's model without waiting, so a recording that
// is still in progress finds it ready (the accurate model takes seconds).
func (m *Manager) Warm(t Tier) error {
	if !Installed(m.opts.Layout, t) {
		return ErrNotInstalled
	}
	w, err := m.worker(t)
	if err == nil {
		w.touch() // count the warm-up as use, so it is not reaped mid-recording
	}
	return err
}

// Transcribe recognizes 16 kHz mono samples with a tier, cutting long
// recordings at pauses.
func (m *Manager) Transcribe(ctx context.Context, t Tier, pcm []int16) (string, error) {
	if !Installed(m.opts.Layout, t) {
		return "", ErrNotInstalled
	}
	var parts []string
	for _, seg := range split(pcm) {
		text, err := m.transcribeSegment(ctx, t, seg)
		if err != nil {
			return "", err
		}
		parts = append(parts, text)
	}
	text := join(parts)
	if t == Light {
		text = fixCase(text, m.opts.Hotwords())
	}
	return text, nil
}

func (m *Manager) transcribeSegment(ctx context.Context, t Tier, pcm []int16) (string, error) {
	for attempt := 0; ; attempt++ {
		w, err := m.worker(t)
		if err != nil {
			return "", err
		}
		text, err := w.transcribe(ctx, pcm)
		if errors.Is(err, errWorkerDied) && attempt == 0 && ctx.Err() == nil {
			m.forget(t, w)
			continue // a crashed or idle-stopped worker: start a fresh one once
		}
		return text, err
	}
}

func (m *Manager) worker(t Tier) (*worker, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.closed {
		return nil, i18n.Errorf("the host is shutting down", "宿主正在关闭")
	}
	if w := m.workers[t]; w != nil && !w.dead() {
		return w, nil
	}
	rt, ok := RuntimeFor(runtime.GOOS, runtime.GOARCH)
	if !ok {
		return nil, i18n.Errorf("speech recognition is not available on %s/%s", "%s/%s 不支持语音识别", runtime.GOOS, runtime.GOARCH)
	}
	cfg := WorkerConfig{
		LibDir: m.opts.Layout.RuntimeDir(), Library: rt.Library, Tier: t,
		ModelDir: m.opts.Layout.ModelDir(t), Threads: m.opts.Threads,
	}
	if t == Accurate {
		cfg.Hotwords = m.opts.Hotwords()
	}
	w := startWorker(m.opts.Command(), cfg, m.opts.Idle)
	m.workers[t] = w
	return w, nil
}

func (m *Manager) forget(t Tier, w *worker) {
	m.mu.Lock()
	if m.workers[t] == w {
		delete(m.workers, t)
	}
	m.mu.Unlock()
	w.stop()
}

var errWorkerDied = errors.New("speech recognition worker exited")

// worker is one running asr-worker process. Requests take turns (the model
// decodes one stream at a time); the first waits for the model to load.
type worker struct {
	cmd    *exec.Cmd
	stdin  io.WriteCloser
	out    *bufio.Reader
	ready  chan struct{} // closed once loaded (or failed)
	err    error         // load failure, set before ready closes
	turn   chan struct{} // one request at a time
	idle   time.Duration
	timer  *time.Timer
	mu     sync.Mutex
	exited chan struct{}
	loaded bool
}

func startWorker(cmd *exec.Cmd, cfg WorkerConfig, idle time.Duration) *worker {
	w := &worker{cmd: cmd, ready: make(chan struct{}), turn: make(chan struct{}, 1), idle: idle, exited: make(chan struct{})}
	configureProcess(cmd)
	cmd.Stderr = &logWriter{prefix: "asr-worker " + string(cfg.Tier) + ": "}
	stdin, err := cmd.StdinPipe()
	if err == nil {
		var stdout io.ReadCloser
		if stdout, err = cmd.StdoutPipe(); err == nil {
			w.stdin, w.out = stdin, bufio.NewReader(stdout)
			err = cmd.Start()
		}
	}
	if err != nil {
		w.err = err
		close(w.ready)
		close(w.exited)
		return w
	}
	go func() { _ = cmd.Wait(); close(w.exited) }()
	go w.load(cfg)
	return w
}

func (w *worker) load(cfg WorkerConfig) {
	defer close(w.ready)
	b, _ := json.Marshal(cfg)
	if err := writeFrame(w.stdin, b); err != nil {
		w.err = errWorkerDied
		return
	}
	rep, err := w.read()
	switch {
	case err != nil:
		w.err = err
	case !rep.Ready:
		w.err = i18n.Errorf("could not load the speech model: %s", "无法加载语音模型：%s", rep.Error)
	default:
		w.mu.Lock()
		w.loaded = true
		w.mu.Unlock()
		w.touch()
	}
	if w.err != nil {
		w.kill()
	}
}

func (w *worker) read() (workerReply, error) {
	line, err := w.out.ReadBytes('\n')
	if err != nil {
		return workerReply{}, errWorkerDied
	}
	var rep workerReply
	if err := json.Unmarshal(line, &rep); err != nil {
		return workerReply{}, err
	}
	return rep, nil
}

func (w *worker) transcribe(ctx context.Context, pcm []int16) (string, error) {
	select {
	case <-w.ready:
	case <-ctx.Done():
		return "", ctx.Err()
	}
	if w.err != nil {
		return "", w.err
	}
	select {
	case w.turn <- struct{}{}:
	case <-ctx.Done():
		return "", ctx.Err()
	}
	defer func() { <-w.turn }()
	w.stopTimer()
	defer w.touch()
	if err := writeFrame(w.stdin, encodeRequest(SampleRate, pcm)); err != nil {
		return "", errWorkerDied
	}
	// The decode cannot be interrupted midway; a cancelled request still
	// waits for its reply so the next one reads its own.
	rep, err := w.read()
	if err != nil {
		return "", err
	}
	if rep.Error != "" {
		return "", errors.New(rep.Error)
	}
	return strings.TrimSpace(rep.Text), nil
}

func (w *worker) state() WorkerState {
	if w.dead() {
		return WorkerStopped
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.loaded {
		return WorkerReady
	}
	return WorkerLoading
}

func (w *worker) dead() bool {
	select {
	case <-w.exited:
		return true
	default:
		return false
	}
}

func (w *worker) touch() {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.timer != nil {
		w.timer.Stop()
	}
	w.timer = time.AfterFunc(w.idle, w.stop)
}

func (w *worker) stopTimer() {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.timer != nil {
		w.timer.Stop()
		w.timer = nil
	}
}

// stop closes stdin so the worker exits on its own, and kills it if it does
// not within a few seconds (a decode in progress).
func (w *worker) stop() {
	w.stopTimer()
	if w.stdin != nil {
		_ = w.stdin.Close()
	}
	select {
	case <-w.exited:
	case <-time.After(5 * time.Second):
		w.kill()
	}
}

func (w *worker) kill() {
	if w.cmd.Process != nil {
		_ = w.cmd.Process.Kill()
	}
}

// logWriter forwards the worker's native log lines (onnxruntime, sherpa-onnx)
// to the host log, each distinct line once: Qwen3-ASR repeats the same notes
// on every request.
type logWriter struct {
	prefix string
	mu     sync.Mutex
	buf    []byte
	seen   map[string]bool
}

func (l *logWriter) Write(p []byte) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.buf = append(l.buf, p...)
	for {
		i := strings.IndexByte(string(l.buf), '\n')
		if i < 0 {
			break
		}
		if line := strings.TrimSpace(string(l.buf[:i])); line != "" && !l.seen[line] {
			if l.seen == nil {
				l.seen = map[string]bool{}
			}
			if len(l.seen) < 200 {
				l.seen[line] = true
			}
			log.Print(l.prefix + line)
		}
		l.buf = l.buf[i+1:]
	}
	if len(l.buf) > 4096 {
		l.buf = l.buf[:0]
	}
	return len(p), nil
}
