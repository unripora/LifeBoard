package com.lifeboard.shared.plugin.js

import com.lifeboard.plugin.api.CredentialSpec
import com.lifeboard.plugin.api.MetricSpec
import com.lifeboard.shared.repository.DatasetLimits
import com.lifeboard.shared.plugin.PluginActionInfo
import com.lifeboard.shared.plugin.PluginScheduleInfo
import com.lifeboard.shared.plugin.PluginDatasetConsumptionInfo
import com.lifeboard.shared.plugin.PluginDatasetDeclarationInfo
import com.lifeboard.shared.plugin.PluginPackageInfo
import com.lifeboard.shared.plugin.fs.PluginFileSystem
import com.lifeboard.shared.plugin.json.PluginJsonObject
import java.security.MessageDigest

/**
 * `.jsplugin` 包里的 `manifest.json`。
 *
 * ## 与 APK manifest 的区别
 *
 * APK 的元数据由 Android 系统解析，包名、版本、签名都由系统保证；
 * JS 包是自己解 ZIP 读 JSON，**没有任何系统级保证**，因此：
 *
 * 1. 每个字段都要校验，缺失或格式错就拒绝加载，不能带着半份元数据继续跑；
 * 2. 签名是「包内文件的 SHA-256」，只能防传输被改，防不了作者本人作恶——
 *    信任弹窗的措辞必须体现这个强度差异，不能和 APK 签名混为一谈。
 *
 * ## 身份
 *
 * [packageName][id] 用 manifest 的 `id`。它同时是落库用的 pluginId，
 * 因此必须满足 `SourceRef` 的约束：不含 `:`。
 */
