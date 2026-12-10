package com.lifeboard.app.sync

import com.lifeboard.shared.platform.SecretCodec
import com.lifeboard.shared.platform.SettingsStore
import org.json.JSONObject
import java.io.File
import java.util.UUID

/**
 * Android 侧同步配置与本地状态。
 *
 * 键名与桌面 `src-tauri/src/sync/config.rs` 完全一致：同一个设置文件既被
 * Rust 核心的设置适配器读取（同步白名单），也被这里读取（同步参数），
 * 两端看到的是同一份值。
 *
 * ## 凭据
 *
 * 密码与令牌用 [SecretCodec]（Android Keystore）加密后存字符串键，
 * 与插件凭据共用同一套密钥保管路径；设置接口只回 `hasPassword` / `hasToken`，
 * 不会把明文或密文出给前端。
 */
internal object AndroidSyncConfig {

    const val KEY_CHANNEL = "sync.channel"
    const val KEY_URL = "sync.webdav.url"
    const val KEY_USER = "sync.webdav.user"
    const val KEY_PASSWORD = "sync.webdav.password"
    const val KEY_CF_ENDPOINT = "sync.cf.endpoint"
    const val KEY_CF_SPACE = "sync.cf.space"
    const val KEY_CF_TOKEN = "sync.cf.token"
    const val KEY_AUTO = "sync.auto"
    const val KEY_INTERVAL = "sync.interval_hours"
    const val KEY_DEVICE_ID = "sync.device_id"
    const val KEY_LAST_AT = "sync.last_at"
    const val KEY_LAST_RESULT = "sync.last_result"
    const val KEY_LAST_STATS = "sync.last_stats"
    /** 本机同步范围（逗号分隔），不随快照同步（D5）。 */
    const val KEY_SCOPES = "sync.scopes"

    const val CHANNEL_WEBDAV = "webdav"
    const val CHANNEL_CLOUDFLARE = "cloudflare"

    /** 只认两个通道，非法值回落 WebDAV，避免旧配置或手误让同步不可用。 */
    fun normalizeChannel(raw: String): String =
        if (raw == CHANNEL_CLOUDFLARE) CHANNEL_CLOUDFLARE else CHANNEL_WEBDAV

    fun read(settings: SettingsStore): SyncConfig = SyncConfig(
        channel = normalizeChannel(settings.getString(KEY_CHANNEL)),
        url = settings.getString(KEY_URL),
        user = settings.getString(KEY_USER),
        cfEndpoint = settings.getString(KEY_CF_ENDPOINT),
        cfSpace = settings.getString(KEY_CF_SPACE),
        auto = settings.getString(KEY_AUTO) == "true",
        intervalHours = settings.getString(KEY_INTERVAL).toIntOrNull()
            ?.takeIf { it > 0 } ?: 6,
    )

    fun write(settings: SettingsStore, config: SyncConfig) {
        settings.putString(KEY_CHANNEL, normalizeChannel(config.channel))
        settings.putString(KEY_URL, config.url)
        settings.putString(KEY_USER, config.user)
        settings.putString(KEY_CF_ENDPOINT, config.cfEndpoint)
        settings.putString(KEY_CF_SPACE, config.cfSpace)
        settings.putString(KEY_AUTO, if (config.auto) "true" else "false")
        settings.putString(KEY_INTERVAL, config.intervalHours.toString())
    }

    /** Cloudflare 通道的远端根地址：`{endpoint}/s/{space}`。 */
    fun cloudflareRoot(config: SyncConfig): String =
        "${config.cfEndpoint.trim().trimEnd('/')}/s/${config.cfSpace.trim().trim('/')}"

    /**
     * WebDAV 实际同步根。
     *
     * 用户只填账号根（如坚果云 `https://dav.jianguoyun.com/dav/`），
     * 应用统一落到其下的 `lifeboard` 子目录，避免把 `devices/`、`backups/`
     * 铺在账号根上；已以 `lifeboard` 结尾时不重复追加。
     */
    fun webdavRoot(url: String): String {
        val trimmed = url.trim().trimEnd('/')
        if (trimmed.isEmpty()) return ""
        val last = trimmed.substringAfterLast('/')
        return if (last.equals("lifeboard", ignoreCase = true)) {
            trimmed
        } else {
            "$trimmed/lifeboard"
        }
    }

    fun readPassword(settings: SettingsStore, secret: SecretCodec): String =
        readSealed(settings, secret, KEY_PASSWORD)

    fun writePassword(settings: SettingsStore, secret: SecretCodec, plain: String) =
        writeSealed(settings, secret, KEY_PASSWORD, plain)

    fun readToken(settings: SettingsStore, secret: SecretCodec): String =
        readSealed(settings, secret, KEY_CF_TOKEN)

    fun writeToken(settings: SettingsStore, secret: SecretCodec, plain: String) =
        writeSealed(settings, secret, KEY_CF_TOKEN, plain)

