package server

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"cc-remote/internal/store"
)

// TestTerminalSyncPerformance runs the real host and 16 fake Claude PTYs.
// CC_REMOTE_TEST_TERMINAL_PERF=1 opts into the longer, host-specific test.
// Run the same file and test on both revisions of the host for comparison.
func TestTerminalSyncPerformance(t *testing.T) {
	if os.Getenv("CC_REMOTE_TEST_TERMINAL_PERF") != "1" {
		t.Skip("set CC_REMOTE_TEST_TERMINAL_PERF=1 to measure terminal sync")
	}
	if runtime.GOOS != "windows" && runtime.GOOS != "linux" {
		t.Skip("process counters require Windows or Linux")
	}
	s, base, st, _ := setupTerminal(t)
	projectRoot := filepath.Join(s.cfg.ClaudeConfigDir, "projects")
	fakeProject := filepath.Join(projectRoot, "fake")
	if err := os.MkdirAll(fakeProject, 0700); err != nil {
		t.Fatal(err)
	}
	for i := range 64 {
		if err := os.Mkdir(filepath.Join(projectRoot, fmt.Sprintf("project-%02d", i)), 0700); err != nil {
			t.Fatal(err)
		}
	}
	// 8 MiB per transcript with a real historical turn and padding records
	// that cost disk reads and parsing without bloating the SQLite fixture.
	const historyBytes = 8 << 20
	padding := []byte(`{"type":"benchmark_padding","text":"` + strings.Repeat("x", (256<<10)-38) + "\"}\n")
	cwd := t.TempDir()
	terminals := make([]store.Session, 16)
	for i := range terminals {
		x, err := st.CreateTerminal(store.Session{
			Title: fmt.Sprintf("Terminal %d", i+1), Cwd: cwd, Provider: "claude", ClaudeSessionID: store.ID(),
		})
		if err != nil {
			t.Fatal(err)
		}
		terminals[i] = x
		path := filepath.Join(fakeProject, x.ClaudeSessionID+".jsonl")
		f, err := os.Create(path)
		if err != nil {
			t.Fatal(err)
		}
		_, err = fmt.Fprintln(f, `{"type":"user","message":{"content":"historical prompt"}}`)
		for written := 0; err == nil && written < historyBytes; {
			var n int
			n, err = f.Write(padding)
			written += n
		}
		if closeErr := f.Close(); err != nil || closeErr != nil {
			t.Fatalf("write transcript: %v, close: %v", err, closeErr)
		}
		s.mu.Lock()
		_, err = s.terminalLocked(x)
		s.mu.Unlock()
		if err != nil {
			t.Fatal(err)
		}
	}
	t.Cleanup(func() {
		// The default fixture gives one terminal 3s to exit. All 16 are
		// stopped concurrently via the normal runner shutdown.
		ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		if err := s.Close(ctx); err != nil {
			t.Error(err)
		}
	})
	awaitLong(t, func() string { return "initial terminal transcripts" }, func() bool {
		for _, x := range terminals {
			if len(eventTexts(st, x.ID)) != 1 {
				return false
			}
		}
		return true
	})
	sample := terminalPerfSampler(t)
	for _, clients := range []int{0, 1, 4} {
		t.Run(fmt.Sprintf("Web%d", clients), func(t *testing.T) {
			ctx, cancel := context.WithCancel(context.Background())
			var pollers sync.WaitGroup
			t.Cleanup(func() { cancel(); pollers.Wait() })
			var completed atomic.Int64
			for client := range clients {
				pollers.Go(func() {
					x := terminals[client]
					paths := []string{"/api/sessions", "/api/sessions/" + x.ID + "/events?after=0&compact=1&viewing=1", "/api/requests?sessionId=" + x.ID}
					if client == 3 {
						paths = []string{"/api/sessions", "/api/native/sessions/" + x.ClaudeSessionID + "/events?after=0&compact=1"}
					}
					pollTerminalWeb(ctx, base, paths, &completed, t)
				})
			}
			time.Sleep(2 * time.Second) // settle the terminals and HTTP pollers
			before := sample()
			start := time.Now()
			time.Sleep(6 * time.Second)
			after := sample()
			elapsed := time.Since(start).Seconds()
			if clients > 0 && completed.Load() == 0 {
				t.Fatal("no HTTP requests completed")
			}
			t.Logf("PERF terminals=%d web=%d requests=%d cpu_cores=%.2f logical_read_MiB_per_s=%.2f",
				len(terminals), clients, completed.Load(), (after.cpu-before.cpu)/elapsed, float64(after.read-before.read)/(1<<20)/elapsed)

			// Keep the pollers running while checking that a real web send
			// becomes one turn in the native transcript and leaves the queue.
			x := terminals[clients]
			prompt := fmt.Sprintf("probe for %d web clients", clients)
			begin := time.Now()
			code, b := call(t, base, http.MethodPost, "/api/sessions/"+x.ID+"/messages", map[string]string{
				"text": prompt, "sendId": fmt.Sprintf("perf-send-%d", clients),
			})
			if code != http.StatusAccepted {
				t.Fatalf("probe send: %d %s", code, b)
			}
			awaitLong(t, func() string { return fmt.Sprint(eventTexts(st, x.ID)) }, func() bool {
				events := eventTexts(st, x.ID)
				s.mu.Lock()
				n := len(s.terminals[x.ID].queued)
				s.mu.Unlock()
				return slices.Equal(events, []string{"user:historical prompt", "user:" + prompt, "assistant:echo: " + prompt}) && n == 0
			})
			t.Logf("PROBE web=%d sync_and_dequeue_ms=%d", clients, time.Since(begin).Milliseconds())
		})
	}
}

