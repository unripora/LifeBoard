package com.lifeboard.shared.plugin.js

import com.lifeboard.jsengine.HostFunctionDispatcher
import com.lifeboard.jsengine.JsRuntime
import com.lifeboard.plugin.api.PluginContext
import com.lifeboard.shared.log.AppLogger
import com.lifeboard.shared.platform.DeliveryLevel
import com.lifeboard.shared.platform.NotificationRequest
import com.lifeboard.shared.platform.Notifier
import com.lifeboard.shared.plugin.json.PluginJson
import com.lifeboard.shared.plugin.json.PluginJsonArray
import com.lifeboard.shared.plugin.json.PluginJsonObject
import kotlinx.coroutines.runBlocking

/**
 * 把 [PluginContext] 的能力暴露给 JS 的 `ctx.*`。
 *
 * ## 支持的宿主函数
 *
 * | JS 侧 | 行为 |
 * |---|---|
 * | `ctx.credentials.get(slot)` | 读凭据，返回字符串或 null |
 * | `ctx.credentials.set(slot, value)` | 写凭据；`value` 为 null 表示删除该槽位 |
 * | `ctx.credentials.put(slot, value)` | 写凭据 |
 * | `ctx.credentials.remove(slot)` | 删单个槽位 |
 * | `ctx.credentials.clear()` | 清空本插件凭据 |
 * | `ctx.files.read(path)` | 读插件私有目录下的文本文件 |
 * | `ctx.files.write(path, text)` | 写文本文件（覆盖） |
 * | `ctx.files.readBase64(path)` | 读二进制文件，返回 base64 字符串 |
 * | `ctx.files.writeBase64(path, b64)` | 把 base64 解码后写成二进制文件 |
 * | `ctx.files.list()` | 列出私有目录下的文件名 |
 * | `ctx.recentMetrics(key, days)` | 读本插件已落库指标，返回 `[{date,value}]` |
 * | `ctx.reportRawRecords(key, records, date?)` | 上报原始条目 |
 * | `ctx.reportMetricQueried(key, date?)` | 标记「查过但没数据」 |
 * | `ctx.report(key, value, at?)` | 事件型指标的即时累加上报 |
 * | `ctx.storage.get(key)` | 读本插件实例私有小数据，返回字符串或 null |
 * | `ctx.storage.set(key, value)` | 写一条（value 必须是字符串） |
 * | `ctx.storage.remove(key)` | 删一条 |
 * | `ctx.storage.clear()` | 清空本插件实例的存储 |
 * | `ctx.storage.quota()` | 当前占用与上限（字节） |
 * | `ctx.surface.read(spec)` | 声明式读取当前沉浸页（只读；需 manifest 声明） |
 * | `ctx.surface.json(spec)` | 在沉浸页里同源 GET 取 JSON（需 manifest 声明） |
 * | `ctx.auth.ensureSession(spec)` | 把沉浸页已有登录态同步到本插件 HTTP 会话（需 manifest 声明） |
 * | `ctx.log.d/i/w/e(tag, msg)` | 写宿主日志 |
 * | `ctx.pluginId()` | 取本插件 id |
 *
 * ## 为什么 context 是提供器而不是构造参数
 *
 * [PluginContext] 由宿主在每次调用插件方法时构造（它绑定采集日期等运行期状态），
 * 而桥接对象在插件加载时就注册给 JS 了。用提供器让桥接始终拿到「本次调用」的
 * 上下文，避免缓存一个过期的实例。
 *
 * ## 关于网络
 *
 * `ctx.http.*` 单独由 [JsHttpBridge] 提供。它需要真正的异步回调
 * （OkHttp → `resolvePromise`），与这里的同步能力分开实现，
 * 两类桥接通过 [CompositeHostDispatcher] 合并后一起注册。
 *
 * ## 线程模型
 *
 * 宿主函数是从 QuickJS 的调用栈里同步调进来的，因此内部一律用
 * [runBlocking] 等待挂起操作。这是安全的：调用方已经在插件专用单线程上，
 * 不会阻塞主线程。
 */
