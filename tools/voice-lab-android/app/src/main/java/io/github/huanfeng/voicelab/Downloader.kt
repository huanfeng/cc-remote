package io.github.huanfeng.voicelab

import android.util.Log
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL
import java.security.MessageDigest
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong

/** Downloads models into root/models/<id>, resuming partial files and checking SHA-256. */
class Downloader(private val root: File) {
    fun modelDir(t: Tier): File = File(root, "models/" + Catalog.models.getValue(t).id)

    private fun marker(t: Tier) = File(modelDir(t), ".complete")

    fun installed(t: Tier) = marker(t).isFile

    fun remove(t: Tier) {
        modelDir(t).deleteRecursively()
    }

    /** Bytes left to download, counting what interrupted downloads already have. */
    fun need(t: Tier): Long {
        if (installed(t)) return 0
        return Catalog.models.getValue(t).files.sumOf { f ->
            val dst = File(modelDir(t), f.path)
            val part = File(dst.path + ".part")
            f.size - when {
                dst.length() == f.size -> f.size
                part.isFile && part.length() <= f.size -> part.length()
                else -> 0
            }
        }
    }

    class Progress {
        val done = AtomicLong()
        val total = AtomicLong()
        val cancelled = AtomicBoolean()
    }

    fun install(t: Tier, p: Progress) {
        val m = Catalog.models.getValue(t)
        p.total.set(need(t))
        for (f in m.files) {
            val dst = File(modelDir(t), f.path)
            if (dst.length() == f.size && sha256(dst) == f.sha256) continue
            dst.parentFile?.mkdirs()
            val part = File(dst.path + ".part")
            var last: Exception? = null
            var lastSrc = ""
            sources@ for (src in Catalog.sources) {
                val url = "$src/${m.repo}/resolve/${m.revision}/${f.path}"
                // Keep resuming while each try moves the file forward; give up on
                // a source only after several failures in a row without progress.
                var fails = 0
                var tries = 0
                while (fails < MAX_STALLS && tries++ < MAX_TRIES) {
                    if (p.cancelled.get()) throw IOException("已取消")
                    val before = part.length()
                    try {
                        fetch(url, part, f.size, p)
                        last = null
                        break@sources
                    } catch (e: HttpStatus) {
                        last = e
                        if (e.code in 400..499 && e.code != 429) {
                            Log.w(TAG, "${f.path} from $src: HTTP ${e.code}, trying the next source")
                            continue@sources
                        }
                    } catch (e: IOException) {
                        if (p.cancelled.get()) throw IOException("已取消")
                        last = e
                    }
                    lastSrc = src
                    if (part.length() > before) fails = 0 else fails++
                    Log.w(TAG, "${f.path} from $src at ${part.length()}/${f.size}: ${last}, no-progress failures $fails")
                    Thread.sleep(1000L * minOf(fails + 1, 5))
                }
            }
            last?.let { throw IOException("无法下载 ${f.path}（$lastSrc）：${it.message ?: it.javaClass.simpleName}", it) }
            if (sha256(part) != f.sha256) {
                part.delete()
                throw IOException("${f.path} 已损坏（校验和不一致），请重新下载")
            }
            if (!part.renameTo(dst)) throw IOException("无法保存 ${f.path}")
        }
        marker(t).writeText("")
    }

    private class HttpStatus(val code: Int) : IOException("HTTP $code")

    companion object {
        private const val TAG = "VoiceLab"
        private const val MAX_STALLS = 4
        private const val MAX_TRIES = 200
    }

    private fun fetch(url: String, part: File, size: Long, p: Progress) {
        var have = if (part.isFile) part.length() else 0
        if (have > size) {
            part.delete(); have = 0
        }
        if (have == size) return
        var conn = URL(url).openConnection() as HttpURLConnection
        // huggingface.co answers with a relative redirect to its CDN; follow by hand
        // so the Range header survives cross-host hops.
        var hops = 0
        while (true) {
            conn.connectTimeout = 20000
            conn.readTimeout = 30000
            conn.instanceFollowRedirects = false
            conn.setRequestProperty("User-Agent", "voice-lab-android")
            if (have > 0) conn.setRequestProperty("Range", "bytes=$have-")
            val code = conn.responseCode
            if (code in 300..399 && hops++ < 8) {
                val next = URL(conn.url, conn.getHeaderField("Location"))
                conn.disconnect()
                conn = next.openConnection() as HttpURLConnection
                continue
            }
            break
        }
        try {
            val append = when (conn.responseCode) {
                206 -> have > 0
                200 -> {
                    p.total.addAndGet(have) // the server ignored the range: it all comes again
                    have = 0
                    false
                }
                else -> throw HttpStatus(conn.responseCode)
            }
            var got = have
            conn.inputStream.use { input ->
                FileOutputStream(part, append).use { out ->
                    val buf = ByteArray(256 * 1024)
                    while (true) {
                        if (p.cancelled.get()) throw IOException("已取消")
                        val n = input.read(buf)
                        if (n < 0) break
                        if (got + n > size) throw IOException("数据比预期多")
                        out.write(buf, 0, n)
                        got += n
                        p.done.addAndGet(n.toLong())
                    }
                }
            }
            if (got != size) throw IOException("下载中断")
        } finally {
            conn.disconnect()
        }
    }

    private fun sha256(f: File): String {
        val md = MessageDigest.getInstance("SHA-256")
        f.inputStream().use { input ->
            val buf = ByteArray(1 shl 20)
            while (true) {
                val n = input.read(buf)
                if (n < 0) break
                md.update(buf, 0, n)
            }
        }
        return md.digest().joinToString("") { "%02x".format(it) }
    }
}
