package com.lifeboard.shared.plugin.js

/**
 * 宿主能力集合：供 manifest `requires` 精确匹配。
 *
 * ## 为什么单独维护一份
 *
 * `requires` 声明的是「这个插件依赖宿主具备哪些能力」，必须与真实实现逐项对应。
 * 若直接拿 [JsHostFunctions.ALL]（`ctx.*` 函数名）充当能力集，就无法表达
 * 「生命周期」「登录意图」这类非函数能力，也无法避免把未实现的规划项误报为可用。
 *
 * ## 维护规则
 *
 * 一项能力在**代码确实可用并通过测试**后才可以加进来；规划中、尚未实现的能力
 * 不得提前写入，否则插件会以为自己能用而被放行。删除或改语义必须换新名称，
 * 不能用同名复用（旧宿主不会识别新语义）。
 */
object HostCapabilities {

    /** 运行时生命周期与租约策略 */
    const val RUNTIME_LIFECYCLE = "runtime.lifecycle"

    /** 登录意图（open/submit/restart/abandon） */
    const val CONTRACT_LOGIN_INTENT = "contract.loginIntent"

    /**
     * 页面查询区分 view/surface，并允许插件运行时 `webPage({budgetMs})` 决定地址。
     *
     * 只有双端调用链与 2500ms 截止实际接通后才列入 [ALL]。
     */
    const val CONTRACT_SURFACE_PAGE_V1 = "contract.surfacePage.v1"

    /** 结构化错误码与错误信封 */
    const val CONTRACT_ERROR_CODE = "contract.errorCode"

    /** 文件读写（用于状态保存与缓存） */
    const val CTX_FILES_WRITE = "ctx.files.write"

    /** 凭据读写 */
    const val CTX_CREDENTIALS = "ctx.credentials"

    /** 插件主动发本地通知（`ctx.notify`） */
    const val CTX_NOTIFY = "ctx.notify"

    /** 宿主托管的实时订阅（`ctx.live`） */
    const val CTX_LIVE = "ctx.live"

    /** 历史指标时间桶聚合查询（`ctx.metricSeries`） */
    const val CTX_METRIC_SERIES = "ctx.metricSeries"

    /** 插件数据集总线（`ctx.dataset`）：provider 发布 / consumer 读取 */
    const val CTX_DATASET = "ctx.dataset"

    /**
     * 声明式页面读取（`ctx.surface.read`）。
     *
     * 只在宿主注入了读取通道的端成立：Android 是独立沉浸容器的 WebView；
     * 桌面暂未接入读取通道（Rust 加载器按能力不满足拒载），
     * 见 `JsPluginLoader` 的能力协商。
     */
    const val CTX_SURFACE_READ = "ctx.surface.read"

    /**
     * 把沉浸页 WebView 中已有的登录态同步到插件自己的 HTTP 会话
     * （`ctx.auth.ensureSession`）。
     *
     * 只在宿主注入了 [com.lifeboard.shared.plugin.session.WebCookieProvider]
     * 的端成立（Android 与桌面均已接入）；没有该能力的端会在加载期按
     * 「能力不满足」拒载，而不是运行时才报错——插件据此决定是否依赖「我的」数据。
     */
    const val CTX_AUTH_ENSURE_SESSION = "ctx.auth.ensureSession"

    /**
     * 在插件自己的沉浸页里发起**同源 GET** 并取回 JSON（`ctx.surface.json`）。
     *
     * 与 [CTX_SURFACE_READ] 的区别：那个是把 DOM 解析成结构化数据，这个是直接
     * 拿页面登录态去请求站点自己的 JSON 接口。很多站点（linux.do 等）用
     * Cloudflare 挡机器客户端，`ctx.http` 直连会被 403，而 WebView 顶层的同源
     * 请求带着真实浏览器指纹与 `cf_clearance`，能正常返回。
     *
     * 约束由宿主强制：只允许 manifest `httpAllowlist` 内的 origin、只允许 GET、
     * 有响应大小/超时/限流上限。
     *
     * Android 与桌面（WebView2 沉浸通道）均已接入；没有表面通道的端会在加载期
     * 按「能力不满足」拒载。
     */
    const val CTX_SURFACE_JSON = "ctx.surface.json"

    /**
     * 沉浸页皮肤（`surface/skin.js` / `surface/skin.css`）。
     *
     * 在沉浸页 document-start 注入，按具体 origin 授权。两端均已实现：
     * Android 用 `addDocumentStartJavaScript`，桌面用 WebView2
     * `AddScriptToExecuteOnDocumentCreated`。插件在 `requires` 声明它可让
     * 不支持皮肤的旧宿主拒载，而不是静默不注入。
     */
    const val CONTRACT_SURFACE_SKIN = "contract.surfaceSkin.v1"

    /**
     * 宿主驱动的后台任务（`ctx.task.run` + 插件导出 `taskStep`）。
     *
     * 桌面 Rust 与 Android（Kotlin 驱动 + Rust 任务表）均已实现；
     * 核心不可用时没有任务表，调用会如实报错。
     * 真机取消/进度验收完成前**仍不列入 [ALL]**。
     */
    const val CTX_TASK = "ctx.task"

    /**
     * 当前已实现、可供 `requires` 匹配的能力。**只列已验证可用项**
     *
     * [CONTRACT_LOGIN_INTENT] 已打通「宿主传意图 → JS 收第二个实参」，
     * 可以声明；[RUNTIME_LIFECYCLE] 只做到「解析 manifest 的 lifecycle」，
     * 回收默认关闭，因此**不**列入，避免插件误以为空闲释放一定生效。
     */
    val ALL: Set<String> = setOf(
        CONTRACT_ERROR_CODE,
        CONTRACT_LOGIN_INTENT,
        CONTRACT_SURFACE_PAGE_V1,
        CTX_FILES_WRITE,
        CTX_CREDENTIALS,
        CTX_NOTIFY,
        CTX_LIVE,
        CTX_METRIC_SERIES,
        CTX_DATASET,
        // 平台是否真的注入读取通道由加载器再核一次（无通道的端不会放行）
        CTX_SURFACE_READ,
        // 同理：没有 WebView Cookie 通道的端（桌面）不放行
        CTX_AUTH_ENSURE_SESSION,
        // 同源 GET 取 JSON 也依赖沉浸页通道，由加载器再核一次 provider 是否存在
        CTX_SURFACE_JSON,
        // 皮肤注入两端均已实现；声明它可让旧宿主拒载而非静默失效
        CONTRACT_SURFACE_SKIN,
    )

    /**
     * 校验插件声明的能力是否都被宿主满足。
     *
     * @param requires 插件 manifest 声明的必需能力；空表示不校验
     * @return 不满足的能力列表；空表示通过
     */
    fun unmet(requires: List<String>): List<String> =
        requires.filter { it !in ALL }

    /**
     * 生成可直接展示给用户的拒载原因。
     */
    fun rejectReason(requires: List<String>, unmet: List<String>): String =
        "插件需要宿主能力 ${unmet.joinToString("、")}，本机 LifeBoard 未提供；" +
            "请升级宿主或安装兼容版本（声明：${requires.joinToString("、")}）"
}