class JsPluginContextBridge(
    private val contextProvider: () -> PluginContext,
    /**
     * 当前账号实例 id 的来源；默认空串（默认账号）。
     *
     * 单独给的 provider 而不是直接读 [PluginContext]：`ctx.notify` 只做投递，
     * 不该因为上下文未绑定（例如只测通知逻辑）就失败。
     */
    private val instanceIdProvider: () -> String = { "" },
    private val pluginIdProvider: () -> String,
    /**
     * 发通知的平台实现。
     *
     * 用提供器而不是实例：桌面端的通知器是懒创建的单例，
     * 而桥接在插件加载时就构造好了，直接传实例会提前触发平台依赖装配。
     * 返回 null 表示这一端没有通知能力，`ctx.notify` 如实报错而不是假装成功。
     */
    private val notifierProvider: (() -> Notifier?)? = null,
    /**
     * 扫码的平台实现（QCBookLog）。
     *
     * 与 [notifierProvider] 同样是提供器：桥接在插件加载时构造，
     * 而扫码依赖 Activity 层的 launcher，必须等界面就绪才拿得到。
     * 返回 null 表示这一端没有扫码能力，`ctx.barcode.scan` 如实报错。
     */
    private val barcodeProvider: (suspend (Boolean) -> String?)? = null,
    /**
     * 把扫码这类「等外部事件」的宿主实现转成挂起 Promise。
     *
     * 必须走它而不是在这里 `runBlocking`：扫码要等用户对准条码，常常超过
     * 单段同步预算（3 秒）。同步等待会让上层把整个 `onAction` 判成死循环并丢弃，
     * 用户扫到了也不会入库。null 表示运行时还没接上（只有单测会这样）。
     */
    private val hostAsyncRunner: ((suspend () -> String) -> String)? = null,
    /**
     * 宿主驱动任务（`ctx.task.run`）。
     *
     * 与通知/扫码同样用提供器：桥接在加载期构造，任务驱动依赖
     * `JsSourcePlugin`，它要等运行时启动后才存在。返回 null 表示这一端
     * 不支持后台任务，`ctx.task.run` 如实报错，插件回退到详情页进度环。
     */
    private val taskRuntimeProvider: (() -> PluginTaskRuntime?)? = null,
    /**
     * 页面读取通道（阶段 4.4）。
     *
     * 由平台注入：Android 把它接到独立沉浸容器的 WebView（声明式脚本由宿主生成）。
     * 入参是插件 id（供宿主校验容器归属）与序列化后的读取规格；
     * 返回宿主原始信封 `{"ok":true,"data":[...]}` 或 `{"ok":false,"error":"..."}`。
     * 为 null 表示这一端没有读取能力，`ctx.surface.read` 如实报错。
     */
    private val surfaceReadProvider: (suspend (pluginId: String, specJson: String) -> String)? = null,
    /**
     * manifest 是否显式声明了 `ctx.surface.read`。
     *
     * 未声明的插件即使能调到函数也一律拒绝：读取站点内容属于敏感能力，
     * 必须先在包里写明依赖，用户在信任弹窗/升级时才看得到。
     */
    private val surfaceReadDeclared: Boolean = false,
    /**
     * 把沉浸页已有的登录态同步到本插件的 HTTP 会话（`ctx.auth.ensureSession`）。
     *
     * 入参是插件 id 与可选 origin（null 表示「用该插件白名单的第一个站点」）；
     * 返回宿主原始信封 `{"ok":true,"loggedIn":true,"cookieNames":[...],"reason":"..."}`。
     * 为 null 表示这一端没有 WebView Cookie 通道（桌面），如实报错。
     */
    private val authEnsureSessionProvider: (suspend (pluginId: String, origin: String?) -> String)? = null,
    /**
     * manifest 是否显式声明了 `ctx.auth.ensureSession`。
     *
     * 与页面读取同理：接触站点登录态属于敏感能力，必须先在包里写明依赖。
     */
    private val authEnsureSessionDeclared: Boolean = false,
    /**
     * 在沉浸页里同源 GET 取 JSON 的通道（`ctx.surface.json`）。
     *
     * 入参是插件 id 与序列化规格 `{url, waitFor?}`；返回宿主原始信封
     * `{"ok":true,"data":<任意 JSON>}` 或 `{"ok":false,"error":"..."}`。
     * 为 null 表示这一端没有沉浸页通道，`ctx.surface.json` 如实报错。
     */
    private val surfaceJsonProvider: (suspend (pluginId: String, specJson: String) -> String)? = null,
    /** manifest 是否显式声明了 `ctx.surface.json`；未声明一律拒绝 */
    private val surfaceJsonDeclared: Boolean = false,
) : HostFunctionDispatcher {

    private val pluginContext: PluginContext get() = contextProvider()

    private val pluginId: String get() = pluginIdProvider()

    /** 本次调用所属账号实例；空串是默认账号。通知 id 与点击路由都要带上它 */
    private val instanceId: String get() = instanceIdProvider()

    /** 当前生效的采集日期，由 [JsSourcePlugin] 在 fetch 前设置。 */
    @Volatile
    private var collectDate: String = ""

    /** 设置默认采集日期。由 [JsSourcePlugin] 在调用 fetch 前设置。 */
    fun setCollectDate(date: String) {
        collectDate = date
    }

    /** 最近一小时内已发出的通知时间戳（限频窗口） */
    private val notifyTimes = java.util.ArrayDeque<Long>()

    /** 无 `tag` 通知的自增序号 */
    private var notifySeq = 0

    /**
     * 注册到 JS 的函数名清单，交给 [JsRuntime.registerHostFunctions]。
     *
     * `ctx.storage.*` 的实现也在这里（同为插件实例私有能力），因此一并注册：
     * 只挂 [JsHostFunctions.CONTEXT] 会让 `ctx.storage` 在 JS 侧不存在。
     */
    fun functionNames(): List<String> = JsHostFunctions.CONTEXT + JsHostFunctions.STORAGE

    /**
     * 把本对象注册给运行时。调用后 JS 侧即可使用 `ctx.*`。
     *
     * 注意：一个运行时只能挂一个 dispatcher，重复调用会替换掉之前的。
     * 需要同时挂 HTTP 能力时用一个组合 dispatcher 包起来，
     * 见 [CompositeHostDispatcher]。
     */
    fun install(runtime: JsRuntime) {
        runtime.registerHostFunctions(functionNames(), this)
    }

    override fun invoke(name: String, argsJson: String): String {
        val args = runCatching { PluginJsonArray(argsJson) }.getOrElse { PluginJsonArray() }
        return try {
            when (name) {
                "ctx.credentials.get" -> credentialGet(args.stringOrNull(0))
                "ctx.credentials.set" -> credentialSet(args.stringOrNull(0), args.stringOrNull(1))
                "ctx.credentials.put" -> credentialPut(args.stringOrNull(0), args.stringOrNull(1))
                "ctx.credentials.remove" -> credentialRemove(args.stringOrNull(0))
                "ctx.credentials.clear" -> credentialClear()
                "ctx.files.read" -> fileRead(args.stringOrNull(0))
                "ctx.files.write" -> fileWrite(args.stringOrNull(0), args.stringOrNull(1))
                "ctx.files.readBase64" -> fileReadBase64(args.stringOrNull(0))
                "ctx.files.writeBase64" -> fileWriteBase64(
                    args.stringOrNull(0),
                    args.stringOrNull(1),
                )
                "ctx.files.list" -> fileList()
                "ctx.recentMetrics" -> recentMetrics(args.stringOrNull(0), args.optInt(1, 7))
                "ctx.metricSeries" -> metricSeries(args)
                "ctx.reportRawRecords" -> reportRawRecords(args)
                "ctx.reportMetricQueried" -> reportMetricQueried(args)
                "ctx.report" -> report(args)
                "ctx.notify" -> notify(args)
                "ctx.barcode.scan" -> scanBarcode(args.optBoolean(0, false))
                "ctx.task.run" -> taskRun(args)
                "ctx.task.status" -> taskStatus(args)
                "ctx.surface.read" -> surfaceRead(args)
                "ctx.surface.json" -> surfaceJson(args)
                "ctx.auth.ensureSession" -> authEnsureSession(args)
                "ctx.storage.get" -> storageGet(args)
                "ctx.storage.set" -> storageSet(args)
                "ctx.storage.remove" -> storageRemove(args)
                "ctx.storage.clear" -> storageClear()
                "ctx.storage.quota" -> storageQuota()
                "ctx.log.d", "ctx.log.i", "ctx.log.w", "ctx.log.e" ->
                    log(name.substringAfterLast('.'), args.stringOrNull(0), args.stringOrNull(1))
                "ctx.pluginId" -> PluginJson.quote(pluginId)
                else -> HostFunctionDispatcher.error("unknown host function: $name")
            }
        } catch (e: Exception) {
            // 宿主函数内部异常不能让 JS 侧收到裸异常信息（可能含路径等细节），
            // 只回传一句可读原因
            HostFunctionDispatcher.error(e.message ?: "host call failed")
        }
    }

    // ---------- 凭据 ----------

    private fun credentialGet(slot: String?): String {
        if (slot.isNullOrBlank()) {
            return HostFunctionDispatcher.error("credentials.get 需要 slot")
        }
        val value = runBlocking { pluginContext.credentials.get(slot) }
        return if (value == null) "null" else PluginJson.quote(value)
    }

    /**
     * 写入或删除一个凭据槽位。
     *
     * 与 [credentialPut] 的唯一区别是 `null` 表示**删除**：插件登出时要清掉
     * 整个槽位，用 `put(slot, "")` 会留下一个空串，下次 `get` 拿到的不是 null，
     * 「有没有登录过」这个判断就永远为真。
     */
    private fun credentialSet(slot: String?, value: String?): String {
        if (slot.isNullOrBlank()) {
            return HostFunctionDispatcher.error("credentials.set 需要 slot")
        }
        if (value == null) {
            runBlocking { pluginContext.credentials.remove(slot) }
        } else {
            runBlocking { pluginContext.credentials.put(slot, value) }
        }
        return "null"
    }

    private fun credentialPut(slot: String?, value: String?): String {
        if (slot.isNullOrBlank()) {
            return HostFunctionDispatcher.error("credentials.put 需要 slot")
        }
        runBlocking { pluginContext.credentials.put(slot, value.orEmpty()) }
        return "null"
    }

    private fun credentialRemove(slot: String?): String {
        if (slot.isNullOrBlank()) {
            return HostFunctionDispatcher.error("credentials.remove 需要 slot")
        }
        runBlocking { pluginContext.credentials.remove(slot) }
        return "null"
    }

    private fun credentialClear(): String {
        runBlocking { pluginContext.credentials.clear() }
        return "null"
    }

    // ---------- 文件 ----------

    /**
     * 读插件私有目录下的文本文件。
     *
     * 只允许相对路径：插件拿不到 `..` 之类的越权入口，
     * 目录穿越在接口层就不可表达。
     */
    private fun fileRead(path: String?): String {
        val file = safeFile(path) ?: return "null"
        if (!file.exists() || !file.isFile) return "null"
        return PluginJson.quote(file.readText())
    }

    private fun fileWrite(path: String?, text: String?): String {
        val file = safeFile(path)
            ?: return HostFunctionDispatcher.error("files.write 需要合法的相对路径")
        writeAtomically(file, text.orEmpty().toByteArray(Charsets.UTF_8))
        return "null"
    }

    /**
     * 原子写：先写同目录临时文件，再改名覆盖。
     *
     * 插件把 `ctx.files` 当状态文件用（同步游标、草稿）。直接截断写，
     * 进程在写入中途被杀就会留下半截 JSON，下次启动只能按「状态损坏」重置，
     * 等于丢单。临时文件 + `ATOMIC_MOVE` 保证读到的要么是完整旧值、
     * 要么是完整新值；文件系统不支持原子移动时退回普通替换。
     */
    private fun writeAtomically(file: java.io.File, bytes: ByteArray) {
        file.parentFile?.mkdirs()
        val temp = java.io.File(file.parentFile, ".${file.name}.${System.nanoTime()}.tmp")
        try {
            temp.writeBytes(bytes)
            java.nio.file.Files.move(
                temp.toPath(),
                file.toPath(),
                java.nio.file.StandardCopyOption.REPLACE_EXISTING,
                java.nio.file.StandardCopyOption.ATOMIC_MOVE,
            )
        } catch (e: Exception) {
            temp.delete()
            file.writeBytes(bytes)
        }
    }

    private fun fileList(): String {
        val names = java.io.File(pluginContext.filesDirPath).listFiles()?.map { it.name }.orEmpty()
        return PluginJsonArray(names).toString()
    }

    /**
     * 读二进制文件，以 base64 字符串交给 JS。
     *
     * ## 为什么文本读法不够
     *
     * [fileRead] 用 `readText()`，遇到非 UTF-8 字节会替换成 `�`，**不可逆**。
     * 插件要缓存一张图片、一段 protobuf、或一份签名后的二进制包时，
     * 用文本读法拿到的内容已经损坏，而且不会报错——写回去才发现坏了。
     *
     * ## 为什么是 base64 而不是 Uint8Array
     *
     * 宿主函数与 JS 之间只传 JSON 文本，二进制过不去。
     * base64 的膨胀（+33%）对插件级文件（几十 KB）可以接受；
     * 真有几十 MB 的二进制需求，那已经超出插件该做的事。
     *
     * 用法：`ctx.codec.base64Decode(ctx.files.readBase64('a.bin'))` 得到字节数组。
     */
    private fun fileReadBase64(path: String?): String {
        val file = safeFile(path) ?: return "null"
        if (!file.exists() || !file.isFile) return "null"
        return PluginJson.quote(java.util.Base64.getEncoder().encodeToString(file.readBytes()))
    }

    /**
     * 把 base64 字符串解码后写进二进制文件。
     *
     * 解码失败必须报错而不是写空文件：写一个空文件会让下次读取拿到
     * 「文件存在但内容为空」，看起来像数据丢了，而不是调用参数错了。
     */
    private fun fileWriteBase64(path: String?, base64: String?): String {
        val file = safeFile(path)
            ?: return HostFunctionDispatcher.error("files.writeBase64 需要合法的相对路径")
        val bytes = try {
            java.util.Base64.getDecoder().decode(base64.orEmpty())
        } catch (e: IllegalArgumentException) {
            return HostFunctionDispatcher.error("files.writeBase64 的 base64 内容非法")
        }
        writeAtomically(file, bytes)
        return "null"
    }

    /**
     * 把相对路径解析到插件私有目录内。
     *
     * 规范化后必须仍在插件私有目录之下，否则返回 null——
     * 这是防止插件读写宿主其它文件的关键检查。
     */
    private fun safeFile(path: String?): java.io.File? {
        if (path.isNullOrBlank()) return null
        val root = java.io.File(pluginContext.filesDirPath).canonicalFile
        val target = java.io.File(root, path).canonicalFile
        val rootPath = root.path + java.io.File.separator
        return if (target.path == root.path || target.path.startsWith(rootPath)) target else null
    }

    // ---------- 插件私有小数据 ----------

    /**
     * `storage.json` 的一条记录。
     *
     * [updatedAt] 落盘为 `u` 字段；全量重写时原样保留其他条目的时间戳，
     * 只有真正被写的那条会更新。
     */
    private class StorageEntry(val value: String, val updatedAt: Long)

    /** `ctx.storage.get(key)`：没设置过返回 null。 */
    private fun storageGet(args: PluginJsonArray): String {
        val key = args.optStringOrNull(0)?.takeIf { isValidStorageKey(it) }
            ?: return storageKeyError("storage.get")
        val entry = readStorageEntries()[key] ?: return "null"
        return PluginJson.quote(entry.value)
    }

    /** `ctx.storage.set(key, value)`：value 必须是字符串，key 与配额不合规时抛错。 */
    private fun storageSet(args: PluginJsonArray): String {
        val key = args.optStringOrNull(0)?.takeIf { isValidStorageKey(it) }
            ?: return storageKeyError("storage.set")
        val value = args.optStringOrNull(1)
            ?: return HostFunctionDispatcher.error("storage.set 的 value 必须是字符串")
        val valueBytes = value.toByteArray(Charsets.UTF_8).size
        if (valueBytes > STORAGE_VALUE_LIMIT_BYTES) {
            return HostFunctionDispatcher.error(
                "storage.set 的单条数据超过 ${STORAGE_VALUE_LIMIT_BYTES / 1024} KiB 上限" +
                    "（当前 $valueBytes 字节）"
            )
        }
        val entries = readStorageEntries()
        // 覆盖同名 key 时先扣掉旧值占用，避免「改小一点也报超限」
        val previous = entries[key]?.value?.toByteArray(Charsets.UTF_8)?.size?.toLong() ?: 0L
        val next = storageUsedBytes(entries) - previous + valueBytes
        if (next > STORAGE_LIMIT_BYTES) {
            return HostFunctionDispatcher.error(
                "插件私有存储超过 1 MiB 上限（写入后 $next 字节），请先 remove 或 clear"
            )
        }
        entries[key] = StorageEntry(value, System.currentTimeMillis())
        writeStorageEntries(entries)
        return "null"
    }

    /** `ctx.storage.remove(key)`：不存在也算成功。 */
    private fun storageRemove(args: PluginJsonArray): String {
        val key = args.optStringOrNull(0)?.takeIf { isValidStorageKey(it) }
            ?: return storageKeyError("storage.remove")
        val entries = readStorageEntries()
        if (entries.remove(key) != null) writeStorageEntries(entries)
        return "null"
    }

    /** `ctx.storage.clear()`：清空本插件实例的全部小数据。 */
    private fun storageClear(): String {
        writeStorageEntries(LinkedHashMap())
        return "null"
    }

    /** `ctx.storage.quota()`：`{ used, limit }`，单位字节。 */
    private fun storageQuota(): String {
        val used = storageUsedBytes(readStorageEntries())
        return PluginJsonObject().apply {
            put("used", used)
            put("limit", STORAGE_LIMIT_BYTES)
        }.toString()
    }

    /** `storage.json`：插件私有目录下唯一一个文件，作用域天然是 pid + instanceId。 */
    private fun storageFile(): java.io.File =
        java.io.File(pluginContext.filesDirPath, STORAGE_FILE_NAME)

    /**
     * 读取 `entries`；文件缺失或内容损坏一律按空表处理。
     *
     * 不把解析错误抛给插件：磁盘写满、旧版本残留都可能让它读不出来，
     * 「当作没有这条数据」比「整个插件调用失败」更容易自愈。
     */
    private fun readStorageEntries(): LinkedHashMap<String, StorageEntry> {
        val entries = LinkedHashMap<String, StorageEntry>()
        val file = storageFile()
        if (!file.isFile) return entries
        val doc = runCatching { PluginJsonObject(file.readText()) }.getOrNull() ?: return entries
        val raw = doc.optJSONObject("entries") ?: return entries
        raw.keys().forEach { key ->
            val item = raw.optJSONObject(key) ?: return@forEach
            // 没有 v 字段的脏条目直接忽略，避免把损坏数据当空串返回
            if (!item.has("v")) return@forEach
            entries[key] = StorageEntry(item.optString("v"), item.optLong("u", 0L))
        }
        return entries
    }

    /** 整表重写：条目量小（配额 1 MiB），全量写比增量维护简单且不会出现半表。 */
    private fun writeStorageEntries(entries: Map<String, StorageEntry>) {
        val raw = PluginJsonObject()
        entries.forEach { (key, entry) ->
            raw.put(
                key,
                PluginJsonObject().apply {
                    put("v", entry.value)
                    put("u", entry.updatedAt)
                },
            )
        }
        val doc = PluginJsonObject().apply {
            put("version", STORAGE_FILE_VERSION)
            put("entries", raw)
        }
        writeAtomically(storageFile(), doc.toString().toByteArray(Charsets.UTF_8))
    }

    /** 已用字节数：所有 value 的 UTF-8 字节数之和（与 Rust 端口径一致）。 */
    private fun storageUsedBytes(entries: Map<String, StorageEntry>): Long =
        entries.values.sumOf { it.value.toByteArray(Charsets.UTF_8).size.toLong() }

    private fun isValidStorageKey(key: String): Boolean = STORAGE_KEY_REGEX.matches(key)

    private fun storageKeyError(method: String): String =
        HostFunctionDispatcher.error("$method 的 key 不合法：$STORAGE_KEY_RULE")

    // ---------- 宿主驱动任务 ----------

    /** `ctx.task.run({ kind, title, total?, unit?, cursor?, budgetMs? })` */
    private fun taskRun(args: PluginJsonArray): String {
        val runtime = taskRuntimeProvider?.invoke()
            ?: return HostFunctionDispatcher.error("当前端暂不支持插件后台任务，请在详情页分批执行")
        val options = args.optJSONObject(0)
            ?: return HostFunctionDispatcher.error("task.run 需要选项对象")
        val kind = options.optString("kind").trim()
        if (kind.isEmpty()) return HostFunctionDispatcher.error("task.run 需要 kind")
        val title = options.optString("title").trim().ifEmpty { kind }
        val total = if (options.has("total") && !options.isNull("total")) {
            options.optLong("total", 0)
        } else {
            null
        }
        val request = PluginTaskRunOptions(
            kind = kind,
            title = title,
            total = total,
            unit = options.optString("unit"),
            cursor = options.optString("cursor"),
            budgetMs = options.optLong("budgetMs", 5_000).coerceIn(500, 30_000),
        )
        return try {
            val id = runtime.start(pluginContext, request)
            "{\"id\":$id}"
        } catch (e: Exception) {
            HostFunctionDispatcher.error(e.message ?: "启动任务失败")
        }
    }

    /** `ctx.task.status(id)`；未登记返回 null */
    private fun taskStatus(args: PluginJsonArray): String {
        val runtime = taskRuntimeProvider?.invoke() ?: return "null"
        val id = (args.opt(0) as? Number)?.toLong() ?: 0L
        if (id <= 0L) return "null"
        val snapshot = runtime.snapshot(id) ?: return "null"
        val total = snapshot.total?.toString() ?: "null"
        val message = snapshot.message?.let { PluginJson.quote(it) } ?: "null"
        return "{\"id\":${snapshot.id},\"running\":${snapshot.running}," +
            "\"done\":${snapshot.done},\"total\":$total,\"message\":$message," +
            "\"failed\":${snapshot.failed},\"cancelled\":${snapshot.cancelled}}"
    }

    // ---------- 页面读取 ----------

    /**
     * `ctx.surface.read(spec)`：声明式读取当前沉浸页。
     *
     * 与宿主桥方法 `surface.read` 共用同一份实现（Android 是独立容器的 WebView），
     * 这里只做宿主侧三件事：
     * 1. manifest 必须显式声明 `ctx.surface.read`；
     * 2. 当前平台必须接入了读取通道；
     * 3. 规格必须是对象（具体字段白名单由平台实现校验）。
     *
     * 读取可能要等页面节点出现（最多 3 秒），因此走 [hostAsyncRunner] 返回挂起
     * Promise；没有运行时接线（单测）时退回同步等待，保持可测性。
     */
    private fun surfaceRead(args: PluginJsonArray): String {
        if (!surfaceReadDeclared) {
            return HostFunctionDispatcher.error(
                "未在 manifest.requires 声明 ${HostCapabilities.CTX_SURFACE_READ}，不能读取页面"
            )
        }
        val provider = surfaceReadProvider
            ?: return HostFunctionDispatcher.error("当前平台不支持页面读取")
        val spec = args.optJSONObject(0)
            ?: return HostFunctionDispatcher.error("surface.read 需要读取规格对象")
        val specJson = spec.toString()
        val call: suspend () -> String = { decodeReadEnvelope(provider(pluginId, specJson)) }
        val runner = hostAsyncRunner
            ?: return try {
                runBlocking { call() }
            } catch (e: Exception) {
                HostFunctionDispatcher.error(e.message ?: "页面读取失败")
            }
        return runner(call)
    }

    /**
     * 把平台信封收敛成插件可见的结果。
     *
     * 成功只下发 `data` 数组；失败抛异常（经 hostAsync 变成 Promise reject），
     * 与 `ctx.http.*` 的失败语义一致——插件在 catch 里回落到站点 API。
     */
    private fun decodeReadEnvelope(raw: String): String {
        val envelope = runCatching { PluginJsonObject(raw) }.getOrNull()
            ?: throw IllegalStateException("页面读取返回了无法解析的结果")
        if (!envelope.optBoolean("ok", false)) {
            throw IllegalStateException(
                envelope.optString("error").ifBlank { "页面读取失败" }
            )
        }
        return envelope.optJSONArray("data")?.toString() ?: "[]"
    }

    /**
     * `ctx.surface.json(spec)`：在插件自己的沉浸页里发起同源 GET，取回 JSON。
     *
     * ## 为什么需要它
     *
     * 有些站点（linux.do 等）用 Cloudflare 把人挡在外面：`ctx.http` 从宿主进程直连
     * 是「机器客户端」，指纹不符直接被 403。而 WebView 顶层导航发出的同源请求带着
     * 真实浏览器指纹和站点自己的 `cf_clearance`，能正常拿到 JSON。
     *
     * ## 宿主强制约束
     *
     * 1. 只允许 `manifest.httpAllowlist` 内的站点（防越权与 SSRF）；
     * 2. 只允许 GET（写操作一律拒绝，避免插件借用户身份改数据）；
     * 3. 有响应大小/超时/限流上限，具体数值由平台实现。
     *
     * 入参 `{ url, waitFor? }`；`waitFor` 是可选选择器，等页面出现该节点再请求。
     * 成功下发 `data`（任意 JSON），失败抛异常（经 hostAsync 变 Promise reject）。
     */
    private fun surfaceJson(args: PluginJsonArray): String {
        if (!surfaceJsonDeclared) {
            return HostFunctionDispatcher.error(
                "未在 manifest.requires 声明 ${HostCapabilities.CTX_SURFACE_JSON}，不能取页面数据"
            )
        }
        val provider = surfaceJsonProvider
            ?: return HostFunctionDispatcher.error("当前平台不支持在沉浸页取数据")
        val spec = args.optJSONObject(0)
            ?: return HostFunctionDispatcher.error("surface.json 需要规格对象 {url}")
        if (spec.optString("url").isBlank()) {
            return HostFunctionDispatcher.error("surface.json 需要 url")
        }
        val specJson = spec.toString()
        val call: suspend () -> String = { decodeJsonEnvelope(provider(pluginId, specJson)) }
        val runner = hostAsyncRunner
            ?: return try {
                runBlocking { call() }
            } catch (e: Exception) {
                HostFunctionDispatcher.error(e.message ?: "取页面数据失败")
            }
        return runner(call)
    }

    /**
     * 收敛同源 GET 的信封：成功原样下发 `data`（站点返回什么插件就拿到什么），
     * 失败抛异常。
     *
     * 不能像 [decodeReadEnvelope] 那样假定 `data` 是数组——JSON 接口外层常常是对象
     * `{code:0,data:{...}}`，强行转数组会把内容丢掉。
     */
    private fun decodeJsonEnvelope(raw: String): String {
        val envelope = runCatching { PluginJsonObject(raw) }.getOrNull()
            ?: throw IllegalStateException("取页面数据返回了无法解析的结果")
        if (!envelope.optBoolean("ok", false)) {
            throw IllegalStateException(
                envelope.optString("error").ifBlank { "取页面数据失败" }
            )
        }
        // opt() 返回原生值（对象/数组/字符串），toString 对对象/数组是 JSON 文本
        return envelope.opt("data")?.toString() ?: "null"
    }

    /**
     * `ctx.auth.ensureSession(spec)`：把沉浸页里已有的登录态同步到本插件的 HTTP 会话。
     *
     * ## 为什么是这个方向
     *
     * 用户已经在插件自己的沉浸页里登录过，那份 Cookie 存在 WebView 的
     * CookieManager；而 `ctx.http` 用的是宿主按插件派生出的独立 CookieJar。
     * 两套存储互不相通，于是「用户明明已登录，取‘我的’数据仍返回匿名」。
     * 这里只搬运**该插件白名单内站点自己那份** Cookie，不涉及宿主凭据，
     * 也不需要用户重新登录。
     *
     * ## 入参
     *
     * `{ origin?: string }`；`origin` 必须是 manifest `httpAllowlist` 中的站点，
     * 缺省取白名单第一个。返回值是状态对象而不是 Cookie 值——插件拿不到凭据原文，
     * 只能知道「是否已就绪」。
     *
     * 返回 `{ loggedIn: boolean, cookieNames: string[], reason?: string }`。
     * `loggedIn` 为 false 表示沉浸页还没有该站点的登录态，插件应引导用户去登录；
     * 平台不支持/站点越权等硬失败才 reject。
     */
    private fun authEnsureSession(args: PluginJsonArray): String {
        if (!authEnsureSessionDeclared) {
            return HostFunctionDispatcher.error(
                "未在 manifest.requires 声明 ${HostCapabilities.CTX_AUTH_ENSURE_SESSION}，不能同步登录态"
            )
        }
        val provider = authEnsureSessionProvider
            ?: return HostFunctionDispatcher.error("当前平台不支持同步沉浸页登录态")
        val spec = args.optJSONObject(0)
        val origin = spec?.optString("origin")?.trim().orEmpty()
        val call: suspend () -> String = {
            decodeAuthEnvelope(provider(pluginId, origin.ifEmpty { null }))
        }
        val runner = hostAsyncRunner
            ?: return try {
                runBlocking { call() }
            } catch (e: Exception) {
                HostFunctionDispatcher.error(e.message ?: "同步登录态失败")
            }
        return runner(call)
    }

    /** 把登录态迁移信封收敛成插件可见结果；硬失败抛异常（经 hostAsync 变 Promise reject） */
    private fun decodeAuthEnvelope(raw: String): String {
        val envelope = runCatching { PluginJsonObject(raw) }.getOrNull()
            ?: throw IllegalStateException("同步登录态返回了无法解析的结果")
        if (!envelope.optBoolean("ok", false)) {
            throw IllegalStateException(
                envelope.optString("reason").ifBlank { "同步登录态失败" }
            )
        }
        val result = PluginJsonObject()
        result.put("loggedIn", envelope.optBoolean("loggedIn", false))
        result.put("cookieNames", envelope.optJSONArray("cookieNames") ?: PluginJsonArray())
        val reason = envelope.optString("reason")
        if (reason.isNotEmpty()) result.put("reason", reason)
        return result.toString()
    }

    // ---------- 历史指标 ----------

    private fun recentMetrics(metricKey: String?, days: Int): String {
        if (metricKey.isNullOrBlank()) {
            return HostFunctionDispatcher.error("recentMetrics 需要 metricKey")
        }
        val samples = runBlocking {
            pluginContext.recentMetrics(metricKey, days.coerceAtLeast(1))
        }
        val arr = PluginJsonArray()
        samples.forEach { s ->
            arr.put(
                PluginJsonObject().apply {
                    put("date", s.date)
                    // value 必须是数字：插件要拿它算均值、画趋势图，
                    // 下发字符串会让 `a.value + b.value` 变成字符串拼接
                    put("value", s.value)
                }
            )
        }
        return arr.toString()
    }

    /**
     * `ctx.metricSeries({ metricKey, days?, bucket?, agg? })`：时间桶聚合查询。
     *
     * 数据源复用 [PluginContext.recentMetrics]，因此天然只读本插件、只读已落库的指标；
     * 聚合与补零交给 [MetricBucketAggregator]，保证所有插件的趋势图口径一致。
     */
    private fun metricSeries(args: PluginJsonArray): String {
        val options = args.optJSONObject(0)
            ?: return HostFunctionDispatcher.error("metricSeries 需要 options 对象")
        val metricKey = options.optStringOrNull("metricKey")
            ?: return HostFunctionDispatcher.error("metricSeries 需要 metricKey")
        val days = options.optInt("days", DEFAULT_SERIES_DAYS).coerceIn(1, MAX_SERIES_DAYS)
        val bucket = when (options.optString("bucket", "day").lowercase()) {
            "day" -> MetricBucket.DAY
            "week" -> MetricBucket.WEEK
            "month" -> MetricBucket.MONTH
            "hour" -> return HostFunctionDispatcher.error(
                "metricSeries 不支持 hour 桶：指标按天聚合，无法还原小时颗粒度"
            )
            else -> return HostFunctionDispatcher.error("metricSeries 的 bucket 只能是 day/week/month")
        }
        val agg = when (options.optString("agg", "avg").lowercase()) {
            "avg" -> MetricAgg.AVG
            "min" -> MetricAgg.MIN
            "max" -> MetricAgg.MAX
            "sum" -> MetricAgg.SUM
            "count" -> MetricAgg.COUNT
            else -> return HostFunctionDispatcher.error(
                "metricSeries 的 agg 只能是 avg/min/max/sum/count"
            )
        }
        val samples = runBlocking { pluginContext.recentMetrics(metricKey, days) }
        val points = MetricBucketAggregator.aggregate(samples, days, bucket, agg)
        val arr = PluginJsonArray()
        points.forEach { point ->
            arr.put(
                PluginJsonObject().apply {
                    put("label", point.label)
                    put("value", point.value)
                }
            )
        }
        return arr.toString()
    }

    // ---------- 原始记录 ----------

    private fun reportRawRecords(args: PluginJsonArray): String {
        val metricKey = args.stringOrNull(0)
            ?: return HostFunctionDispatcher.error("reportRawRecords 需要 metricKey")

        val records = JsTypeConverter.toRawRecords(args.optJSONArray(1))
        // 日期缺省用本次采集日；显式传入则以其为准（按日回补历史时用）
        val date = args.stringOrNull(2).orEmpty().ifBlank { collectDate }

        runBlocking { pluginContext.reportRawRecords(metricKey, records, date) }
        return "null"
    }

    private fun reportMetricQueried(args: PluginJsonArray): String {
        val metricKey = args.stringOrNull(0)
            ?: return HostFunctionDispatcher.error("reportMetricQueried 需要 metricKey")
        val date = args.stringOrNull(1).orEmpty().ifBlank { collectDate }
        runBlocking { pluginContext.reportMetricQueried(metricKey, date) }
        return "null"
    }

    /**
     * `ctx.report(metricKey, value, at?)`：事件型指标的即时累加上报。
     *
     * 与 [reportRawRecords] 的区别：那个是「这次同步拿到的明细」，只在 fetch 内
     * 有意义；这个是「刚刚发生了一件事」，任意时刻都能调。会话完成一轮、
     * 任务失败一次，都走这条。
     */
    private fun report(args: PluginJsonArray): String {
        val metricKey = args.stringOrNull(0)
            ?: return HostFunctionDispatcher.error("report 需要 metricKey")
        val value = args.optDouble(1, Double.NaN)
        if (value.isNaN()) {
            return HostFunctionDispatcher.error("report 的 value 必须是数字")
        }
        val at = args.stringOrNull(2).orEmpty()
        runBlocking { pluginContext.report(metricKey, value, at) }
        return "null"
    }

    // ---------- 通知 ----------

    /**
     * `ctx.notify({ title, body, tag })`：插件主动发一条本地通知。
     *
     * ## 限频与同 tag 覆盖
     *
     * 每个插件每小时最多 [NOTIFY_LIMIT_PER_HOUR] 条：通知是最容易被滥用的能力，
     * 一个 bug 循环就能把用户的通知栏刷爆。同 `tag` 的通知复用同一个 id，
     * 新的一条覆盖旧的（「同步进度」这类就应该是覆盖而不是堆叠）。
     *
     * ## 返回值
     *
     * `{ "delivered": "weak" | "strong" | "none" }`，与 [Notifier] 的送达程度一致。
     * 被限频时返回 `{"delivered":"none","reason":"rate-limited"}`，**不抛错**：
     * 通知失败不该把插件的业务逻辑打断。
     */
    private fun notify(args: PluginJsonArray): String {
        val notifier = notifierProvider?.invoke()
            ?: return HostFunctionDispatcher.error("当前端不支持通知")
        val options = args.optJSONObject(0)
            ?: return HostFunctionDispatcher.error("notify 需要一个选项对象")
        val title = options.optString("title").trim()
        if (title.isEmpty()) return HostFunctionDispatcher.error("notify 需要 title")
        val body = options.optString("body")
        val tag = options.optString("tag").trim()

        if (!allowNotify()) return """{"delivered":"none","reason":"rate-limited"}"""

        val level = runBlocking {
            notifier.notify(
                NotificationRequest(
                    id = notificationId(tag),
                    title = title,
                    body = body,
                    channelId = NOTIFY_CHANNEL_ID,
                    // 插件通知不是用户配置的提醒档位，统一走普通档
                    important = false,
                    // 点击回到应用；带 `#实例` 时宿主直接打开对应账号的详情页
                    payload = if (instanceId.isEmpty()) {
                        "plugin:$pluginId"
                    } else {
                        "plugin:$pluginId#$instanceId"
                    },
                ),
            )
        }
        return """{"delivered":"${level.token()}"}"""
    }

    /** 滑动窗口限频：只保留最近一小时内的时间戳 */
    private fun allowNotify(): Boolean {
        val now = System.currentTimeMillis()
        synchronized(notifyTimes) {
            while (notifyTimes.isNotEmpty() && now - notifyTimes.first() > NOTIFY_WINDOW_MS) {
                notifyTimes.removeFirst()
            }
            if (notifyTimes.size >= NOTIFY_LIMIT_PER_HOUR) return false
            notifyTimes.addLast(now)
            return true
        }
    }

    /**
     * 通知 id。
     *
     * 有 `tag` 时按「插件 + tag」取稳定哈希，保证同 tag 覆盖；没有 tag 时用自增序号，
     * 每条都是独立通知。取正数是因为 `NotificationRequest.id` 最终会变成
     * `PendingIntent` 的 requestCode，负数在部分 ROM 上表现不一致。
     */
    private fun notificationId(tag: String): Int = synchronized(notifyTimes) {
        // 账号实例也进哈希：同插件两个账号用同一个 tag 时不会互相覆盖
        val scope = if (instanceId.isEmpty()) "plugin:$pluginId" else "plugin:$pluginId#$instanceId"
        val raw = if (tag.isNotEmpty()) {
            "$scope:$tag"
        } else {
            "$scope:${notifySeq++}"
        }
        raw.hashCode() and Int.MAX_VALUE
    }

    private fun DeliveryLevel.token(): String = when (this) {
        DeliveryLevel.NONE -> "none"
        DeliveryLevel.WEAK -> "weak"
        DeliveryLevel.STRONG -> "strong"
    }

    // ---------- 扫码 ----------

    /**
     * `ctx.barcode.scan(continuous?)`：调起平台扫码界面。
     *
     * 返回条码字符串；用户取消返回 `null`（不是错误）；平台没有扫码能力时
     * 返回可读错误。权限被拒等失败由平台实现抛异常，经 [invoke] 的统一兜底
     * 转成可读原因。
     *
     * **异步语义**：必须返回挂起 Promise，不能同步等相机。
     * 扫码耗时取决于用户，3 秒的同步预算会把整个 onAction 判成死循环丢弃。
     */
    private fun scanBarcode(continuous: Boolean): String {
        val provider = barcodeProvider
            ?: return HostFunctionDispatcher.error("当前平台不支持扫码")
        val runner = hostAsyncRunner
            // 没有运行时接线（单测直接调桥接）：退回同步等待，保持旧行为
            ?: return runBlocking { codeToJson(provider(continuous)) }
        return runner { codeToJson(provider(continuous)) }
    }

    /** 扫码结果转 resolve 值：取消（null）用 JSON null，条码本身要加引号 */
    private fun codeToJson(code: String?): String =
        if (code == null) "null" else PluginJson.quote(code)

    // ---------- 日志 ----------

    private fun log(level: String, tag: String?, message: String?): String {
        // 插件日志统一加前缀，便于在宿主日志里筛出是哪个插件说的话
        val safeTag = tag.orEmpty().ifBlank { "JsPlugin" }
        val line = "[$safeTag] ${message.orEmpty()}"
        AppLogBridge.log(level, pluginId, line)
        return "null"
    }

    // ---------- 工具 ----------

    private fun PluginJsonArray.stringOrNull(index: Int): String? {
        if (index < 0 || index >= length()) return null
        if (isNull(index)) return null
        return optStringOrNull(index)?.ifBlank { null }
    }

    companion object {
        /**
         * 插件通知使用的通道标识。
         *
         * Android 8+ 必须先建通道才有通知；实现方按这个 id 建一次即可
         * （见 `AndroidNotifier.ensureChannel`）。桌面端忽略通道概念。
         */
        const val NOTIFY_CHANNEL_ID = "lifeboard_plugin"

        /** 每插件每小时的发送上限 */
        private const val NOTIFY_LIMIT_PER_HOUR = 10

        /** 限频窗口 */
        private const val NOTIFY_WINDOW_MS = 60 * 60 * 1000L

        /** `ctx.metricSeries` 的默认窗口天数 */
        private const val DEFAULT_SERIES_DAYS = 30

        /** `ctx.metricSeries` 的窗口上限：约一年，避免一次查询把整段历史拉出来 */
        private const val MAX_SERIES_DAYS = 366

        /** 插件小数据存储文件名（与桌面端逐字一致） */
        const val STORAGE_FILE_NAME = "storage.json"

        /** `storage.json` 的结构版本 */
        private const val STORAGE_FILE_VERSION = 1

        /** key 规则：与 Rust / `ctx.d.ts` 声明一致 */
        private val STORAGE_KEY_REGEX = Regex("[A-Za-z0-9._-]{1,128}")

        /** key 不合规时的可读原因 */
        private const val STORAGE_KEY_RULE = "只允许字母、数字、点、下划线、连字符，长度 1~128"

        /** 单条 value 的字节上限（64 KiB） */
        private const val STORAGE_VALUE_LIMIT_BYTES = 64 * 1024

        /** 单插件实例的总量上限（1 MiB） */
        private const val STORAGE_LIMIT_BYTES = 1024L * 1024
    }
}

/**
 * 把 JS 插件的日志接到宿主日志体系。
 *
 * 单独一层是为了让 [JsPluginContextBridge] 能在纯 JVM 单测里跑，
 * 不必拉起 Android 的 Log。
 */
object AppLogBridge {
    fun log(level: String, pluginId: String, message: String) {
        val line = "[$pluginId] $message"
        when (level.lowercase()) {
            "d" -> AppLogger.debug(line)
            "i" -> AppLogger.info(line)
            "w" -> AppLogger.warn(line)
            else -> AppLogger.error(line)
        }
    }
}
