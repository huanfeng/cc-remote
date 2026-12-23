// Package asr transcribes speech on the host with sherpa-onnx models.
//
// Recognition runs in a companion process (the hidden `asr-worker`
// subcommand of this same binary) that loads sherpa-onnx's C library with
// purego, so the host stays a CGO-free build and no recognition server ever
// listens on a network port: host and worker talk over stdin/stdout.
// The library and the models are downloaded on demand into the data
// directory (install.go) and verified against the sizes and SHA-256 sums
// pinned here.
package asr

import (
	"path/filepath"
	"runtime"
	"strings"
)

// Tier names a recognition quality level the user picks.
type Tier string

const (
	// Accurate is Qwen3-ASR 0.6B with hotwords: best on Chinese mixed with
	// English technical terms, about 1.5–2 s for a short sentence.
	Accurate Tier = "accurate"
	// Light is SenseVoice Small: about 0.2 s, but English words come out
	// misspelled more often.
	Light Tier = "light"
)

// Tiers lists every tier in display order.
var Tiers = []Tier{Accurate, Light}

// ParseTier reports the tier a request names.
func ParseTier(s string) (Tier, bool) {
	for _, t := range Tiers {
		if string(t) == s {
			return t, true
		}
	}
	return "", false
}

// File is one model file, pinned by size and SHA-256.
type File struct {
	Path   string
	Size   int64
	SHA256 string
}

// Model is a set of files published in one Hugging Face repository at a
// fixed revision.
type Model struct {
	ID       string // directory name under models/
	Repo     string // Hugging Face repository
	Revision string // commit, so the content cannot change under the sums
	Files    []File
	// RAMMiB is the approximate resident memory while loaded (measured).
	RAMMiB int
}

// Size is the download size of every file.
func (m Model) Size() int64 {
	var n int64
	for _, f := range m.Files {
		n += f.Size
	}
	return n
}

var models = map[Tier]Model{
	Accurate: {
		ID:       "sherpa-onnx-qwen3-asr-0.6B-int8-2026-03-25",
		Repo:     "csukuangfj2/sherpa-onnx-qwen3-asr-0.6B-int8-2026-03-25",
		Revision: "68818b2313fe77bd06f6a7c5068ff3ef59d02b8a",
		RAMMiB:   1600,
		Files: []File{
			{"conv_frontend.onnx", 44148281, "d22dc4423e0940e49884e903d2ea2f7e5567c14fc1aed97e4e26d6b8f208ef9e"},
			{"encoder.int8.onnx", 182491662, "60748d3e6744a57c9c91e1b17424a6c2990567e8adceb0783940c03ed98fa9d9"},
			{"decoder.int8.onnx", 755914231, "4f6885be5959ae26af3089d38ee7972c5fafbeeb1cf8d5e76eab6d8b61ca5771"},
			{"tokenizer/merges.txt", 1671853, "8831e4f1a044471340f7c0a83d7bd71306a5b867e95fd870f74d0c5308a904d5"},
			{"tokenizer/tokenizer_config.json", 12487, "4942d005604266809309cabc9f4e9cb89ce855d59b14681fdc0e1cc62ea26c4c"},
			{"tokenizer/vocab.json", 2776833, "ca10d7e9fb3ed18575dd1e277a2579c16d108e32f27439684afa0e10b1440910"},
		},
	},
	Light: {
		ID:       "sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2025-09-09",
		Repo:     "csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2025-09-09",
		Revision: "355f4d4884d8afd08aef04b9007a8556d7b463b2",
		RAMMiB:   450,
		Files: []File{
			{"model.int8.onnx", 237115547, "12ca1a2ae7ecf3e0019ef2822307ee0b5cadc9196569e379b4c4026f8205276d"},
			{"tokens.txt", 315894, "f449eb28dc567533d7fa59be34e2abca8784f771850c78a47fb731a31429a1dc"},
		},
	},
}

// ModelOf returns the model of a tier.
func ModelOf(t Tier) Model { return models[t] }