data class JsPluginManifest(
    val id: String,
    val name: String,
    val version: String,
    val versionCode: Long,
    val apiVersion: Int,
    val entry: String,
    val metrics: List<MetricSpec>,
    val credentialSpec: CredentialSpec,
    /** manifest 自称的内容哈希（发布者计算），可为空表示未声明 */
    val declaredHash: String? = null,
    /**
     * 插件要信任的自签 CA 的 SHA-256 指纹（小写十六进制）。
     *
     * 为空表示只用系统信任库。声明了它，插件就能连自签证书的局域网服务
     * （例如电脑上的 DSH 移动网关），而其余证书一律拒绝——见 [_pluginTls]。
     */
    val pinnedCaSha256: String? = null,
    val description: String? = null,
    val author: String? = null,
    val homepage: String? = null,
    val defaultTabName: String? = null,
    val tabIcon: String? = null,
    /** 包内图标路径（`web/logo.png` 这类）；未声明为 null，读取失败也只忽略图标 */
    val logo: String? = null,
    /**
     * 插件声明的生命周期策略；缺省 [PluginLifecycle.ON_DEMAND]。
     *
     * 这是**声明**，宿主还会按常驻名额、全局预算和回收开关决定实际授予的策略，
     * 见 [PluginRuntimePolicy]。
     */
    val lifecycle: PluginLifecycle = PluginLifecycle.DEFAULT,
    /**
     * manifest 是否**显式声明**了 `lifecycle`。
     *
     * 必须与 [lifecycle] 分开：缺省值也是 `onDemand`，但"没写"和"写了 onDemand"
     * 的信任程度完全不同。没写的旧包可能依赖模块级状态活着，自动回收会让它
     * 凭空丢状态——所以只有显式声明的才允许被自动回收。
     */
    val lifecycleDeclared: Boolean = false,
    /**
     * 按需释放的空闲阈值（秒），仅 `onDemand` 生效。
     *
     * 缺省 300，合法范围 [60, 3600]；越界整数夹取并告警。
     */
    val idleTimeoutSec: Int = PluginLifecycle.DEFAULT_IDLE_SECONDS,
    /**
     * 插件显式声明的必需宿主能力。
     *
     * 空表示不校验（缺省行为）；非空时每一项都必须被宿主满足，否则在执行入口前拒载。
     * 名称精确匹配，如 `runtime.lifecycle`、`contract.loginIntent`、`ctx.files.write`。
     */
    val requires: List<String> = emptyList(),
    /**
     * iframe 网页（M7）可以通过宿主 `http.fetch` 访问的域名白名单。
     *
     * 空表示**禁止联网**：新能力默认收紧，作者显式声明后才放行。
     * 条目是主机名（`example.com`）或以 `*.` 开头的子域通配（`*.example.com`），
     * 不接受协议、端口或路径——那些会让「这个域名能不能访问」变得含糊。
     */
    val httpAllowlist: List<String> = emptyList(),
    /**
     * manifest 声明的外部网页（`web.external`）。
     *
     * 用于 `purpose:'view'` 的旧行为：普通卡片/详情页直接加载该地址。
     * 地址必须是本机/私网 http(s)，或命中本 manifest 的 [httpAllowlist]；
     * 且不能是宿主自身 origin。
     */
    val webExternal: String? = null,
    /**
     * manifest 声明的沉浸页皮肤（`surface.skin`，M3）。
     *
     * 未声明时为 null；声明了就必须合法，否则整个包拒载——
     * 与 Rust `parse_surface_skin` 同一口径，避免同一份包两端装得上/装不上。
     */
    val surfaceSkin: JsSurfaceSkin? = null,
    /** manifest 声明的宿主外框视觉（`surface.effects`，M8）；未声明为 null。 */
    val surfaceEffects: JsSurfaceEffects? = null,
    /** manifest 声明的控件位置（`surface.chrome`，M8）；未声明为 null。 */
    val surfaceChrome: JsSurfaceChrome? = null,
    /** manifest 声明的后台采集周期（`schedule`）；未声明为 null。 */
    val schedule: JsPluginSchedule? = null,
    /** provider 声明的数据集；不声明则为空。 */
    val datasets: List<JsDatasetDeclaration> = emptyList(),
    /** consumer 声明的数据集依赖；不声明则为空。 */
    val consumes: List<JsDatasetConsumption> = emptyList(),
    /** 任务编排可调用的动作目录；不声明则为空。 */
    val actions: List<JsActionDeclaration> = emptyList(),
) {

    /**
     * 转换成通用的包元数据，供加载器与信任体系使用。
     *
     * @param actualHash 解包后实际计算出的内容哈希。
     *   作为签名指纹使用——这样「同一插件换了内容」就会被识别成换签名，
     *   触发重新信任，与 APK 的「换证书必须重新信任」语义对齐
     */
    fun toPackageInfo(actualHash: String): JsPluginPackageInfo = JsPluginPackageInfo(
        packageName = id,
        versionCode = versionCode,
        versionName = version,
        signatureHashes = if (actualHash.isBlank()) emptyList() else listOf(actualHash.uppercase()),
        manifest = this,
    )

    companion object {
        /** manifest.json 在包内的固定位置 */
        const val MANIFEST_NAME = "manifest.json"

        /** 入口脚本默认名 */
        const val DEFAULT_ENTRY = "main.js"

        /**
         * `pinnedCaSha256` 的哨兵值：指纹由运行时提供。
         *
         * 用于「一个包分发给多个用户」：每台电脑的 dsh-mobile 都会生成自己的 CA，
         * 指纹无法预先写进包。插件改为从用户粘贴的配对链接里取 `instance=`
         * （网关把它设为 CA 指纹），再交给 `ctx.http.trustCa` 比对。
         *
         * 安全强度不降低：指纹仍由用户从自己电脑取得、带外交给 App，
         * 中间人伪造的证书算不出这个指纹。
         */
        const val PINNED_CA_RUNTIME = "runtime"

        /**
         * 规范化一条白名单条目；非法返回 null。
         *
         * manifest 解析与「插件详情页覆盖白名单」共用这一份规则：
         * 只接受主机名或以 `*.` 开头的子域通配，不接受协议、端口、路径。
         *
         * 与 Rust `proxy::policy::normalize_allowlist_entry` 逐条对齐：去掉 `*.` 前缀后的
         * 域名不能为空，不能含空白、`/`、`\`、`:`，也不能以 `.` 开头或结尾
         * （`.example.com`、`example.com.`、`*..example.com` 都拒绝）。
         * 两端规则不一致会出现同一份 manifest 在一端能装、另一端拒载。
         */
        fun normalizeAllowlistEntry(raw: String): String? {
            val normalized = raw.trim().lowercase()
            if (normalized.isEmpty() || normalized.any { it.isWhitespace() }) return null
            val domain = normalized.removePrefix("*.")
            if (domain.isEmpty() || domain.contains('/') || domain.contains('\\') || domain.contains(':')) {
                return null
            }
            if (domain.startsWith('.') || domain.endsWith('.')) return null
            return normalized
        }

        /**
         * 皮肤契约版本：参与声明摘要，修改注入/授权语义时必须升级。
         * 与 Rust `plugins::package::SKIN_CONTRACT` 必须一致。
         */
        const val SKIN_CONTRACT = "contract.surfaceSkin.v1"

        /** 皮肤资源目录；路径必须落在这里 */
        const val SURFACE_DIR = "surface/"

        /**
         * 规范化皮肤路径；非法时通过 [onError] 回传原因并返回 null。
         *
         * 与 Rust `normalize_skin_path` 逐条对齐：长度、反斜杠、结尾斜杠、
         * 安全相对路径、目录前缀与扩展名。
         */
        private fun normalizeSkinPath(
            raw: String,
            extension: String,
            field: String,
            onError: (String) -> Unit,
        ): String? {
            if (raw.length > 512) {
                onError("surface.skin.$field 路径过长")
                return null
            }
            if (raw.contains('\\') || raw.endsWith('/')) {
                onError("surface.skin.$field 必须是规范相对路径：\"$raw\"")
                return null
            }
            val safe = raw.isNotBlank() &&
                !raw.startsWith("/") &&
                !raw.startsWith("\\") &&
                !raw.contains("..") &&
                !raw.contains(':')
            if (!safe || !raw.startsWith(SURFACE_DIR)) {
                onError("surface.skin.$field 必须位于 $SURFACE_DIR 下且不能是绝对路径或含 ..：\"$raw\"")
                return null
            }
            if (raw.substringAfterLast('.', "").lowercase() != extension) {
                onError("surface.skin.$field 扩展名必须是 .$extension：\"$raw\"")
                return null
            }
            return raw
        }

        /**
         * 皮肤声明摘要：契约版本 + 规范化路径。
         *
         * **字节级算法与 Rust `skin_declaration_digest` 完全一致**，
         * 否则 Android 端算出的摘要与核心快照对不上，皮肤会被误判为「声明已变化」。
         */
        fun surfaceSkinDigest(script: String?, style: String?): String {
            val text = buildString {
                append(SKIN_CONTRACT)
                append('\n')
                append("script=")
                append(script ?: "")
                append('\n')
                append("style=")
                append(style ?: "")
                append('\n')
            }
            return MessageDigest.getInstance("SHA-256")
                .digest(text.toByteArray(Charsets.UTF_8))
                .joinToString("") { byte ->
                    (byte.toInt() and 0xFF).toString(16).padStart(2, '0')
                }
        }

        /** `surface.chrome` 允许的取值；与 Rust `SurfaceActionPlacement` 一致 */
        val SURFACE_PLACEMENTS = setOf(
            "top-right",
            "top-left",
            "bottom-right",
            "bottom-left",
            "hidden",
        )

        /**
         * 解析 `surface.effects`（M8）。
         *
         * 与 Rust `parse_surface_effects` 同一口径：整数越界、accent 不是 #RRGGBB 都抛异常，
         * 由调用方转成「包损坏」；未知字段忽略，便于以后加字段。
         */
        fun parseSurfaceEffects(surface: PluginJsonObject?): JsSurfaceEffects? {
            if (surface == null || !surface.has("effects") || surface.isNull("effects")) return null
            val effects = surface.optJSONObject("effects")
                ?: throw IllegalArgumentException("surface.effects 必须是对象")

            fun intOf(name: String, max: Int): Int? {
                if (!effects.has(name) || effects.isNull(name)) return null
                val value = when (val raw = effects.opt(name)) {
                    is Int -> raw
                    is Long -> raw.toInt().takeIf { it.toLong() == raw }
                    is Double -> raw.toInt().takeIf { it.toDouble() == raw }
                    else -> null
                } ?: throw IllegalArgumentException("surface.effects.$name 必须是整数")
                if (value < 0 || value > max) {
                    throw IllegalArgumentException("surface.effects.$name 必须在 0–$max 之间")
                }
                return value
            }

            val blur = intOf("blur", 24)
            val radius = intOf("radius", 32)
            val accent = if (!effects.has("accent") || effects.isNull("accent")) {
                null
            } else {
                val text = effects.optString("accent").trim()
                if (!Regex("^#[0-9a-fA-F]{6}$").matches(text)) {
                    throw IllegalArgumentException("surface.effects.accent 必须是 #RRGGBB：\"$text\"")
                }
                text.lowercase()
            }
            return JsSurfaceEffects(blur, radius, accent)
        }

        /**
         * 解析 `surface.chrome`（M8）。
         *
         * 不允许同时隐藏折叠与关闭：否则触屏用户没有退出入口。
         */
        fun parseSurfaceChrome(surface: PluginJsonObject?): JsSurfaceChrome? {
            if (surface == null || !surface.has("chrome") || surface.isNull("chrome")) return null
            val chrome = surface.optJSONObject("chrome")
                ?: throw IllegalArgumentException("surface.chrome 必须是对象")

            fun placement(name: String): String? {
                if (!chrome.has(name) || chrome.isNull(name)) return null
                val text = chrome.optString(name).trim()
                if (text !in SURFACE_PLACEMENTS) {
                    throw IllegalArgumentException(
                        "surface.chrome.$name 取值非法：\"$text\"" +
                            "（top-right / top-left / bottom-right / bottom-left / hidden）",
                    )
                }
                return text
            }

            val collapse = placement("collapse")
            val close = placement("close")
            if (collapse == "hidden" && close == "hidden") {
                throw IllegalArgumentException("surface.chrome 不能同时隐藏折叠与关闭按钮")
            }
            return JsSurfaceChrome(collapse, close)
        }

        /**
         * 解析 manifest。
         *
         * @return 成功返回 manifest；任何必需字段缺失或非法返回 null，
         *   由调用方转成「包损坏」的展示原因。
         *   需要具体原因时用 [parseDetailed]。
         */
        fun parse(json: String): JsPluginManifest? =
            (parseDetailed(json) as? ParseResult.Success)?.manifest

        /**
         * 解析 manifest 并给出失败原因。
         *
         * 与 [parse] 的区别只有「能不能说清为什么失败」：加载器与安装校验
         * 需要把原因展示给用户，而 `null` 只能汇成一句笼统的格式错误。
         */
        fun parseDetailed(json: String): ParseResult {            val o = runCatching { PluginJsonObject(json) }.getOrNull()
                ?: return ParseResult.Failure("manifest.json 不是合法 JSON")

            val id = o.optString("id").trim()
            // 落库 key 用 `PLUGIN_{id}:{metricKey}`，id 里出现 `:` 会让 key 无法反解
            if (id.isBlank()) return ParseResult.Failure("manifest 缺少 id")
            if (id.contains(':')) return ParseResult.Failure("manifest id 不能包含 ':'（当前为 \"$id\"）")

            val name = o.optString("name").ifBlank { id }
            val version = o.optString("version").ifBlank { "0.0.0" }
            val versionCode = o.optLong("versionCode", 0L).coerceAtLeast(0L)
            val apiVersion = o.optInt("apiVersion", 0)
            val entry = o.optString("entry").ifBlank { DEFAULT_ENTRY }

            // 入口路径同样不能越出包根目录
            if (entry.startsWith("/") || entry.contains("..")) {
                return ParseResult.Failure("入口路径非法：\"$entry\"（不能是绝对路径或含 ..）")
            }

            // 生命周期：未知值明确拒载，不静默退化成默认值——
            // 否则作者写了拼错的 resident 会以为生效了，实际被按需回收
            val lifecycleRaw = o.optString("lifecycle")
            val lifecycleDeclared = lifecycleRaw.isNotBlank()
            val lifecycle = PluginLifecycle.parse(lifecycleRaw)
                ?: return ParseResult.Failure(
                    "manifest lifecycle 取值非法：\"${o.optString("lifecycle")}\"，" +
                        "应为 onDemand / sessionScoped / resident"
                )
            val rawIdle = o.optInt("idleTimeoutSec", PluginLifecycle.DEFAULT_IDLE_SECONDS)
            val idleTimeoutSec = rawIdle.coerceIn(
                PluginLifecycle.MIN_IDLE_SECONDS,
                PluginLifecycle.MAX_IDLE_SECONDS,
            )

            // 指纹只接受规范格式：写错必须让包加载失败，
            // 而不是静默退化成「信任系统证书」——那会让插件以为连上了自签服务
            val allowlist = mutableListOf<String>()
            val allowlistArray = o.optJSONArray("httpAllowlist")
            if (allowlistArray != null) {
                for (index in 0 until allowlistArray.length()) {
                    val raw = allowlistArray.optStringOrNull(index)?.trim().orEmpty()
                    if (raw.isEmpty()) {
                        return ParseResult.Failure("httpAllowlist 第 ${index + 1} 项为空")
                    }
                    val normalized = normalizeAllowlistEntry(raw)
                        ?: return ParseResult.Failure(
                            "httpAllowlist 只接受域名或 *.域名，当前为 \"$raw\""
                        )
                    if (normalized !in allowlist) allowlist += normalized
                }
            }

            // web.external：旧行为的外部页面入口；非法值必须让包加载失败，
            // 不能静默退化成「没有网页」，否则用户会以为插件坏了。
            // 公网主机只放行本 manifest 已在 httpAllowlist 声明的域名。
            val webRaw = o.optJSONObject("web")?.optString("external")?.trim().orEmpty()
            val webExternal = if (webRaw.isEmpty()) {
                null
            } else {
                com.lifeboard.shared.plugin.web.PluginWebUrl.validate(webRaw, allowlist)
                    ?: return ParseResult.Failure(
                        "web.external 只接受本机/私网 http(s) 或 httpAllowlist 声明的域名，" +
                            "且不能是宿主 origin，当前为 \"$webRaw\""
                    )
            }

            // surface.skin：与 Rust 逐字段对齐；写错必须让包加载失败，
            // 不能静默退化成「没有皮肤」，否则作者以为样式生效了
            val surfaceObject = o.optJSONObject("surface")
            var skinError: String? = null
            val surfaceSkin: JsSurfaceSkin? = if (surfaceObject == null || !surfaceObject.has("skin")) {
                null
            } else {
                val skin = surfaceObject.optJSONObject("skin").also {
                    if (it == null) skinError = "manifest 的 surface.skin 必须是对象"
                }
                if (skin == null) {
                    null
                } else {
                    val script = skin.optString("script").trim().takeIf { it.isNotEmpty() }
                        ?.let { raw -> normalizeSkinPath(raw, "js", "script") { skinError = it } }
                    val style = skin.optString("style").trim().takeIf { it.isNotEmpty() }
                        ?.let { raw -> normalizeSkinPath(raw, "css", "style") { skinError = it } }
                    if (skinError == null && script == null && style == null) {
                        skinError = "surface.skin 至少需要 script 或 style 之一"
                    }
                    if (skinError != null) {
                        null
                    } else {
                        JsSurfaceSkin(script, style, surfaceSkinDigest(script, style))
                    }
                }
            }
            skinError?.let { return ParseResult.Failure(it) }

            // surface.effects / surface.chrome（M8）：与 Rust 逐字段对齐，写错必须让包加载失败
            val surfaceEffects = try {
                parseSurfaceEffects(surfaceObject)
            } catch (error: IllegalArgumentException) {
                return ParseResult.Failure(error.message ?: "surface.effects 非法")
            }
            val surfaceChrome = try {
                parseSurfaceChrome(surfaceObject)
            } catch (error: IllegalArgumentException) {
                return ParseResult.Failure(error.message ?: "surface.chrome 非法")
            }

            // schedule：后台采集周期（可选）；非法值让包加载失败，
            // 避免「声明了周期却永远不跑」这种只在用户发现数据不更新时才暴露的问题
            val schedule = if (!o.has("schedule") || o.isNull("schedule")) {
                null
            } else {
                val raw = o.optJSONObject("schedule")
                    ?: return ParseResult.Failure("manifest 的 schedule 必须是对象")
                val interval = raw.optInt("intervalMinutes", 0)
                if (interval < 15 || interval > 10_080) {
                    return ParseResult.Failure("schedule.intervalMinutes 必须在 15–10080 之间")
                }
                JsPluginSchedule(
                    intervalMinutes = interval,
                    requiresNetwork = raw.optBoolean("requiresNetwork", true),
                )
            }

            val pinnedCa = o.optString("pinnedCaSha256").ifBlank { null }?.let { raw ->
                if (raw.equals(PINNED_CA_RUNTIME, ignoreCase = true)) {
                    PINNED_CA_RUNTIME
                } else {
                    PluginTls.normalizeFingerprint(raw)
                        ?: return ParseResult.Failure("pinnedCaSha256 不是合法的 SHA-256 指纹：\"$raw\"")
                }
            }

            // logo：包内图标，供列表与详情按原色渲染。
            // 与 Rust `parse_logo` 同一口径：只允许 web/ 下的静态图片，避免被安装期裁剪掉。
            val logo = o.optString("logo").trim().takeIf { it.isNotEmpty() }?.let { raw ->
                if (!raw.startsWith("web/")) {
                    return ParseResult.Failure("logo 必须放在 web/ 下（当前为 \"$raw\"）")
                }
                if (!PluginFileSystem.isSafeEntryName(raw)) {
                    return ParseResult.Failure("logo 路径不安全：\"$raw\"")
                }
                val extension = raw.substringAfterLast('.', "").lowercase()
                if (extension !in setOf("svg", "png", "jpg", "jpeg", "webp", "gif")) {
                    return ParseResult.Failure(
                        "logo 只支持 svg/png/jpg/jpeg/webp/gif（当前为 \".$extension\"）"
                    )
                }
                raw
            }

            // datasets / consumes：provider 发布声明与 consumer 依赖声明。
            // 非法声明必须让包加载失败——静默丢弃会让 provider 以为在发布、consumer 永远读不到。
            val datasets = mutableListOf<JsDatasetDeclaration>()
            val datasetsArray = o.optJSONArray("datasets")
            if (datasetsArray != null) {
                for (index in 0 until datasetsArray.length()) {
                    val item = datasetsArray.optJSONObject(index)
                        ?: return ParseResult.Failure("datasets 第 ${index + 1} 项必须是对象")
                    val key = item.optString("key").trim()
                    if (key.isEmpty()) return ParseResult.Failure("datasets 第 ${index + 1} 项缺少 key")
                    if (key.length > 128) return ParseResult.Failure("datasets 第 ${index + 1} 项 key 过长（≤128）")
                    if (datasets.any { it.key == key }) {
                        return ParseResult.Failure("datasets 存在重复 key：\"$key\"")
                    }
                    val schema = item.optInt("schema", 0)
                    if (schema < 1) return ParseResult.Failure("datasets \"$key\" 的 schema 必须是正整数")
                    var fieldError: String? = null
                    fun positive(field: String): Int? {
                        if (!item.has(field) || item.isNull(field)) return null
                        val raw = item.opt(field)
                        if (raw !is Number) {
                            fieldError = "datasets \"$key\" 的 $field 必须是整数"
                            return null
                        }
                        val longValue = raw.toLong()
                        if (raw.toDouble() != longValue.toDouble()) {
                            fieldError = "datasets \"$key\" 的 $field 必须是整数"
                            return null
                        }
                        if (longValue < 1L) {
                            fieldError = "datasets \"$key\" 的 $field 必须为正整数"
                            return null
                        }
                        val maximum = when (field) {
                            "retentionDays" -> DatasetLimits.MAX_RETENTION_DAYS
                            "maxRecords" -> DatasetLimits.MAX_DATASET_RECORDS
                            "maxRecordBytes" -> DatasetLimits.MAX_DATASET_RECORD_BYTES
                            else -> Int.MAX_VALUE
                        }
                        if (longValue > maximum.toLong()) {
                            fieldError = "datasets \"$key\" 的 $field 不能超过 $maximum"
                            return null
                        }
                        return longValue.toInt()
                    }
                    val retentionDays = positive("retentionDays")
                    val maxRecords = positive("maxRecords")
                    val maxRecordBytes = positive("maxRecordBytes")
                    fieldError?.let { return ParseResult.Failure(it) }
                    datasets += JsDatasetDeclaration(
                        key = key,
                        schema = schema,
                        displayName = item.optString("displayName").ifBlank { null },
                        retentionDays = retentionDays,
                        maxRecords = maxRecords,
                        maxRecordBytes = maxRecordBytes,
                    )
                }
            }

            val consumes = mutableListOf<JsDatasetConsumption>()
            val consumesArray = o.optJSONArray("consumes")
            if (consumesArray != null) {
                for (index in 0 until consumesArray.length()) {
                    val item = consumesArray.optJSONObject(index)
                        ?: return ParseResult.Failure("consumes 第 ${index + 1} 项必须是对象")
                    val provider = item.optString("provider").trim()
                    if (provider.isEmpty()) return ParseResult.Failure("consumes 第 ${index + 1} 项缺少 provider")
                    if (provider.contains(':')) {
                        return ParseResult.Failure("consumes 第 ${index + 1} 项 provider 不能包含 ':'")
                    }
                    val key = item.optString("key").trim()
                    if (key.isEmpty()) return ParseResult.Failure("consumes 第 ${index + 1} 项缺少 key")
                    val schema = item.optInt("schema", 0)
                    if (schema < 1) return ParseResult.Failure("consumes 第 ${index + 1} 项 schema 必须是正整数")
                    if (consumes.any { it.provider == provider && it.key == key }) {
                        return ParseResult.Failure("consumes 存在重复声明：$provider/$key")
                    }
                    consumes += JsDatasetConsumption(provider, key, schema)
                }
            }

            // actions：任务编排的动作目录。id 必填且唯一，名称缺省回退为 id。
            val actions = mutableListOf<JsActionDeclaration>()
            val actionsArray = o.optJSONArray("actions")
            if (actionsArray != null) {
                if (actionsArray.length() > 64) {
                    return ParseResult.Failure("actions 最多 64 项")
                }
                for (index in 0 until actionsArray.length()) {
                    val item = actionsArray.optJSONObject(index)
                        ?: return ParseResult.Failure("actions 第 ${index + 1} 项必须是对象")
                    val actionId = item.optString("id").trim()
                    if (actionId.isEmpty()) {
                        return ParseResult.Failure("actions 第 ${index + 1} 项缺少 id")
                    }
                    if (actions.any { it.id == actionId }) {
                        return ParseResult.Failure("actions 存在重复动作：$actionId")
                    }
                    val actionName = item.optString("name").trim().ifEmpty { actionId }
                    actions += JsActionDeclaration(actionId, actionName)
                }
            }

            return ParseResult.Success(
                JsPluginManifest(
                    id = id,
                    name = name,
                    version = version,
                    versionCode = versionCode,
                    apiVersion = apiVersion,
                    entry = entry,
                    metrics = JsTypeConverter.toMetricSpecs(o.optJSONArray("metrics")),
                    credentialSpec = JsTypeConverter.toCredentialSpec(o.optJSONArray("credentialSpec")),
                    declaredHash = o.optString("sha256").ifBlank { null },
                    pinnedCaSha256 = pinnedCa,
                    description = o.optString("description").ifBlank { null },
                    author = o.optString("author").ifBlank { null },
                    homepage = o.optString("homepage").ifBlank { null },
                    defaultTabName = o.optString("defaultTabName").ifBlank { null },
                    tabIcon = o.optString("tabIcon").ifBlank { null },
                    logo = logo,
                    lifecycle = lifecycle,
                    lifecycleDeclared = lifecycleDeclared,
                    idleTimeoutSec = idleTimeoutSec,
                    // 缺省不校验；显式声明才逐项校验。空数组与缺字段等价
                    requires = o.optJSONArray("requires")
                        ?.let { arr ->
                            (0 until arr.length()).mapNotNull { i ->
                                arr.optStringOrNull(i)?.trim()?.takeIf { it.isNotEmpty() }
                            }.distinct()
                        }
                        .orEmpty(),
                    httpAllowlist = allowlist,
                    webExternal = webExternal,
                    surfaceSkin = surfaceSkin,
                    surfaceEffects = surfaceEffects,
                    surfaceChrome = surfaceChrome,
                    schedule = schedule,
                    datasets = datasets,
                    consumes = consumes,
                    actions = actions,
                )
            )
        }

        /**
         * 计算一组文件的内容哈希。
         *
         * 按文件名排序后逐个喂进 SHA-256，保证同一份内容在任何解压顺序下
         * 得到相同结果。**不含 manifest.json 自身**——否则改一行描述文字
         * 就会让签名变化、要求用户重新信任，那是过度惩罚。
         */
        fun computeContentHash(files: Map<String, ByteArray>): String {
            val digest = MessageDigest.getInstance("SHA-256")
            files.entries
                .filter { it.key != MANIFEST_NAME }
                .sortedBy { it.key }
                .forEach { (path, bytes) ->
                    digest.update(path.toByteArray())
                    digest.update(0)
                    digest.update(bytes)
                    digest.update(0)
                }
            return digest.digest().joinToString("") { "%02x".format(it) }
        }

        /** manifest.json 原始字节的 SHA-256（小写）；与 contentHash 一起参与 v26 信任判定。 */
        fun manifestDigest(manifestBytes: ByteArray): String {
            val digest = MessageDigest.getInstance("SHA-256").digest(manifestBytes)
            return digest.joinToString("") { "%02x".format(it) }
        }
    }
}

