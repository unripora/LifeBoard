package com.lifeboard.shared.proxy

import com.lifeboard.shared.bridge.BridgeJson
import kotlinx.serialization.Serializable
import java.io.File
import java.nio.file.Files
import java.nio.file.StandardCopyOption
import java.security.SecureRandom

/** 磁盘上的完整文件；config / tokens / 白名单覆盖共用一份，避免三个文件互相不同步 */
@Serializable
private data class ProxyStoreFile(
    val config: ProxyConfig = ProxyConfig(),
    val tokens: Map<String, String> = emptyMap(),
    val allowlists: Map<String, List<String>> = emptyMap(),
)

/**
 * 代理端口的持久化状态（M7b）。
 *
 * ## 为什么所有写操作都 `@Synchronized`
 *
 * HTTP 处理线程、桥方法线程、界面线程都会碰这份状态：一次 `POST /fetch`
 * 要读 token 与白名单，界面可能同时在改配置。锁粒度到方法级已经足够——
 * 这里的临界区都是一次内存操作加一次小文件写入，不存在长阻塞。
 *
 * ## 写文件为什么要临时文件 + 原子替换
 *
 * 直接覆盖目标文件时若进程被杀，用户会得到一个半截 JSON；下次启动读失败
 * 虽然会回落默认值，但 token 与白名单会静默丢失。先写 `.tmp` 再 rename
 * 可以把「旧文件」或「新文件」二选一地留给下次启动。
 */
class PluginProxyStore(private val file: File) {

    private var data: ProxyStoreFile = load()
    private val random = SecureRandom()

    /** 新的在前；超过 [MAX_AUDIT] 丢最旧的 */
    private val audit = ArrayDeque<ProxyAuditEntry>()

    @Synchronized
    fun config(): ProxyConfig = data.config

    @Synchronized
    fun updateConfig(config: ProxyConfig) {
        data = data.copy(config = config)
        persist()
    }

    /**
     * 取插件 token，没有则生成。
     *
     * @param rotate true 时强制重新生成（界面的「重新生成」按钮）
     */
    @Synchronized
    fun tokenFor(pluginId: String, rotate: Boolean = false): String {
        val existing = data.tokens[pluginId]
        if (!rotate && existing != null) return existing
        val token = newToken()
        data = data.copy(tokens = data.tokens + (pluginId to token))
        persist()
        return token
    }

    /** 按 token 反查 pluginId；这是端口侧唯一的身份来源 */
    @Synchronized
    fun pluginIdForToken(token: String): String? {
        if (token.isBlank()) return null
        return data.tokens.entries.firstOrNull { it.value == token }?.key
    }

    @Synchronized
    fun allowlistOverride(pluginId: String): List<String>? = data.allowlists[pluginId]

    /** entries 为 null 表示删除覆盖，回到 manifest 声明 */
    @Synchronized
    fun setAllowlistOverride(pluginId: String, entries: List<String>?) {
        val next = if (entries == null) {
            data.allowlists - pluginId
        } else {
            data.allowlists + (pluginId to entries)
        }
        data = data.copy(allowlists = next)
        persist()
    }

    @Synchronized
    fun record(entry: ProxyAuditEntry) {
        audit.addFirst(entry)
        while (audit.size > MAX_AUDIT) audit.removeLast()
    }

    @Synchronized
    fun records(limit: Int): List<ProxyAuditEntry> = audit.take(limit.coerceIn(1, MAX_AUDIT))

    private fun newToken(): String {
        val bytes = ByteArray(32)
        random.nextBytes(bytes)
        return bytes.joinToString("") { "%02x".format(it) }
    }

    private fun load(): ProxyStoreFile {
        if (!file.isFile) return ProxyStoreFile()
        return runCatching {
            BridgeJson.decodeFromString(ProxyStoreFile.serializer(), file.readText(Charsets.UTF_8))
        }.getOrDefault(ProxyStoreFile())
    }

    private fun persist() {
        runCatching {
            val target = file.absoluteFile
            val dir = target.parentFile ?: return
            dir.mkdirs()
            val tmp = File(dir, target.name + ".tmp")
            tmp.writeText(BridgeJson.encodeToString(ProxyStoreFile.serializer(), data), Charsets.UTF_8)
            try {
                Files.move(
                    tmp.toPath(),
                    target.toPath(),
                    StandardCopyOption.REPLACE_EXISTING,
                    StandardCopyOption.ATOMIC_MOVE,
                )
            } catch (_: Exception) {
                // 部分文件系统不支持 ATOMIC_MOVE，退化为普通替换
                Files.move(tmp.toPath(), target.toPath(), StandardCopyOption.REPLACE_EXISTING)
            }
        }
    }

    companion object {
        const val MAX_AUDIT = 500
    }
}
