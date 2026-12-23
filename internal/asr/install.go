package asr

import (
	"archive/tar"
	"compress/bzip2"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"runtime"
	"strings"
	"sync/atomic"
	"time"

	"cc-remote/internal/i18n"
)

// completeMarker is written once every file of a directory is verified, so
// status checks need not hash a gigabyte.
const completeMarker = ".complete"

// Installed reports whether the library and a tier's model are downloaded.
func Installed(l Layout, t Tier) bool {
	return complete(l.RuntimeDir()) && complete(l.ModelDir(t))
}

// RuntimeInstalled reports whether the library is downloaded.
func RuntimeInstalled(l Layout) bool { return complete(l.RuntimeDir()) }

// ModelInstalled reports whether a tier's model is downloaded.
func ModelInstalled(l Layout, t Tier) bool { return complete(l.ModelDir(t)) }

func complete(dir string) bool {
	_, err := os.Stat(filepath.Join(dir, completeMarker))
	return err == nil
}

// Remove deletes a tier's model (the shared library stays).
func Remove(l Layout, t Tier) error { return os.RemoveAll(l.ModelDir(t)) }

// Progress counts downloaded bytes; safe to read while an install runs.
type Progress struct {
	Done, Total atomic.Int64
}

// Installer downloads the library and models.
type Installer struct {
	Layout Layout
	Client *http.Client
	// Sources override the model and library hosts (tests).
	ModelSources  []string
	RuntimeSource string
	GOOS, GOARCH  string
}

func (in *Installer) client() *http.Client {
	if in.Client != nil {
		return in.Client
	}
	return &http.Client{Transport: &http.Transport{
		Proxy:                 http.ProxyFromEnvironment,
		ResponseHeaderTimeout: 30 * time.Second,
		IdleConnTimeout:       30 * time.Second,
	}}
}

// Need is the number of bytes left to download for a tier.
func (in *Installer) Need(t Tier) int64 {
	var n int64
	if dir := in.Layout.RuntimeDir(); !complete(dir) {
		if rt, ok := RuntimeFor(in.goos(), in.goarch()); ok {
			n += rt.Size - partialSize(dir+".tar.bz2", File{Size: rt.Size})
		}
	}
	if !complete(in.Layout.ModelDir(t)) {
		for _, f := range models[t].Files {
			n += f.Size - partialSize(filepath.Join(in.Layout.ModelDir(t), filepath.FromSlash(f.Path)), f)
		}
	}
	return n
}

func (in *Installer) goos() string {
	if in.GOOS != "" {
		return in.GOOS
	}
	return runtime.GOOS
}

func (in *Installer) goarch() string {
	if in.GOARCH != "" {
		return in.GOARCH
	}
	return runtime.GOARCH
}

// partialSize counts what an earlier, interrupted download already has.
func partialSize(dst string, f File) int64 {
	if st, err := os.Stat(dst); err == nil && st.Size() == f.Size {
		return f.Size
	}
	if st, err := os.Stat(dst + ".part"); err == nil && st.Size() <= f.Size {
		return st.Size()
	}
	return 0
}

// Install downloads what a tier is missing, resuming earlier partial files.
func (in *Installer) Install(ctx context.Context, t Tier, p *Progress) error {
	rt, ok := RuntimeFor(in.goos(), in.goarch())
	if !ok {
		return i18n.Errorf("speech recognition is not available on %s/%s", "%s/%s 不支持语音识别", in.goos(), in.goarch())
	}
	p.Total.Store(in.Need(t))
	if err := in.installRuntime(ctx, rt, p); err != nil {
		return err
	}
	return in.installModel(ctx, t, p)
}

