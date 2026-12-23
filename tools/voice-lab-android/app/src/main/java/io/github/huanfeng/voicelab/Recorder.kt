package io.github.huanfeng.voicelab

import android.annotation.SuppressLint
import android.media.AudioFormat
import android.media.AudioRecord
import android.media.MediaRecorder
import kotlin.math.sqrt

/** Records 16 kHz mono 16-bit audio on its own thread until stopped. */
class Recorder(private val maxSeconds: Int, private val onLevel: (Float) -> Unit, private val onLimit: () -> Unit) {
    private var record: AudioRecord? = null
    private var thread: Thread? = null
    @Volatile private var running = false
    private val chunks = ArrayList<ShortArray>()

    val active get() = running

    @SuppressLint("MissingPermission") // the activity asks before starting
    fun start() {
        val min = AudioRecord.getMinBufferSize(SAMPLE_RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT)
        // VOICE_RECOGNITION: no automatic gain tuned for calls, as speech engines expect.
        val r = AudioRecord(MediaRecorder.AudioSource.VOICE_RECOGNITION, SAMPLE_RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT, maxOf(min, SAMPLE_RATE))
        check(r.state == AudioRecord.STATE_INITIALIZED) { "无法打开麦克风" }
        synchronized(chunks) { chunks.clear() }
        record = r
        running = true
        r.startRecording()
        thread = Thread({
            val buf = ShortArray(SAMPLE_RATE / 10)
            var total = 0
            while (running) {
                val n = r.read(buf, 0, buf.size)
                if (n <= 0) continue
                synchronized(chunks) { chunks.add(buf.copyOf(n)) }
                total += n
                var s = 0.0
                for (i in 0 until n) s += buf[i].toDouble() * buf[i]
                onLevel((sqrt(s / n) / 32768).toFloat())
                if (total >= maxSeconds * SAMPLE_RATE) {
                    onLimit(); break
                }
            }
        }, "recorder").also { it.start() }
    }

    /** Stops and returns what was recorded. */
    fun stop(): ShortArray {
        running = false
        thread?.join(1000)
        record?.run { runCatching { stop() }; release() }
        record = null
        synchronized(chunks) {
            val out = ShortArray(chunks.sumOf { it.size })
            var o = 0
            for (c in chunks) {
                c.copyInto(out, o); o += c.size
            }
            chunks.clear()
            return out
        }
    }
}