    /**
     * 解密失败按「没有凭据」处理：密钥失效后旧密文永远解不开，
     * 继续当有效凭据只会让同步带着垃圾去请求。
     */
    private fun readSealed(settings: SettingsStore, secret: SecretCodec, key: String): String {
        if (!settings.contains(key)) return ""
        val raw = settings.getString(key)
        if (raw.isEmpty()) return ""
        return secret.decrypt(raw) ?: ""
    }

    private fun writeSealed(settings: SettingsStore, secret: SecretCodec, key: String, plain: String) {
        // 空串表示「用户清除了凭据」：直接存空，不加密空值
        settings.putString(key, if (plain.isEmpty()) "" else secret.encrypt(plain))
    }

    /** 本机设备 ID：首次生成后固定，参与远端文件名与设备列表。 */
    fun deviceId(settings: SettingsStore): String {
        val existing = settings.getString(KEY_DEVICE_ID)
        if (settings.contains(KEY_DEVICE_ID) && existing.isNotEmpty()) return existing
        val generated = UUID.randomUUID().toString().replace("-", "").take(16)
        settings.putString(KEY_DEVICE_ID, generated)
        return generated
    }

    fun baseFile(dir: File): File = File(dir, "base.json.gz")

    /**
     * 读取上次同步基线。
     *
     * 只做 gzip 头校验：文件被截断或根本不是我们的基线时按「首次同步」处理，
     * 交给核心重新全量合并，而不是让一次坏文件永久卡住同步。
     */
    fun readBase(dir: File): ByteArray? {
        val file = baseFile(dir)
        if (!file.isFile) return null
        val bytes = runCatching { file.readBytes() }.getOrNull() ?: return null
        if (bytes.size < 2 || bytes[0] != 0x1f.toByte() || bytes[1] != 0x8b.toByte()) return null
        return bytes
    }

    fun writeBase(dir: File, bytes: ByteArray) {
        dir.mkdirs()
        val target = baseFile(dir)
        val temp = File(dir, "base.json.gz.tmp")
        temp.writeBytes(bytes)
        if (!temp.renameTo(target)) {
            target.writeBytes(bytes)
            temp.delete()
        }
    }

    fun status(settings: SettingsStore): JSONObject {
        val config = read(settings)
        val stats = runCatching { JSONObject(settings.getString(KEY_LAST_STATS)) }
            .getOrDefault(JSONObject())
        return JSONObject()
            .put("channel", config.channel)
            .put("url", settings.getString(KEY_URL))
            .put("user", settings.getString(KEY_USER))
            .put("hasPassword", settings.getString(KEY_PASSWORD).isNotEmpty())
            .put("cfEndpoint", settings.getString(KEY_CF_ENDPOINT))
            .put("cfSpace", settings.getString(KEY_CF_SPACE))
            .put("hasToken", settings.getString(KEY_CF_TOKEN).isNotEmpty())
            .put("auto", config.auto)
            .put("intervalHours", config.intervalHours)
            .put("deviceId", settings.getString(KEY_DEVICE_ID))
            .put("lastAt", settings.getString(KEY_LAST_AT))
            .put("lastResult", settings.getString(KEY_LAST_RESULT))
            .put("lastStats", stats)
            .put("scopes", readScopes(settings))
    }

    /** 本机同步范围设置值；未设置时回落为仅核心数据。 */
    fun readScopes(settings: SettingsStore): String =
        if (settings.contains(KEY_SCOPES)) settings.getString(KEY_SCOPES) else "core"

    /** 规范化并写入范围：只保留已知标记，顺序固定。 */
    fun writeScopes(settings: SettingsStore, raw: String) {
        val known = linkedSetOf<String>()
        raw.split(',').forEach { token ->
            when (token.trim()) {
                "core" -> known.add("core")
                "pluginConfig" -> known.add("pluginConfig")
                "pluginData" -> known.add("pluginData")
                "pluginPackages" -> known.add("pluginPackages")
                "pluginDatasets" -> known.add("pluginDatasets")
            }
        }
        settings.putString(KEY_SCOPES, known.joinToString(","))
    }

    fun recordSuccess(settings: SettingsStore, stats: JSONObject) {
        settings.putString(KEY_LAST_AT, nowMillis().toString())
        settings.putString(KEY_LAST_RESULT, "success")
        settings.putString(KEY_LAST_STATS, stats.toString())
    }

    fun recordFailure(settings: SettingsStore, message: String) {
        settings.putString(KEY_LAST_AT, nowMillis().toString())
        settings.putString(KEY_LAST_RESULT, "failed: $message")
    }

    fun nowMillis(): Long = System.currentTimeMillis()

    /** 与核心 `join_url` 一致：避免调用方各自处理多余的斜杠。 */
    fun joinUrl(root: String, path: String): String =
        root.trimEnd('/') + "/" + path.trimStart('/')
}

/** 同步参数；密码/令牌不在此结构里，避免随手打日志时带出。 */
internal data class SyncConfig(
    val channel: String,
    val url: String,
    val user: String,
    val cfEndpoint: String,
    val cfSpace: String,
    val auto: Boolean,
    val intervalHours: Int,
)