func (in *Installer) installRuntime(ctx context.Context, rt Runtime, p *Progress) error {
	dir := in.Layout.RuntimeDir()
	if complete(dir) {
		return nil
	}
	if err := os.MkdirAll(filepath.Dir(dir), 0o755); err != nil {
		return err
	}
	archive := dir + ".tar.bz2"
	src := in.RuntimeSource
	if src == "" {
		src = runtimeSource
	}
	f := File{Path: rt.Archive, Size: rt.Size, SHA256: rt.SHA256}
	if err := in.fetch(ctx, []string{src + rt.Archive}, archive, f, p); err != nil {
		return err
	}
	tmp := dir + ".tmp"
	_ = os.RemoveAll(tmp)
	if err := extractLibs(archive, tmp); err != nil {
		_ = os.RemoveAll(tmp)
		return i18n.Errorf("could not unpack the speech library: %v", "无法解压语音识别库：%v", err)
	}
	if _, err := os.Stat(filepath.Join(tmp, rt.Library)); err != nil {
		_ = os.RemoveAll(tmp)
		return i18n.Errorf("the speech library archive has no %s", "语音识别库压缩包里没有 %s", rt.Library)
	}
	if err := os.WriteFile(filepath.Join(tmp, completeMarker), nil, 0o644); err != nil {
		return err
	}
	_ = os.RemoveAll(dir)
	if err := os.Rename(tmp, dir); err != nil {
		return err
	}
	_ = os.Remove(archive)
	return nil
}

// extractLibs copies the shared libraries under lib/ of the archive into dir.
func extractLibs(archive, dir string) error {
	f, err := os.Open(archive)
	if err != nil {
		return err
	}
	defer f.Close()
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	tr := tar.NewReader(bzip2.NewReader(f))
	for {
		h, err := tr.Next()
		if errors.Is(err, io.EOF) {
			return nil
		}
		if err != nil {
			return err
		}
		name := path.Base(h.Name)
		if path.Base(path.Dir(h.Name)) != "lib" || !isSharedLib(name) {
			continue
		}
		switch h.Typeflag {
		case tar.TypeReg:
			out, err := os.OpenFile(filepath.Join(dir, name), os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o755)
			if err != nil {
				return err
			}
			_, err = io.Copy(out, tr)
			if cerr := out.Close(); err == nil {
				err = cerr
			}
			if err != nil {
				return err
			}
		case tar.TypeSymlink:
			// libonnxruntime.so.1 -> libonnxruntime.so: keep links within dir.
			if strings.Contains(h.Linkname, "/") {
				continue
			}
			_ = os.Symlink(h.Linkname, filepath.Join(dir, name))
		}
	}
}

func isSharedLib(name string) bool {
	return strings.HasSuffix(name, ".dll") || strings.HasSuffix(name, ".dylib") || strings.HasSuffix(name, ".so") || strings.Contains(name, ".so.")
}

func (in *Installer) installModel(ctx context.Context, t Tier, p *Progress) error {
	m := models[t]
	dir := in.Layout.ModelDir(t)
	if complete(dir) {
		return nil
	}
	sources := in.ModelSources
	if len(sources) == 0 {
		sources = modelSources
	}
	for _, f := range m.Files {
		var urls []string
		for _, s := range sources {
			urls = append(urls, s+"/"+m.Repo+"/resolve/"+m.Revision+"/"+f.Path)
		}
		if err := in.fetch(ctx, urls, filepath.Join(dir, filepath.FromSlash(f.Path)), f, p); err != nil {
			return err
		}
	}
	return os.WriteFile(filepath.Join(dir, completeMarker), nil, 0o644)
}

// fetch downloads one file to dst (via dst.part, resuming it), trying each
// URL in turn, and verifies its size and SHA-256.
func (in *Installer) fetch(ctx context.Context, urls []string, dst string, f File, p *Progress) error {
	if st, err := os.Stat(dst); err == nil && st.Size() == f.Size {
		if verify(dst, f.SHA256) == nil {
			return nil
		}
		_ = os.Remove(dst)
	}
	if err := os.MkdirAll(filepath.Dir(dst), 0o755); err != nil {
		return err
	}
	part := dst + ".part"
	var lastErr error
	for _, u := range urls {
		// A source gets another try as long as the last one moved the file
		// forward: big files on a flaky link may need many resumes, but a
		// source that keeps failing without progress is given up quickly.
		fails := 0
		for tries := 0; fails < maxStalls && tries < maxTries; tries++ {
			if err := ctx.Err(); err != nil {
				return err
			}
			before := fileSize(part)
			lastErr = in.download(ctx, u, part, f.Size, p)
			if lastErr == nil {
				break
			}
			if ctx.Err() != nil {
				return ctx.Err()
			}
			var status statusError
			if errors.As(lastErr, &status) && status.code >= 400 && status.code < 500 && status.code != http.StatusTooManyRequests {
				break // this source does not have it: try the next one
			}
			if fileSize(part) > before {
				fails = 0
			} else {
				fails++
			}
			select {
			case <-time.After(retryDelay(fails)):
			case <-ctx.Done():
				return ctx.Err()
			}
		}
		if lastErr == nil {
			break
		}
	}
	if lastErr != nil {
		return i18n.Errorf("could not download %s: %v", "无法下载 %s：%v", path.Base(f.Path), lastErr)
	}
	if err := verify(part, f.SHA256); err != nil {
		_ = os.Remove(part)
		return err
	}
	return os.Rename(part, dst)
}