/**
 * manifest 的 `surface.skin` 声明（M3）。
 *
 * 只描述包内 `surface/` 下的脚本与样式，不含地址；授权按每次解析的具体 origin 发放。
 * [digest] 是路径与契约版本的规范化摘要，必须与 Rust 侧逐字节一致。
 */
data class JsSurfaceSkin(
    val script: String?,
    val style: String?,
    val digest: String,
)

/**
 * manifest 的 `surface.effects`（M8）：宿主沉浸页外框的声明式视觉。
 *
 * 只作用于宿主自己的控件，不改插件网页内容：
 * [blur] 控件背景模糊（0–24px）、[radius] 页面外框圆角（0–32px）、[accent] 控件主题色（#RRGGBB）。
 */
data class JsSurfaceEffects(
    val blur: Int? = null,
    val radius: Int? = null,
    val accent: String? = null,
)

/**
 * manifest 的 `surface.chrome`（M8）：折叠/关闭按钮的位置或隐藏。
 *
 * 取值与 Rust `SurfaceActionPlacement` 一致：
 * top-right / top-left / bottom-right / bottom-left / hidden。
 */
data class JsSurfaceChrome(
    val collapse: String? = null,
    val close: String? = null,
)

/**
 * manifest 的 `datasets` 声明（provider 侧）。
 *
 * [key] 在插件内唯一；[schema] 从 1 起，变更字段语义时必须递增。
 * 配额字段缺省时由宿主按默认值处理。
 */
