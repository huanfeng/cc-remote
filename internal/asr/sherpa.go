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

// The structs below mirror sherpa-onnx v2.0.4's c-api.h field for field: the
// library reads the whole SherpaOnnxOfflineRecognizerConfig, so a missing or
// reordered field shifts every field after it. Go lays these out like C on
// the 64-bit platforms in the catalog (pointers, int32 and float32 only).
// Unused models stay zero (NULL strings, 0 numbers), which the library treats
// as "not configured". Update them together with RuntimeVersion.

type cstr = *byte

type sherpaFeatureConfig struct{ SampleRate, FeatureDim int32 }
type sherpaTransducer struct{ Encoder, Decoder, Joiner cstr }
type sherpaSingle struct{ Model cstr }
type sherpaWhisper struct {
	Encoder, Decoder, Language, Task                             cstr
	TailPaddings, EnableTokenTimestamps, EnableSegmentTimestamps int32
}
type sherpaCanary struct {
	Encoder, Decoder, SrcLang, TgtLang cstr
	UsePnc                             int32
}
type sherpaCohere struct {
	Encoder, Decoder, Language cstr
	UsePunct, UseItn           int32
}
type sherpaFireRed struct{ Encoder, Decoder cstr }
type sherpaMoonshine struct{ Preprocessor, Encoder, UncachedDecoder, CachedDecoder, MergedDecoder cstr }
type sherpaSenseVoice struct {
	Model, Language cstr
	UseItn          int32
}
type sherpaFunASRNano struct {
	EncoderAdaptor, LLM, Embedding, Tokenizer, SystemPrompt, UserPrompt cstr
	MaxNewTokens                                                        int32
	Temperature, TopP                                                   float32
	Seed                                                                int32
	Language                                                            cstr
	ITN                                                                 int32
	Hotwords                                                            cstr
}
type sherpaQwen3 struct {
	ConvFrontend, Encoder, Decoder, Tokenizer cstr
	MaxTotalLen, MaxNewTokens                 int32
	Temperature, TopP                         float32
	Seed                                      int32
	Hotwords                                  cstr
}
type sherpaModelConfig struct {
	Transducer                                  sherpaTransducer
	Paraformer, NemoCtc                         sherpaSingle
	Whisper                                     sherpaWhisper
	Tdnn                                        sherpaSingle
	Tokens                                      cstr
	NumThreads, Debug                           int32
	Provider, ModelType, ModelingUnit, BPEVocab cstr
	TeleSpeechCtc                               cstr
	SenseVoice                                  sherpaSenseVoice
	Moonshine                                   sherpaMoonshine
	FireRedASR                                  sherpaFireRed
	Dolphin, ZipformerCtc                       sherpaSingle
	Canary                                      sherpaCanary
	WenetCtc, Omnilingual, MedASR               sherpaSingle
	FunASRNano                                  sherpaFunASRNano
	FireRedASRCtc                               sherpaSingle
	Qwen3                                       sherpaQwen3
	Cohere                                      sherpaCohere
	W2vBertCtc                                  sherpaSingle
	Kaldi                                       sherpaSingle // SherpaOnnxKaldiModelConfig{model_dir}
}
type sherpaLMConfig struct {
	Model cstr
	Scale float32
}
type sherpaHomophoneReplacer struct{ DictDir, Lexicon, RuleFsts cstr }
type sherpaCtcFstDecoder struct {
	Graph     cstr
	MaxActive int32
}
type sherpaRecognizerConfig struct {
	Feat           sherpaFeatureConfig
	Model          sherpaModelConfig
	LM             sherpaLMConfig
	DecodingMethod cstr
	MaxActivePaths int32
	HotwordsFile   cstr
	HotwordsScore  float32
	RuleFsts       cstr
	RuleFars       cstr
	BlankPenalty   float32
	HR             sherpaHomophoneReplacer
	CtcFst         sherpaCtcFstDecoder
}

// cstrings keeps the C strings of one config alive until the library has
// copied them (it does during SherpaOnnxCreateOfflineRecognizer).
type cstrings [][]byte

func (k *cstrings) c(s string) cstr {
	if s == "" {
		return nil
	}
	b := append([]byte(s), 0)
	*k = append(*k, b)
	return &b[0]
}

func goString(p unsafe.Pointer) string {
	if p == nil {
		return ""
	}
	n := 0
	for *(*byte)(unsafe.Add(p, n)) != 0 {
		n++
	}
	return string(unsafe.Slice((*byte)(p), n))
}

