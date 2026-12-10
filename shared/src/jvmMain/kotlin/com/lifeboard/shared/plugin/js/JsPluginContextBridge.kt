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

    /** 注册到 JS 的函数名清单，交给 [JsRuntime.registerHostFunctions]。 */
    fun functionNames(): List<String> = JsHostFunctions.CONTEXT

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