const (
	maxStalls = 4   // failures in a row without progress before trying the next source
	maxTries  = 200 // per source, whatever the progress
)

// stallTimeout ends a download that receives nothing for this long, so a
// connection that hangs without closing is retried instead of waited on.
var stallTimeout = 30 * time.Second

var errStalled = errors.New("no data received for a while")

var retryDelay = func(fails int) time.Duration {
	return time.Duration(min(fails+1, 5)) * time.Second
}

func fileSize(name string) int64 {
	if st, err := os.Stat(name); err == nil {
		return st.Size()
	}
	return 0
}

type statusError struct{ code int }

func (e statusError) Error() string { return fmt.Sprintf("HTTP %d", e.code) }

// download appends the rest of url to part, starting where part ends.
func (in *Installer) download(ctx context.Context, url, part string, size int64, p *Progress) error {
	have := int64(0)
	if st, err := os.Stat(part); err == nil {
		have = st.Size()
	}
	if have > size {
		_ = os.Remove(part)
		have = 0
	}
	if have == size {
		return nil
	}
	reqCtx, cancel := context.WithCancel(ctx)
	defer cancel()
	stall := time.AfterFunc(stallTimeout, cancel)
	defer stall.Stop()
	stalled := func(err error) error {
		if ctx.Err() == nil && reqCtx.Err() != nil {
			return errStalled
		}
		return err
	}
	req, err := http.NewRequestWithContext(reqCtx, http.MethodGet, url, nil)
	if err != nil {
		return err
	}
	req.Header.Set("User-Agent", "cc-remote")
	if have > 0 {
		req.Header.Set("Range", fmt.Sprintf("bytes=%d-", have))
	}
	resp, err := in.client().Do(req)
	if err != nil {
		return stalled(err)
	}
	defer resp.Body.Close()
	flags := os.O_CREATE | os.O_WRONLY
	switch {
	case resp.StatusCode == http.StatusPartialContent && have > 0:
		flags |= os.O_APPEND
	case resp.StatusCode == http.StatusOK:
		// The server ignored the range: what Need left out comes again.
		p.Total.Add(have)
		have = 0
		flags |= os.O_TRUNC
	default:
		return statusError{resp.StatusCode}
	}
	out, err := os.OpenFile(part, flags, 0o644)
	if err != nil {
		return err
	}
	defer out.Close()
	// Done counts bytes received by this install; what an interrupted
	// attempt wrote stays in part, so the next attempt resumes after it.
	got := have
	buf := make([]byte, 256<<10)
	for {
		n, rerr := resp.Body.Read(buf)
		if n > 0 {
			stall.Reset(stallTimeout)
			if got+int64(n) > size {
				return errors.New("more data than expected")
			}
			if _, err := out.Write(buf[:n]); err != nil {
				return err
			}
			got += int64(n)
			p.Done.Add(int64(n))
		}
		if errors.Is(rerr, io.EOF) {
			break
		}
		if rerr != nil {
			return stalled(rerr)
		}
	}
	if got != size {
		return io.ErrUnexpectedEOF
	}
	return nil
}

func verify(file, want string) error {
	f, err := os.Open(file)
	if err != nil {
		return err
	}
	defer f.Close()
	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		return err
	}
	if got := hex.EncodeToString(h.Sum(nil)); !strings.EqualFold(got, want) {
		return i18n.Errorf("%s is damaged (checksum mismatch); download it again", "%s 已损坏（校验和不一致），请重新下载", filepath.Base(file))
	}
	return nil
}
