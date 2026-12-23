package io.github.huanfeng.voicelab

import android.os.Handler
import android.os.Looper
import com.k2fsa.sherpa.onnx.FeatureConfig
import com.k2fsa.sherpa.onnx.OfflineModelConfig
import com.k2fsa.sherpa.onnx.OfflineQwen3AsrModelConfig
import com.k2fsa.sherpa.onnx.OfflineRecognizer
import com.k2fsa.sherpa.onnx.OfflineRecognizerConfig
import com.k2fsa.sherpa.onnx.OfflineSenseVoiceModelConfig
import java.io.File
import java.util.concurrent.Executors
import java.util.concurrent.Future

const val SAMPLE_RATE = 16000

/**
 * Loads one recognizer per tier on demand and runs every decode on a single
 * background thread (one model decodes one stream at a time, and two tiers in
 * parallel would only share the CPU). Mirrors internal/asr/manager.go.
 */
class Engine(private val downloader: Downloader) {
    enum class State { STOPPED, LOADING, READY }

    var threads = minOf(4, maxOf(1, Runtime.getRuntime().availableProcessors() / 2))
    var idleMinutes = 10
    var hotwords: () -> String = { Catalog.builtinHotwords }

    private val executor = Executors.newSingleThreadExecutor { Thread(it, "asr").apply { priority = Thread.MAX_PRIORITY } }
    private val main = Handler(Looper.getMainLooper())
    private val recognizers = HashMap<Tier, OfflineRecognizer>()
    private val states = HashMap<Tier, State>()
    private val idleTasks = HashMap<Tier, Runnable>()
    @Volatile var lastLoadMs = HashMap<Tier, Long>()

    @Synchronized fun state(t: Tier) = states[t] ?: State.STOPPED

    @Synchronized private fun setState(t: Tier, s: State) {
        states[t] = s
    }

    /** Starts loading a tier without waiting (call when recording starts). */
    fun warm(t: Tier) {
        if (!downloader.installed(t) || state(t) != State.STOPPED) return
        setState(t, State.LOADING)
        executor.execute { runCatching { recognizer(t) } }
    }

    data class Result(val text: String, val decodeMs: Long, val waitedMs: Long, val loaded: Boolean)

    /** Recognizes 16 kHz samples; long recordings are cut at pauses. */
    fun transcribe(t: Tier, pcm: ShortArray): Future<Result> {
        val queued = System.nanoTime()
        val wasReady = state(t) == State.READY
        return executor.submit<Result> {
            cancelIdle(t)
            try {
                val waited = (System.nanoTime() - queued) / 1_000_000
                val r = recognizer(t)
                val start = System.nanoTime()
                val parts = split(pcm).map { seg ->
                    val samples = FloatArray(seg.size) { seg[it] / 32768f }
                    val s = r.createStream()
                    try {
                        s.acceptWaveform(samples, SAMPLE_RATE)
                        r.decode(s)
                        r.getResult(s).text.trim()
                    } finally {
                        s.release()
                    }
                }
                var text = join(parts)
                if (t == Tier.LIGHT) text = fixCase(text, hotwords())
                Result(text, (System.nanoTime() - start) / 1_000_000, waited, !wasReady)
            } finally {
                scheduleIdle(t)
            }
        }
    }

    /** Frees a tier's memory now (or on the next idle tick). */
    fun release(t: Tier) {
        executor.execute {
            cancelIdle(t)
            synchronized(this) { recognizers.remove(t) }?.release()
            setState(t, State.STOPPED)
        }
    }

    private fun recognizer(t: Tier): OfflineRecognizer {
        synchronized(this) { recognizers[t] }?.let { return it }
        setState(t, State.LOADING)
        val start = System.nanoTime()
        try {
            val dir = downloader.modelDir(t)
            val model = OfflineModelConfig(numThreads = threads, provider = "cpu")
            var feat = FeatureConfig(sampleRate = SAMPLE_RATE, featureDim = 80)
            when (t) {
                Tier.ACCURATE -> {
                    feat = FeatureConfig(sampleRate = SAMPLE_RATE, featureDim = 128)
                    model.qwen3Asr = OfflineQwen3AsrModelConfig(
                        convFrontend = File(dir, "conv_frontend.onnx").path,
                        encoder = File(dir, "encoder.int8.onnx").path,
                        decoder = File(dir, "decoder.int8.onnx").path,
                        tokenizer = File(dir, "tokenizer").path,
                        hotwords = hotwords(),
                    )
                }
                Tier.LIGHT -> {
                    model.senseVoice = OfflineSenseVoiceModelConfig(model = File(dir, "model.int8.onnx").path, language = "auto")
                    model.tokens = File(dir, "tokens.txt").path
                }
            }
            val r = OfflineRecognizer(null, OfflineRecognizerConfig(featConfig = feat, modelConfig = model))
            synchronized(this) { recognizers[t] = r }
            lastLoadMs[t] = (System.nanoTime() - start) / 1_000_000
            setState(t, State.READY)
            scheduleIdle(t)
            return r
        } catch (e: Throwable) {
            setState(t, State.STOPPED)
            throw e
        }
    }

    private fun scheduleIdle(t: Tier) {
        cancelIdle(t)
        val task = Runnable { release(t) }
        synchronized(this) { idleTasks[t] = task }
        main.postDelayed(task, idleMinutes * 60_000L)
    }

    private fun cancelIdle(t: Tier) {
        synchronized(this) { idleTasks.remove(t) }?.let { main.removeCallbacks(it) }
    }

    companion object {
        private const val MAX_SEGMENT = 25 * SAMPLE_RATE
        private const val MIN_SEGMENT = 12 * SAMPLE_RATE
        private const val WINDOW = SAMPLE_RATE * 3 / 10

        /** Cuts at the quietest 300 ms between 12 s and 25 s, repeatedly. */
        fun split(pcm: ShortArray): List<ShortArray> {
            val out = ArrayList<ShortArray>()
            var from = 0
            while (pcm.size - from > MAX_SEGMENT) {
                var best = -1.0
                var cut = from + MAX_SEGMENT
                var start = from + MIN_SEGMENT
                while (start + WINDOW <= from + MAX_SEGMENT) {
                    var e = 0.0
                    for (i in start until start + WINDOW) e += pcm[i].toDouble() * pcm[i]
                    if (best < 0 || e < best) {
                        best = e; cut = start + WINDOW / 2
                    }
                    start += WINDOW / 3
                }
                out.add(pcm.copyOfRange(from, cut))
                from = cut
            }
            if (from < pcm.size) out.add(pcm.copyOfRange(from, pcm.size))
            return out
        }

        private fun isWord(c: Char) = c.code < 128 && c.isLetterOrDigit()

        fun join(parts: List<String>): String {
            val b = StringBuilder()
            for (p in parts.map { it.trim() }.filter { it.isNotEmpty() }) {
                if (b.isNotEmpty() && isWord(b.last()) && isWord(p.first())) b.append(' ')
                b.append(p)
            }
            return b.toString()
        }

        /** SenseVoice writes English in capitals: use the hotword's spelling, else lower case. */
        fun fixCase(text: String, hotwords: String): String {
            val known = HashMap<String, String>()
            hotwords.split(',').flatMap { it.trim().split(' ') }.filter { it.isNotEmpty() }.forEach { known[it.lowercase()] = it }
            return Regex("[A-Za-z]+").replace(text) { m ->
                val w = m.value
                known[w.lowercase()] ?: if (w.uppercase() == w) w.lowercase() else w
            }
        }
    }
}
