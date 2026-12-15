package com.lifeboard.app.rust

import android.content.Context
import android.content.Intent
import android.security.KeyChain
import com.lifeboard.shared.plugin.js.PluginEchTransport
import org.json.JSONObject
import uniffi.lifeboard_core.deviceCaEnsure
import uniffi.lifeboard_core.echHttpSend
import uniffi.lifeboard_core.echProxyStart
import uniffi.lifeboard_core.echProxyStop
import uniffi.lifeboard_core.echResolveHost
import java.security.KeyStore
import java.security.cert.X509Certificate
import java.util.Base64

/** 把插件 HTTP 的 ECH 出站接到 Rust 核心（`lifeboard-core` 的 UniFFI 窄接口）。 */
object AndroidEchTransport : PluginEchTransport {
    override fun send(requestJson: String): String = echHttpSend(requestJson)

    override fun resolveHost(
        dohEndpoint: String,
        host: String,
        echQueryName: String?,
        timeoutMs: Long,
    ): String = echResolveHost(dohEndpoint, host, echQueryName, timeoutMs.toULong())
}

/**
 * Android 沉浸页 ECH：每设备 CA（应用私有目录）与本地 MITM 代理的宿主胶水。
 *
 * 协议与证书签发全在 Rust 核心；这里只负责文件位置、系统用户 CA 状态检测与安装引导。
 */
object AndroidSurfaceEch {
    private fun parseEnvelope(raw: String): JSONObject = JSONObject(raw)

    private fun requireResult(raw: String): JSONObject {
        val envelope = parseEnvelope(raw)
        if (!envelope.optBoolean("ok")) {
            throw IllegalStateException(envelope.optString("message", "ECH 本地 CA 操作失败"))
        }
        return envelope.getJSONObject("result")
    }

    /** 读取或生成每设备 CA；返回 Rust 信封里的 result 字段。 */
    fun ca(context: Context): JSONObject =
        requireResult(deviceCaEnsure(context.filesDir.absolutePath))

    private fun certDer(context: Context): ByteArray {
        val pem = ca(context).getString("certPem")
        val body = pem.lines()
            .filterNot { it.trim().startsWith("-----") }
            .joinToString("")
            .filterNot { it.isWhitespace() }
        return Base64.getMimeDecoder().decode(body)
    }

    /** 系统「用户凭据」里是否已安装本机 CA（按证书 DER 精确比对）。 */
    fun installed(context: Context): Boolean = runCatching {
        val expected = certDer(context)
        val store = KeyStore.getInstance("AndroidCAStore").apply { load(null) }
        val aliases = store.aliases()
        while (aliases.hasMoreElements()) {
            val certificate = store.getCertificate(aliases.nextElement()) as? X509Certificate ?: continue
            if (certificate.encoded.contentEquals(expected)) return true
        }
        false
    }.getOrDefault(false)

    fun status(context: Context): JSONObject {
        val out = JSONObject()
        out.put("supported", true)
        val ca = runCatching { ca(context) }.getOrNull()
        out.put("generated", ca != null)
        out.put("installed", if (ca != null) installed(context) else false)
        if (ca != null) {
            out.put("thumbprint", ca.getString("sha1").uppercase())
        }
        return out
    }

    /** 打开系统证书安装确认页（用户确认后才真正写入用户凭据）。 */
    fun install(context: Context) {
        val der = certDer(context)
        val intent = KeyChain.createInstallIntent().apply {
            putExtra(KeyChain.EXTRA_CERTIFICATE, der)
            putExtra(KeyChain.EXTRA_NAME, "LifeBoard ECH CA")
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        context.startActivity(intent)
    }

    fun proxyStart(
        context: Context,
        dataDir: String,
        dohEndpoint: String,
        echQueryName: String?,
        domains: List<String>,
    ): Int {
        val ca = ca(context)
        val result = requireResult(
            echProxyStart(
                dataDir,
                dohEndpoint,
                echQueryName,
                domains,
                ca.getString("certPem"),
                ca.getString("keyPem"),
            ),
        )
        return result.getInt("port")
    }

    fun proxyStop(dataDir: String) {
        runCatching { echProxyStop(dataDir) }
    }
}
