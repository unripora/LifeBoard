package com.lifeboard.app.rust

import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.provider.MediaStore
import android.provider.Settings
import android.security.KeyChain
import com.lifeboard.shared.plugin.js.PluginEchTransport
import org.json.JSONObject
import uniffi.lifeboard_core.deviceCaEnsure
import uniffi.lifeboard_core.echHttpSend
import uniffi.lifeboard_core.echProxyStart
import uniffi.lifeboard_core.echProxyStop
import uniffi.lifeboard_core.echProxyVerifyWebviewLeaf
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
 * 协议、证书签发与叶子证书校验全在 Rust 核心；这里只负责文件位置、代理启停与
 * WebView 证书回调的桥接（Android 11+ 不再依赖安装系统用户 CA）。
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

    /**
     * 引导把每设备 CA 安装到系统「用户凭据」。
     *
     * Android 11+ 不再允许应用直接拉起 CA 安装确认页：这里先把 CA 导出到「下载」目录，
     * 再打开系统安全设置由用户手动选择安装。安装后 WebView 会把本地 MITM 叶子证书视为
     * 受信任链，不再走 `SslErrorHandler.proceed()`，Chromium 才会正常使用 HTTP 磁盘缓存。
     */
    fun install(context: Context) {
        val der = certDer(context)
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) {
            val intent = KeyChain.createInstallIntent().apply {
                putExtra(KeyChain.EXTRA_CERTIFICATE, der)
                putExtra(KeyChain.EXTRA_NAME, "LifeBoard ECH CA")
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            context.startActivity(intent)
            return
        }
        exportCertificateToDownloads(context, der)
        context.startActivity(
            Intent(Settings.ACTION_SECURITY_SETTINGS).apply {
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            },
        )
    }

    /** 导出证书文件名：用户需在系统证书安装页选择「下载/LifeBoard-ECH-CA.crt」 */
    const val EXPORTED_CERT_NAME = "LifeBoard-ECH-CA.crt"

    private fun exportCertificateToDownloads(context: Context, der: ByteArray) {
        val resolver = context.contentResolver
        val values = ContentValues().apply {
            put(MediaStore.Downloads.DISPLAY_NAME, EXPORTED_CERT_NAME)
            put(MediaStore.Downloads.MIME_TYPE, "application/x-x509-ca-cert")
            put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS)
            put(MediaStore.Downloads.IS_PENDING, 1)
        }
        val uri: Uri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
            ?: error("无法在下载目录创建证书文件")
        val stream = resolver.openOutputStream(uri)
            ?: error("无法写入证书文件")
        stream.use { it.write(der) }
        values.clear()
        values.put(MediaStore.Downloads.IS_PENDING, 0)
        resolver.update(uri, values, null, null)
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

    /**
     * WebView 证书回调校验：仅当该目录的 ECH 本地代理正在运行、且叶子证书由当前
     * 每设备 CA 签发并匹配主机名时返回 true；任何异常或校验失败都拒绝。
     */
    fun verifyWebviewLeaf(dataDir: String, der: ByteArray, host: String): Boolean = runCatching {
        if (der.isEmpty()) return@runCatching false
        echProxyVerifyWebviewLeaf(
            dataDir,
            Base64.getEncoder().encodeToString(der),
            host,
        )
    }.getOrDefault(false)
}