func pollTerminalWeb(ctx context.Context, base string, paths []string, completed *atomic.Int64, t *testing.T) {
	t.Helper()
	client := &http.Client{Transport: &http.Transport{}, Timeout: 8 * time.Second}
	defer client.CloseIdleConnections()
	poll := func(path string) {
		if ctx.Err() != nil {
			return
		}
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, base+path, nil)
		if err != nil {
			t.Error(err)
			return
		}
		req.Header.Set("Authorization", "Bearer "+testToken)
		resp, err := client.Do(req)
		if err != nil {
			if ctx.Err() == nil {
				t.Error(err)
			}
			return
		}
		_, err = io.Copy(io.Discard, resp.Body)
		resp.Body.Close()
		if ctx.Err() == nil && (err != nil || resp.StatusCode != http.StatusOK) {
			t.Errorf("GET %s: %d, %v", path, resp.StatusCode, err)
			return
		}
		completed.Add(1)
	}
	tick := time.NewTicker(1500 * time.Millisecond)
	defer tick.Stop()
	for i := 0; ; i++ {
		for j, path := range paths {
			if j != 0 || i%2 == 0 { // sessions list polls every 3s
				poll(path)
			}
		}
		select {
		case <-tick.C:
		case <-ctx.Done():
			return
		}
	}
}

type terminalPerfCounters struct {
	cpu  float64 // host user + kernel seconds, excluding fake Claude children
	read uint64  // host logical read bytes, including filesystem cache
}

func terminalPerfSampler(t *testing.T) func() terminalPerfCounters {
	t.Helper()
	if runtime.GOOS == "windows" {
		return func() terminalPerfCounters {
			t.Helper()
			cmd := fmt.Sprintf("Get-CimInstance Win32_Process -Filter 'ProcessId=%d' | Select-Object KernelModeTime, UserModeTime, ReadTransferCount | ConvertTo-Json -Compress", os.Getpid())
			b, err := exec.Command("powershell.exe", "-NoProfile", "-Command", cmd).Output()
			if err != nil {
				t.Fatal(err)
			}
			var sample struct{ KernelModeTime, UserModeTime, ReadTransferCount uint64 }
			if err := json.Unmarshal(b, &sample); err != nil {
				t.Fatal(err)
			}
			return terminalPerfCounters{cpu: float64(sample.KernelModeTime+sample.UserModeTime) / 1e7, read: sample.ReadTransferCount}
		}
	}
	b, err := exec.Command("getconf", "CLK_TCK").Output()
	if err != nil {
		t.Fatal(err)
	}
	ticks, err := strconv.ParseFloat(strings.TrimSpace(string(b)), 64)
	if err != nil {
		t.Fatal(err)
	}
	return func() terminalPerfCounters {
		t.Helper()
		stats, err := os.ReadFile("/proc/self/stat")
		if err != nil {
			t.Fatal(err)
		}
		fields := strings.Fields(string(stats[strings.LastIndexByte(string(stats), ')')+1:]))
		user, err1 := strconv.ParseUint(fields[11], 10, 64)   // utime, field 14
		kernel, err2 := strconv.ParseUint(fields[12], 10, 64) // stime, field 15
		b, err := os.ReadFile("/proc/self/io")
		if err != nil || err1 != nil || err2 != nil {
			t.Fatalf("read process counters: %v %v %v", err, err1, err2)
		}
		line, _, _ := strings.Cut(string(b), "\n")
		if !strings.HasPrefix(line, "rchar: ") {
			t.Fatal("missing process logical read count")
		}
		read, err := strconv.ParseUint(strings.TrimSpace(strings.TrimPrefix(line, "rchar: ")), 10, 64)
		if err != nil {
			t.Fatal(err)
		}
		return terminalPerfCounters{cpu: float64(user+kernel) / ticks, read: read}
	}
}
