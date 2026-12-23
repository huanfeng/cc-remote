package asr

import (
	"encoding/json"
	"errors"
	"fmt"
	"path/filepath"
	"runtime"
	"unsafe"

	"github.com/ebitengine/purego"
)

// Streaming (online) recognition with a transducer such as X-ASR-zh-en:
// text grows chunk by chunk while audio arrives, instead of after a pause.
// The structs mirror SherpaOnnxOnlineRecognizerConfig in sherpa-onnx
// v2.0.4's c-api.h field for field, like sherpa.go does for the offline one.

type sherpaOnlineModelConfig struct {
	Transducer                   sherpaTransducer
	Paraformer                   struct{ Encoder, Decoder cstr }
	Zipformer2Ctc                sherpaSingle
	Tokens                       cstr
	NumThreads                   int32
	Provider                     cstr
	Debug                        int32
	ModelType, ModelingUnit      cstr
	BPEVocab, TokensBuf          cstr
	TokensBufSize                int32
	NemoCtc, ToneCtc, KaldiModel sherpaSingle
}

type sherpaOnlineRecognizerConfig struct {
	Feat                                          sherpaFeatureConfig
	Model                                         sherpaOnlineModelConfig
	DecodingMethod                                cstr
	MaxActivePaths                                int32
	EnableEndpoint                                int32
	Rule1Silence, Rule2Silence, Rule3MinUtterance float32
	HotwordsFile                                  cstr
	HotwordsScore                                 float32
	CtcFst                                        sherpaCtcFstDecoder
	RuleFsts, RuleFars                            cstr
	BlankPenalty                                  float32
	HotwordsBuf                                   cstr
	HotwordsBufSize                               int32
	HR                                            sherpaHomophoneReplacer
}

type onlineLib struct {
	version       func() string
	create        func(*sherpaOnlineRecognizerConfig) uintptr
	destroy       func(uintptr)
	createStream  func(uintptr) uintptr
	destroyStream func(uintptr)
	accept        func(uintptr, int32, *float32, int32)
	ready         func(uintptr, uintptr) int32
	decode        func(uintptr, uintptr)
	finished      func(uintptr)
	resultJSON    func(uintptr, uintptr) unsafe.Pointer
	freeJSON      func(unsafe.Pointer)
}

// OnlineModel is a loaded streaming transducer.
type OnlineModel struct {
	lib *onlineLib
	ptr uintptr
}

// OnlineFiles names a streaming transducer's files.
type OnlineFiles struct{ Encoder, Decoder, Joiner, Tokens string }

// OpenOnline loads a streaming transducer with the runtime library in libDir.
func OpenOnline(libDir, library string, files OnlineFiles, threads int) (m *OnlineModel, err error) {
	path, err := filepath.Abs(filepath.Join(libDir, library))
	if err != nil {
		return nil, err
	}
	h, err := openLibrary(path)
	if err != nil {
		return nil, err
	}
	l := &onlineLib{}
	defer func() {
		if r := recover(); r != nil {
			m, err = nil, fmt.Errorf("%s is not sherpa-onnx %s: %v", library, RuntimeVersion, r)
		}
	}()
	for sym, fn := range map[string]any{
		"SherpaOnnxGetVersionStr":                 &l.version,
		"SherpaOnnxCreateOnlineRecognizer":        &l.create,
		"SherpaOnnxDestroyOnlineRecognizer":       &l.destroy,
		"SherpaOnnxCreateOnlineStream":            &l.createStream,
		"SherpaOnnxDestroyOnlineStream":           &l.destroyStream,
		"SherpaOnnxOnlineStreamAcceptWaveform":    &l.accept,
		"SherpaOnnxIsOnlineStreamReady":           &l.ready,
		"SherpaOnnxDecodeOnlineStream":            &l.decode,
		"SherpaOnnxOnlineStreamInputFinished":     &l.finished,
		"SherpaOnnxGetOnlineStreamResultAsJson":   &l.resultJSON,
		"SherpaOnnxDestroyOnlineStreamResultJson": &l.freeJSON,
	} {
		purego.RegisterLibFunc(fn, h, sym)
	}
	if v := l.version(); v != RuntimeVersion {
		return nil, fmt.Errorf("%s is sherpa-onnx %s, want %s", library, v, RuntimeVersion)
	}
	var k cstrings
	c := &sherpaOnlineRecognizerConfig{Feat: sherpaFeatureConfig{16000, 80}, DecodingMethod: k.c("greedy_search"), MaxActivePaths: 4}
	c.Model.Transducer = sherpaTransducer{k.c(files.Encoder), k.c(files.Decoder), k.c(files.Joiner)}
	c.Model.Tokens = k.c(files.Tokens)
	c.Model.NumThreads = int32(threads)
	c.Model.Provider = k.c("cpu")
	c.Model.ModelType = k.c("zipformer2")
	ptr := l.create(c)
	runtime.KeepAlive(c)
	runtime.KeepAlive(k)
	if ptr == 0 {
		return nil, errors.New("sherpa-onnx could not load the streaming model")
	}
	return &OnlineModel{lib: l, ptr: ptr}, nil
}

// Close frees the model; its streams must be closed first.
func (m *OnlineModel) Close() { m.lib.destroy(m.ptr) }

// OnlineStream is one utterance being recognized. Not safe for concurrent use.
type OnlineStream struct {
	m   *OnlineModel
	ptr uintptr
}

// NewStream starts an utterance.
func (m *OnlineModel) NewStream() (*OnlineStream, error) {
	p := m.lib.createStream(m.ptr)
	if p == 0 {
		return nil, errors.New("sherpa-onnx could not create a stream")
	}
	return &OnlineStream{m, p}, nil
}

// Write adds 16 kHz samples and decodes what is ready; it returns the text so far.
func (s *OnlineStream) Write(pcm []int16) string {
	if len(pcm) > 0 {
		f := make([]float32, len(pcm))
		for i, v := range pcm {
			f[i] = float32(v) / 32768
		}
		s.m.lib.accept(s.ptr, SampleRate, &f[0], int32(len(f)))
		runtime.KeepAlive(f)
	}
	for s.m.lib.ready(s.m.ptr, s.ptr) != 0 {
		s.m.lib.decode(s.m.ptr, s.ptr)
	}
	return s.text()
}

// Finish flushes the last audio (with the tail padding the model needs) and returns the final text.
func (s *OnlineStream) Finish() string {
	s.Write(make([]int16, SampleRate*66/100))
	s.m.lib.finished(s.ptr)
	return s.Write(nil)
}

// Close frees the stream.
func (s *OnlineStream) Close() { s.m.lib.destroyStream(s.ptr) }

func (s *OnlineStream) text() string {
	j := s.m.lib.resultJSON(s.m.ptr, s.ptr)
	if j == nil {
		return ""
	}
	raw := goString(j)
	s.m.lib.freeJSON(j)
	var res struct {
		Text string `json:"text"`
	}
	_ = json.Unmarshal([]byte(raw), &res)
	return res.Text
}
