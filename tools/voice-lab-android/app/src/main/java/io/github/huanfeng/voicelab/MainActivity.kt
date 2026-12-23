package io.github.huanfeng.voicelab

import android.Manifest
import android.app.Activity
import android.app.AlertDialog
import android.content.ClipData
import android.content.ClipboardManager
import android.content.pm.PackageManager
import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.media.AudioAttributes
import android.media.AudioFormat
import android.media.AudioTrack
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.text.InputType
import android.util.Log
import android.view.Gravity
import android.view.View
import android.view.WindowManager
import android.net.wifi.WifiManager
import android.widget.Button
import android.widget.CheckBox
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.ProgressBar
import android.widget.RadioButton
import android.widget.RadioGroup
import android.widget.ScrollView
import android.widget.TextView
import android.widget.Toast
import java.io.File
import java.util.Locale
import java.util.concurrent.Executors

class MainActivity : Activity() {
    private val ui = Handler(Looper.getMainLooper())
    private val io = Executors.newSingleThreadExecutor()
    private lateinit var downloader: Downloader
    private lateinit var engine: Engine
    private val prefs by lazy { getSharedPreferences("lab", MODE_PRIVATE) }

    private val rows = HashMap<Tier, ModelRow>()
    private var downloading: Pair<Tier, Downloader.Progress>? = null

    private lateinit var modeGroup: RadioGroup
    private lateinit var recordBtn: Button
    private lateinit var cancelBtn: Button
    private lateinit var meter: ProgressBar
    private lateinit var timer: TextView
    private lateinit var results: LinearLayout
    private lateinit var hotwordsEdit: EditText

    private var recorder: Recorder? = null
    private var recordStart = 0L
    private val tick = object : Runnable {
        override fun run() {
            if (recorder?.active != true) return
            val s = (System.currentTimeMillis() - recordStart) / 1000
            timer.text = String.format(Locale.ROOT, "%d:%02d / 2:00", s / 60, s % 60)
            ui.postDelayed(this, 250)
        }
    }