// modelSources serve model files; the mirror is tried when the first fails.
var modelSources = []string{"https://huggingface.co", "https://hf-mirror.com"}

// RuntimeVersion is the pinned sherpa-onnx release.
const RuntimeVersion = "2.0.4"

// Runtime is the sherpa-onnx C library archive for one platform: only the
// shared libraries (the "-lib" package), with a static C runtime on Windows
// so no Visual C++ redistributable is needed.
type Runtime struct {
	Archive string // release asset name
	Size    int64
	SHA256  string
	Library string // the C API library file name inside lib/
}

var runtimes = map[string]Runtime{
	"windows/amd64": {"sherpa-onnx-v2.0.4-win-x64-shared-MT-Release-lib.tar.bz2", 8720908, "895a0160132486804490370626028fc97eac9c2fa3fcf6284b838ebbe4d15050", "sherpa-onnx-c-api.dll"},
	"windows/arm64": {"sherpa-onnx-v2.0.4-win-arm64-shared-MT-Release-lib.tar.bz2", 8283983, "e8da283ed187faa322fe2037822e1cb91f37a78d83e31adb1d1961b8ab52a528", "sherpa-onnx-c-api.dll"},
	"linux/amd64":   {"sherpa-onnx-v2.0.4-linux-x64-shared-lib.tar.bz2", 10803890, "aa6c181dc00285bb56ad0c9d7dcce77e536d44e265f96cb87da29cc8761ab242", "libsherpa-onnx-c-api.so"},
	"linux/arm64":   {"sherpa-onnx-v2.0.4-linux-aarch64-shared-cpu-lib.tar.bz2", 13572156, "1d2aa0aa974438cca101bb7cbf54995bf305ac0f6992d058f2b3fe29b5c2008c", "libsherpa-onnx-c-api.so"},
	"darwin/arm64":  {"sherpa-onnx-v2.0.4-osx-arm64-shared-lib.tar.bz2", 9616335, "9a4eed2cc5315d1de1edd5bba8c826605f1c2e319410c50c900f1b5df172751c", "libsherpa-onnx-c-api.dylib"},
	"darwin/amd64":  {"sherpa-onnx-v2.0.4-osx-x64-shared-lib.tar.bz2", 11005587, "eeec93f462987619adfa83799fecf81c7a919566909948f2bbfc241fba706397", "libsherpa-onnx-c-api.dylib"},
}

const runtimeSource = "https://github.com/k2-fsa/sherpa-onnx/releases/download/v" + RuntimeVersion + "/"

// RuntimeFor returns the library archive of this platform.
func RuntimeFor(goos, goarch string) (Runtime, bool) {
	r, ok := runtimes[goos+"/"+goarch]
	return r, ok
}

// Supported reports whether this platform has a library to download.
func Supported() bool {
	_, ok := RuntimeFor(runtime.GOOS, runtime.GOARCH)
	return ok
}

// Layout locates the downloaded files under root (<data dir>/asr).
type Layout struct{ Root string }

func (l Layout) RuntimeDir() string {
	return filepath.Join(l.Root, "runtime", "sherpa-onnx-"+RuntimeVersion+"-"+runtime.GOOS+"-"+runtime.GOARCH)
}

func (l Layout) ModelDir(t Tier) string { return filepath.Join(l.Root, "models", models[t].ID) }

// BuiltinHotwords bias the accurate tier towards terms developers say.
var BuiltinHotwords = strings.Join([]string{
	"Claude Code", "Codex", "CC Remote", "GitHub", "git", "commit", "rebase", "merge", "pull request", "branch",
	"README", "API", "JSON", "YAML", "TOML", "HTTP", "WebSocket", "OAuth", "token", "SQL", "CSS", "HTML",
	"React", "useEffect", "useState", "TypeScript", "JavaScript", "Node", "npm", "pnpm", "Vite", "Tailwind",
	"Go", "Rust", "Python", "Docker", "Linux", "macOS", "Windows", "shell", "PowerShell", "bash", "SSH",
	"MCP", "prompt", "diff", "bug", "debug", "TypeError", "lint", "build", "deploy",
}, ",")