type sherpaLib struct {
	version       func() string
	create        func(*sherpaRecognizerConfig) uintptr
	destroy       func(uintptr)
	createStream  func(uintptr) uintptr
	destroyStream func(uintptr)
	accept        func(uintptr, int32, *float32, int32)
	decode        func(uintptr, uintptr)
	resultJSON    func(uintptr) unsafe.Pointer
	freeJSON      func(unsafe.Pointer)
}

func loadSherpa(libDir, name string) (l *sherpaLib, err error) {
	path, err := filepath.Abs(filepath.Join(libDir, name))
	if err != nil {
		return nil, err
	}
	h, err := openLibrary(path)
	if err != nil {
		return nil, err
	}
	l = &sherpaLib{}
	// RegisterLibFunc panics on a missing symbol (a library of another version).
	defer func() {
		if r := recover(); r != nil {
			l, err = nil, fmt.Errorf("%s is not sherpa-onnx %s: %v", name, RuntimeVersion, r)
		}
	}()
	for sym, fn := range map[string]any{
		"SherpaOnnxGetVersionStr":                  &l.version,
		"SherpaOnnxCreateOfflineRecognizer":        &l.create,
		"SherpaOnnxDestroyOfflineRecognizer":       &l.destroy,
		"SherpaOnnxCreateOfflineStream":            &l.createStream,
		"SherpaOnnxDestroyOfflineStream":           &l.destroyStream,
		"SherpaOnnxAcceptWaveformOffline":          &l.accept,
		"SherpaOnnxDecodeOfflineStream":            &l.decode,
		"SherpaOnnxGetOfflineStreamResultAsJson":   &l.resultJSON,
		"SherpaOnnxDestroyOfflineStreamResultJson": &l.freeJSON,
	} {
		purego.RegisterLibFunc(fn, h, sym)
	}
	if v := l.version(); v != RuntimeVersion {
		return nil, fmt.Errorf("%s is sherpa-onnx %s, want %s", name, v, RuntimeVersion)
	}
	return l, nil
}

// recognizer is one loaded model.
type recognizer struct {
	lib *sherpaLib
	ptr uintptr
}

func newRecognizer(l *sherpaLib, cfg WorkerConfig) (*recognizer, error) {
	var k cstrings
	c := &sherpaRecognizerConfig{Feat: sherpaFeatureConfig{16000, 80}, DecodingMethod: k.c("greedy_search")}
	c.Model.NumThreads = int32(cfg.Threads)
	c.Model.Provider = k.c("cpu")
	dir := cfg.ModelDir
	switch cfg.Tier {
	case Accurate:
		c.Feat.FeatureDim = 128
		c.Model.Qwen3 = sherpaQwen3{
			ConvFrontend: k.c(filepath.Join(dir, "conv_frontend.onnx")),
			Encoder:      k.c(filepath.Join(dir, "encoder.int8.onnx")),
			Decoder:      k.c(filepath.Join(dir, "decoder.int8.onnx")),
			Tokenizer:    k.c(filepath.Join(dir, "tokenizer")),
			MaxTotalLen:  512, MaxNewTokens: 128, Temperature: 1e-6, TopP: 0.8, Seed: 42,
			Hotwords: k.c(cfg.Hotwords),
		}
	case Light:
		c.Model.SenseVoice = sherpaSenseVoice{Model: k.c(filepath.Join(dir, "model.int8.onnx")), Language: k.c("auto"), UseItn: 1}
		c.Model.Tokens = k.c(filepath.Join(dir, "tokens.txt"))
	default:
		return nil, errors.New("unknown tier " + string(cfg.Tier))
	}
	ptr := l.create(c)
	runtime.KeepAlive(c)
	runtime.KeepAlive(k)
	if ptr == 0 {
		return nil, errors.New("sherpa-onnx could not load the model (see the worker log)")
	}
	return &recognizer{lib: l, ptr: ptr}, nil
}

func (r *recognizer) transcribe(sampleRate int, samples []float32) (string, error) {
	if len(samples) == 0 {
		return "", nil
	}
	s := r.lib.createStream(r.ptr)
	if s == 0 {
		return "", errors.New("sherpa-onnx could not create a stream")
	}
	defer r.lib.destroyStream(s)
	r.lib.accept(s, int32(sampleRate), &samples[0], int32(len(samples)))
	runtime.KeepAlive(samples)
	r.lib.decode(r.ptr, s)
	j := r.lib.resultJSON(s)
	if j == nil {
		return "", errors.New("sherpa-onnx returned no result")
	}
	raw := goString(j)
	r.lib.freeJSON(j)
	var res struct {
		Text string `json:"text"`
	}
	if err := json.Unmarshal([]byte(raw), &res); err != nil {
		return "", err
	}
	return res.Text, nil
}

func (r *recognizer) close() { r.lib.destroy(r.ptr) }
