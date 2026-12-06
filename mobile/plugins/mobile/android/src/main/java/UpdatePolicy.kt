package io.github.huanfeng.ccremote.mobile

import java.net.URI
import java.security.Signature
import java.security.cert.CertificateFactory
import java.util.Base64
import org.json.JSONObject

object UpdatePolicy {
    fun readSigned(bytes: ByteArray, certificates: List<ByteArray>): JSONObject {
        val envelope = JSONObject(String(bytes, Charsets.UTF_8))
        val decoder = Base64.getDecoder()
        val payload = decoder.decode(envelope.getString("payload"))
        val signature = decoder.decode(envelope.getString("signature"))
        val factory = CertificateFactory.getInstance("X.509")
        val valid = certificates.any { encoded ->
            val key = factory.generateCertificate(encoded.inputStream()).publicKey
            val algorithm = when (key.algorithm) {
                "RSA" -> "SHA256withRSA"
                "EC" -> "SHA256withECDSA"
                else -> return@any false
            }
            Signature.getInstance(algorithm).run {
                initVerify(key)
                update(payload)
                verify(signature)
            }
        }
        require(valid) { "更新清单签名无效" }
        return JSONObject(String(payload, Charsets.UTF_8))
    }

    fun validate(value: JSONObject, sdk: Int, abis: List<String>) {
        val uri = URI(value.getString("url"))
        require(uri.scheme == "https" && uri.host == "github.com" && uri.userInfo == null && uri.port == -1 &&
            uri.path.startsWith("/huanfeng/cc-remote/releases/download/") && uri.path.endsWith(".apk") && uri.query == null && uri.fragment == null) { "更新地址不受信任" }
        require(value.getLong("versionCode") in 1..2100000000L) { "版本号无效" }
        require(value.getString("versionName").isNotBlank()) { "版本名称为空" }
        require(value.getString("sha256").matches(Regex("[a-fA-F0-9]{64}"))) { "校验值无效" }
        require(value.getLong("size") in 1..536870912L) { "安装包大小无效" }
        require(value.getInt("minSdk") <= sdk) { "此版本需要较新的 Android 系统" }
        require(value.getString("abi") == "universal" || abis.contains(value.getString("abi"))) { "此版本不支持设备架构" }
    }
}