data class JsDatasetDeclaration(
    val key: String,
    val schema: Int,
    val displayName: String? = null,
    val retentionDays: Int? = null,
    val maxRecords: Int? = null,
    val maxRecordBytes: Int? = null,
)

/**
 * manifest 的 `consumes` 声明（consumer 侧）。
 *
 * 指向某个 provider 插件的某个数据集；[schema] 必须与 provider 声明一致。
 */
data class JsDatasetConsumption(
    val provider: String,
    val key: String,
    val schema: Int,
)

/** manifest 的 `actions` 声明（任务编排可调用动作）。 */
data class JsActionDeclaration(
    val id: String,
    val name: String,
)

/**
 * manifest 的 `schedule` 声明：插件声明的后台采集周期。
 *
 * [intervalMinutes] 收敛到 15–10080（15 分钟 – 7 天）；[requiresNetwork] 缺省 true。
 */
data class JsPluginSchedule(
    val intervalMinutes: Int,
    val requiresNetwork: Boolean,
)

/**
 * [JsPluginManifest.parseDetailed] 的结果。
 *
 * 放在顶层而不是 companion 里：嵌套在 companion 内的 sealed 接口
 * 在 `when` 中不会被当作可穷尽类型，会导致加载器的分支判定报错。
 */
sealed interface ParseResult {
    data class Success(val manifest: JsPluginManifest) : ParseResult
    data class Failure(val reason: String) : ParseResult
}