    private val dp get() = resources.displayMetrics.density
    private fun px(v: Int) = (v * dp).toInt()

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        downloader = Downloader(File(filesDir, "asr"))
        engine = Engine(downloader).apply {
            threads = prefs.getInt("threads", threads)
            idleMinutes = prefs.getInt("idle", 10)
            hotwords = { combinedHotwords() }
        }
        setContentView(build())
        refresh()
        ui.post(object : Runnable {
            override fun run() {
                refresh(); ui.postDelayed(this, 1000)
            }
        })
    }

    override fun onDestroy() {
        recorder?.stop()
        Tier.entries.forEach { engine.release(it) }
        super.onDestroy()
    }

    private fun combinedHotwords(): String {
        val custom = prefs.getString("hotwords", "")!!.split(',', '，', '\n').map { it.trim() }.filter { it.isNotEmpty() }
        return (custom + Catalog.builtinHotwords.split(',')).distinct().joinToString(",")
    }

    // ---------- layout ----------

    private inner class ModelRow(val tier: Tier) {
        val status = TextView(this@MainActivity)
        val progress = ProgressBar(this@MainActivity, null, android.R.attr.progressBarStyleHorizontal).apply { max = 1000; visibility = View.GONE }
        val download = Button(this@MainActivity)
        val delete = Button(this@MainActivity).apply { text = "删除" }
        val release = Button(this@MainActivity).apply { text = "释放内存" }
    }

    private fun build(): View {
        val root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(px(16), px(16), px(16), px(32))
        }
        root.addView(title("语音识别测试（手机本机）", 20f))
        root.addView(note("模型下载后在手机上离线识别，不需要电脑。识别结果只用于对比效果。"))

        root.addView(title("模型", 16f))
        for (t in Tier.entries) {
            val r = ModelRow(t)
            rows[t] = r
            val box = card()
            box.addView(TextView(this).apply { text = t.label; setTypeface(typeface, Typeface.BOLD) })
            box.addView(r.status)
            box.addView(r.progress)
            val btns = LinearLayout(this)
            listOf(r.download, r.delete, r.release).forEach { btns.addView(it, LinearLayout.LayoutParams(0, -2, 1f)) }
            box.addView(btns)
            r.download.setOnClickListener { onDownload(t) }
            r.delete.setOnClickListener {
                AlertDialog.Builder(this).setMessage("删除${t.short}档模型？").setNegativeButton("取消", null)
                    .setPositiveButton("删除") { _, _ ->
                        engine.release(t)
                        io.execute { downloader.remove(t); ui.post { refresh() } }
                    }.show()
            }
            r.release.setOnClickListener { engine.release(t) }
            root.addView(box)
        }

        root.addView(title("录音", 16f))
        modeGroup = RadioGroup(this).apply { orientation = RadioGroup.HORIZONTAL }
        listOf("精准" to 1, "轻量" to 2, "两档对比" to 3).forEach { (label, id) ->
            modeGroup.addView(RadioButton(this).apply { text = label; this.id = id })
        }
        modeGroup.check(prefs.getInt("mode", 3))
        modeGroup.setOnCheckedChangeListener { _, id -> prefs.edit().putInt("mode", id).apply() }
        root.addView(modeGroup)

        recordBtn = Button(this).apply {
            textSize = 20f
            setOnClickListener { toggleRecord() }
        }
        root.addView(recordBtn, LinearLayout.LayoutParams(-1, px(96)).apply { topMargin = px(8) })
        meter = ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal).apply { max = 100 }
        root.addView(meter)
        val line = LinearLayout(this).apply { gravity = Gravity.CENTER_VERTICAL }
        timer = TextView(this).apply { text = "点一下开始，再点一下结束（最长 2 分钟）" }
        cancelBtn = Button(this).apply { text = "取消"; visibility = View.GONE; setOnClickListener { cancelRecord() } }
        line.addView(timer, LinearLayout.LayoutParams(0, -2, 1f))
        line.addView(cancelBtn)
        root.addView(line)
        setRecording(false)

        root.addView(title("结果", 16f))
        results = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
        root.addView(results)

        root.addView(title("设置", 16f))
        root.addView(note("自定义热词（逗号或换行分隔），只对精准档生效，也用于纠正轻量档的英文大小写。内置：${Catalog.builtinHotwords}"))
        hotwordsEdit = EditText(this).apply {
            setText(prefs.getString("hotwords", ""))
            minLines = 2
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_FLAG_MULTI_LINE
        }
        root.addView(hotwordsEdit)
        val threadsEdit = numberField("线程数", engine.threads)
        val idleEdit = numberField("空闲多少分钟后释放内存", engine.idleMinutes)
        root.addView(threadsEdit.first)
        root.addView(idleEdit.first)
        val cleanBox = CheckBox(this).apply {
            text = "识别后自动做规则清理（去语气词、口吃重复，统一标点和术语写法，中英文间加空格）"
            isChecked = prefs.getBoolean("clean", true)
        }
        root.addView(cleanBox)
        root.addView(title("AI 润色（可选）", 14f))
        root.addView(note("OpenAI 兼容的 chat/completions 接口。例：智谱 https://open.bigmodel.cn/api/paas/v4 + glm-4-flash；DeepSeek https://api.deepseek.com + deepseek-chat。只发送识别出的文字，不发送录音。"))
        val baseEdit = textField("接口地址", prefs.getString("llmBase", "")!!, false)
        val modelEdit = textField("模型", prefs.getString("llmModel", "")!!, false)
        val keyEdit = textField("API Key", prefs.getString("llmKey", "")!!, true)
        listOf(baseEdit, modelEdit, keyEdit).forEach { root.addView(it) }
        root.addView(Button(this).apply {
            text = "保存设置"
            setOnClickListener {
                val threads = threadsEdit.second.text.toString().toIntOrNull()?.coerceIn(1, 8) ?: engine.threads
                val idle = idleEdit.second.text.toString().toIntOrNull()?.coerceIn(1, 120) ?: engine.idleMinutes
                val words = hotwordsEdit.text.toString().take(2000)
                val reload = threads != engine.threads || words != prefs.getString("hotwords", "")
                prefs.edit().putString("hotwords", words).putInt("threads", threads).putInt("idle", idle)
                    .putBoolean("clean", cleanBox.isChecked)
                    .putString("llmBase", baseEdit.text.toString().trim())
                    .putString("llmModel", modelEdit.text.toString().trim())
                    .putString("llmKey", keyEdit.text.toString().trim())
                    .apply()
                engine.threads = threads
                engine.idleMinutes = idle
                // Hotwords and threads are fixed when a model loads.
                if (reload) Tier.entries.forEach { engine.release(it) }
                toast("已保存")
            }
        })
        root.addView(note("设备：${android.os.Build.MODEL} · ${Runtime.getRuntime().availableProcessors()} 核"))

        return ScrollView(this).apply { addView(root) }
    }

    private fun title(s: String, size: Float) = TextView(this).apply {
        text = s; textSize = size; setTypeface(typeface, Typeface.BOLD)
        setPadding(0, px(16), 0, px(4))
    }

    private fun note(s: String) = TextView(this).apply { text = s; alpha = 0.7f; textSize = 13f }

    private fun card() = LinearLayout(this).apply {
        orientation = LinearLayout.VERTICAL
        setPadding(px(12), px(10), px(12), px(10))
        background = GradientDrawable().apply { cornerRadius = 12 * dp; setStroke(px(1), Color.GRAY) }
        layoutParams = LinearLayout.LayoutParams(-1, -2).apply { bottomMargin = px(8) }
    }

    private fun numberField(label: String, value: Int): Pair<View, EditText> {
        val row = LinearLayout(this).apply { gravity = Gravity.CENTER_VERTICAL }
        val edit = EditText(this).apply { setText(value.toString()); inputType = InputType.TYPE_CLASS_NUMBER }
        row.addView(TextView(this).apply { text = label }, LinearLayout.LayoutParams(0, -2, 1f))
        row.addView(edit, LinearLayout.LayoutParams(px(80), -2))
        return row to edit
    }

    private fun textField(hint: String, value: String, secret: Boolean) = EditText(this).apply {
        this.hint = hint
        setText(value)
        isSingleLine = true
        inputType = InputType.TYPE_CLASS_TEXT or if (secret) InputType.TYPE_TEXT_VARIATION_PASSWORD else InputType.TYPE_TEXT_VARIATION_URI
    }

    private fun toast(s: String) = Toast.makeText(this, s, Toast.LENGTH_SHORT).show()

    // ---------- models ----------

    private fun mb(b: Long) = String.format(Locale.ROOT, "%.0f MB", b / 1048576.0)

    private fun refresh() {
        for ((t, r) in rows) {
            val m = Catalog.models.getValue(t)
            val installed = downloader.installed(t)
            val d = downloading?.takeIf { it.first == t }
            val state = when (engine.state(t)) {
                Engine.State.STOPPED -> "未加载"
                Engine.State.LOADING -> "加载中…"
                Engine.State.READY -> "已加载" + (engine.lastLoadMs[t]?.let { "（加载用时 ${it / 1000.0} 秒）" } ?: "")
            }
            r.status.text = when {
                d != null -> {
                    val done = d.second.done.get(); val total = d.second.total.get().coerceAtLeast(1)
                    "下载中 ${mb(done)} / ${mb(total)}"
                }
                installed -> "已安装 · ${mb(m.size)} · 约占内存 ${m.ramMiB} MB · $state"
                else -> "未安装 · 需下载 ${mb(downloader.need(t))} · 约占内存 ${m.ramMiB} MB"
            }
            r.progress.visibility = if (d != null) View.VISIBLE else View.GONE
            if (d != null) r.progress.progress = (d.second.done.get() * 1000 / d.second.total.get().coerceAtLeast(1)).toInt()
            r.download.visibility = if (installed) View.GONE else View.VISIBLE
            r.download.text = if (d != null) "取消下载" else "下载"
            r.download.isEnabled = d != null || downloading == null
            r.delete.visibility = if (installed && d == null) View.VISIBLE else View.GONE
            r.release.visibility = if (installed && engine.state(t) == Engine.State.READY) View.VISIBLE else View.GONE
        }
    }

    private fun onDownload(t: Tier) {
        downloading?.let {
            if (it.first == t) it.second.cancelled.set(true)
            return
        }
        val m = Catalog.models.getValue(t)
        AlertDialog.Builder(this)
            .setTitle("下载${t.short}档模型")
            .setMessage("${t.label}\n需要下载 ${mb(downloader.need(t))}（中断后可续传），识别时约占内存 ${m.ramMiB} MB。\n建议连 Wi-Fi。下载期间请保持本页在前台。")
            .setNegativeButton("取消", null)
            .setPositiveButton("下载") { _, _ -> startDownload(t) }
            .show()
    }

    private fun startDownload(t: Tier) {
        val p = Downloader.Progress()
        downloading = t to p
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        // Keep Wi-Fi from dropping into power save mid-download.
        @Suppress("DEPRECATION")
        val wifi = (applicationContext.getSystemService(WIFI_SERVICE) as WifiManager)
            .createWifiLock(WifiManager.WIFI_MODE_FULL_LOW_LATENCY, "voicelab:download").apply { setReferenceCounted(false); acquire() }
        refresh()
        io.execute {
            val err = runCatching { downloader.install(t, p) }.exceptionOrNull()
            ui.post {
                wifi.release()
                downloading = null
                window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
                refresh()
                when {
                    err == null -> toast("${t.short}档模型已就绪")
                    p.cancelled.get() -> toast("已取消，下次会接着下载")
                    else -> {
                        Log.w(TAG, "download", err)
                        AlertDialog.Builder(this).setTitle("下载失败").setMessage(err.message).setPositiveButton("好", null).show()
                    }
                }
            }
        }
    }

    // ---------- recording ----------

    private fun selectedTiers(): List<Tier> = when (modeGroup.checkedRadioButtonId) {
        1 -> listOf(Tier.ACCURATE)
        2 -> listOf(Tier.LIGHT)
        else -> listOf(Tier.LIGHT, Tier.ACCURATE) // the fast one first
    }

    private fun setRecording(on: Boolean) {
        recordBtn.text = if (on) "● 录音中，点一下结束" else "🎤 点一下开始录音"
        cancelBtn.visibility = if (on) View.VISIBLE else View.GONE
        modeGroup.isEnabled = !on
        if (!on) meter.progress = 0
        if (on) window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        else if (downloading == null) window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
    }

    private fun toggleRecord() {
        if (recorder?.active == true) {
            finishRecord(); return
        }
        val tiers = selectedTiers().filter { downloader.installed(it) }
        if (tiers.isEmpty()) {
            toast("请先下载所选档位的模型"); return
        }
        if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(arrayOf(Manifest.permission.RECORD_AUDIO), 1); return
        }
        val r = Recorder(120, onLevel = { lv ->
            ui.post { meter.progress = (Math.min(1f, lv * 6) * 100).toInt() }
        }, onLimit = { ui.post { if (recorder != null) finishRecord() } })
        try {
            r.start()
        } catch (e: Exception) {
            toast(e.message ?: "无法录音"); return
        }
        recorder = r
        recordStart = System.currentTimeMillis()
        setRecording(true)
        ui.post(tick)
        // Load the models while the user is still talking.
        tiers.forEach { engine.warm(it) }
    }

    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, grantResults: IntArray) {
        if (grantResults.firstOrNull() == PackageManager.PERMISSION_GRANTED) toggleRecord()
        else toast("需要麦克风权限才能录音")
    }

    private fun cancelRecord() {
        recorder?.stop()
        recorder = null
        setRecording(false)
        timer.text = "已取消"
    }

    private fun finishRecord() {
        val pcm = recorder?.stop() ?: return
        recorder = null
        setRecording(false)
        if (pcm.size < SAMPLE_RATE * 3 / 10) {
            timer.text = "录音太短"; return
        }
        val audioSec = pcm.size / SAMPLE_RATE.toDouble()
        timer.text = String.format(Locale.ROOT, "录音 %.1f 秒，识别中…", audioSec)
        val tiers = selectedTiers().filter { downloader.installed(it) }
        addResult(pcm, audioSec, tiers)
    }

    private fun addResult(pcm: ShortArray, audioSec: Double, tiers: List<Tier>) {
        val box = card()
        box.addView(LinearLayout(this).apply {
            gravity = Gravity.CENTER_VERTICAL
            addView(TextView(this@MainActivity).apply {
                text = String.format(Locale.ROOT, "%tT · 录音 %.1f 秒", System.currentTimeMillis(), audioSec)
                alpha = 0.7f
            }, LinearLayout.LayoutParams(0, -2, 1f))
            addView(Button(this@MainActivity).apply { text = "回放"; setOnClickListener { play(pcm) } })
        })
        results.addView(box, 0)
        for (t in tiers) {
            val head = TextView(this).apply { text = "${t.short}：识别中…"; setTypeface(typeface, Typeface.BOLD) }
            val body = TextView(this).apply {
                textSize = 17f
                setTextIsSelectable(true)
                setPadding(0, px(2), 0, px(8))
            }
            val raw = TextView(this).apply { alpha = 0.55f; textSize = 13f; visibility = View.GONE; setTextIsSelectable(true) }
            val aiBtn = Button(this).apply { text = "AI 润色"; visibility = View.GONE }
            val aiText = TextView(this).apply { textSize = 17f; visibility = View.GONE; setPadding(0, px(2), 0, px(8)) }
            box.addView(head)
            box.addView(body)
            box.addView(raw)
            box.addView(aiBtn, LinearLayout.LayoutParams(-2, -2))
            box.addView(aiText)
            val future = engine.transcribe(t, pcm)
            io.execute {
                val res = runCatching { future.get() }
                ui.post {
                    res.onSuccess { r ->
                        val total = r.waitedMs + r.decodeMs
                        head.text = String.format(Locale.ROOT, "%s · 识别 %.2f 秒%s", t.short, r.decodeMs / 1000.0,
                            if (r.loaded) String.format(Locale.ROOT, "（含等待加载，共 %.1f 秒）", total / 1000.0) else "")
                        val cleaned = if (prefs.getBoolean("clean", true)) Polish.clean(r.text, combinedHotwords()) else r.text
                        body.text = cleaned.ifEmpty { "（没有识别出内容）" }
                        copyOnLongClick(body, cleaned)
                        if (cleaned != r.text) {
                            raw.text = "原文：${r.text}"
                            raw.visibility = View.VISIBLE
                        }
                        if (cleaned.isNotEmpty()) {
                            aiBtn.visibility = View.VISIBLE
                            aiBtn.setOnClickListener { runLlm(cleaned, aiBtn, aiText) }
                        }
                        Log.i(TAG, "${t.name} audio=${audioSec}s decode=${r.decodeMs}ms waited=${r.waitedMs}ms text=${r.text} cleaned=$cleaned")
                    }.onFailure { e ->
                        val cause = e.cause ?: e
                        Log.w(TAG, "transcribe ${t.name}", cause)
                        head.text = "${t.short}：识别失败"
                        body.text = cause.toString()
                    }
                    timer.text = "点一下开始，再点一下结束（最长 2 分钟）"
                    refresh()
                }
            }
        }
    }

    private fun copyOnLongClick(v: TextView, text: String) = v.setOnLongClickListener {
        (getSystemService(CLIPBOARD_SERVICE) as ClipboardManager).setPrimaryClip(ClipData.newPlainText("asr", text))
        toast("已复制"); true
    }

    private fun llmConfig() = Polish.LlmConfig(
        prefs.getString("llmBase", "")!!, prefs.getString("llmModel", "")!!, prefs.getString("llmKey", "")!!,
    )

    private fun runLlm(text: String, btn: Button, out: TextView) {
        val cfg = llmConfig()
        if (!cfg.ready) {
            toast("请先在设置里填写 AI 润色的接口地址、模型和 API Key"); return
        }
        btn.isEnabled = false
        btn.text = "润色中…"
        val start = System.nanoTime()
        io.execute {
            val res = runCatching { Polish.llm(cfg, text, combinedHotwords()) }
            val ms = (System.nanoTime() - start) / 1_000_000
            ui.post {
                btn.isEnabled = true
                btn.text = "重新润色"
                out.visibility = View.VISIBLE
                res.onSuccess {
                    out.text = String.format(Locale.ROOT, "AI（%.1f 秒）：%s", ms / 1000.0, it)
                    copyOnLongClick(out, it)
                    Log.i(TAG, "llm ${ms}ms in=$text out=$it")
                }.onFailure {
                    Log.w(TAG, "llm", it)
                    out.text = "AI 润色失败：${it.message ?: it}"
                }
            }
        }
    }

    private var track: AudioTrack? = null

    private fun play(pcm: ShortArray) {
        track?.run { runCatching { stop() }; release() }
        val t = AudioTrack.Builder()
            .setAudioAttributes(AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_MEDIA).build())
            .setAudioFormat(AudioFormat.Builder().setSampleRate(SAMPLE_RATE).setEncoding(AudioFormat.ENCODING_PCM_16BIT).setChannelMask(AudioFormat.CHANNEL_OUT_MONO).build())
            .setTransferMode(AudioTrack.MODE_STATIC)
            .setBufferSizeInBytes(pcm.size * 2)
            .build()
        t.write(pcm, 0, pcm.size)
        t.play()
        track = t
    }

    companion object {
        const val TAG = "VoiceLab"
    }
}