/**
 * JS 插件的包元数据。
 *
 * [manifest] 保留原始声明，加载器建 `SourcePlugin` 时要用到入口路径与指标。
 */
data class JsPluginPackageInfo(
    override val packageName: String,
    override val versionCode: Long,
    override val versionName: String,
    override val signatureHashes: List<String>,
    val manifest: JsPluginManifest,
) : PluginPackageInfo {

    /** 指纹来自包内文件内容哈希，内容变化属于正常更新而非可疑替换 */
    override val isContentAddressed: Boolean get() = true

    /** provider 数据集声明，字段名与 Rust 侧摘要信息一致 */
    override val datasets: List<PluginDatasetDeclarationInfo>
        get() = manifest.datasets.map {
            PluginDatasetDeclarationInfo(
                key = it.key,
                schema = it.schema,
                displayName = it.displayName,
            )
        }

    /** consumer 数据集依赖声明 */
    override val consumes: List<PluginDatasetConsumptionInfo>
        get() = manifest.consumes.map {
            PluginDatasetConsumptionInfo(
                provider = it.provider,
                key = it.key,
                schema = it.schema,
            )
        }

    /** 任务编排动作目录 */
    override val actions: List<PluginActionInfo>
        get() = manifest.actions.map { PluginActionInfo(it.id, it.name) }

    /**
     * 沉浸式页面能力：声明了 `contract.surfacePage.v1` 或有 manifest 外部网址。
     * 与 Rust `PluginSummary.surface_available` 同一判据。
     */
    override val supportsSurface: Boolean
        get() = manifest.webExternal != null ||
            manifest.requires.contains("contract.surfacePage.v1")

    /** manifest `schedule`：后台采集周期；未声明为 null */
    override val schedule: PluginScheduleInfo?
        get() = manifest.schedule?.let {
            PluginScheduleInfo(
                intervalMinutes = it.intervalMinutes,
                requiresNetwork = it.requiresNetwork,
            )
        }
}
