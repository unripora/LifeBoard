package com.lifeboard.plugin.api

/**
 * 第三方数据源插件的唯一入口契约。
 *
 * 为什么是「代码插件」而不是声明式配置：小米健康的
 * `onCredentialsExpired → refreshWithPassToken` 这类续期逻辑，
 * 接口地址、参数形态、响应结构都是站点私有的，无法配置化。
 * 契约必须允许插件自己写登录、续期、分页与多量纲解析，否则首个真实数据源就抽不出去。
 *
 * **同进程运行，没有沙箱**：插件与本应用同权限，能读本应用数据。
 * 签名与信任体系是准入与防替换机制，不是安全保证，UI 与文档不得使用「沙箱」「隔离」等措辞。
 */
interface SourcePlugin {

    /** 全局唯一标识，反向域名式，如 `dev.foo.mihealth`；不得含 `:`（它是插件 key 的分隔符） */
    val id: String

    /** 展示名称，如「小米健康」 */
    val displayName: String

    /**
     * 契约版本。
     *
     * 向后兼容：**不高于** [PluginApi.VERSION] 即可加载。
     * 契约只允许新增带默认实现的方法与新增数据类，这类变更不影响已编译的插件；
     * 只有破坏性变更（改已有签名、删字段、改语义）才递增 [PluginApi.VERSION]，
     * 而那类变更必须让插件重新编译，版本号本身拦不住运行时错误。
     *
     * 高于宿主版本则拒绝加载并说明原因——那种插件可能用了宿主还没有的契约能力。
     */
    val apiVersion: Int

    /** 本插件会用到的凭据槽位，供 UI 展示与清除提示 */
    val credentialSpec: CredentialSpec

    /**
     * 本插件能产出的全部指标元数据。
     *
     * 必须是一个**静态列表**：宿主在加载插件时就用它建立「metricKey → 量纲」的映射，
     * 并校验同一 metricKey 不会对应两个量纲（见 [PluginMetrics.validate]）。
     * 若运行期才决定指标，加载期就无法校验，同一条数据可能被两种口径解读。
     *
     * 空列表合法（插件可能只提供登录管理而暂不产数），此时不会为它注册任何数据源。
     */
    val metrics: List<MetricSpec>

    /**
     * 登录。流程完全由插件自己实现，凭据写进 [PluginContext.credentials]。
     *
     * 支持多轮：返回 [LoginResult.NeedInput] 表示还差用户填东西，
     * 调用方应展示表单并用用户填的值作为 [inputs] 再次调用本方法，
     * 直到拿到 [LoginResult.Success] 或 [LoginResult.Failure]。
     *
     * 实现方注意：**不要假设 [inputs] 里有什么**。第一轮通常是空的，
     * 第二轮开始会有调用方按需填的值；缺字段应返回新的 [LoginResult.NeedInput]，
     * 而不是抛异常。
     *
     * 失败要返回 [LoginResult.Failure] 而不是抛异常，`message` 会展示给用户。
     *
     * @param inputs 上一轮 [LoginResult.NeedInput] 要求用户填的值，键是 [InputField.name]
     * @param options 可选的调用意图。缺省时按旧协议处理（空输入 = 重新开始/首轮询问）；
     *   声明 `contract.loginIntent` 的插件才使用 [LoginOptions.intent]，
     *   从而区分「打开并恢复」「提交」「重新开始」「放弃」。
     */
    suspend fun login(
        context: PluginContext,
        inputs: Map<String, String>,
        options: LoginOptions? = null,
    ): LoginResult

    /**
     * 只带上下文的旧式调用：等价于「无输入、无意图」的首轮询问。
     *
     * 旧宿主有按单参/双参调用的实现；保留它可以让三种调用形态共存，
     * 而所有形态最终都收敛到三参版本，不会产生递归。
     */
    suspend fun login(context: PluginContext): LoginResult =
        login(context, emptyMap(), null)

    /**
     * 旧双参签名：与三参版本等价、不带意图。
     *
     * 保留它是为了不打断按旧签名编写的插件；新实现只需重写三参版本，
     * 这里默认转发即可（不会再触发自身递归）。
     */
    @Deprecated(
        "改用带 LoginOptions 的三参 login",
        ReplaceWith("login(context, inputs, null)"),
    )
    suspend fun login(context: PluginContext, inputs: Map<String, String>): LoginResult =
        login(context, inputs, null)

    /** 登出：清理本插件名下凭据。宿主也会在用户清除凭据时调用 */
    suspend fun logout(context: PluginContext)

    /** 当前登录态，供插件 Tab 与面板展示 */
    suspend fun authState(context: PluginContext): AuthState

    /**
     * 拉取指定日期的数据。
     *
     * 返回 [FetchResult] 而不是裸列表，是为了让插件能说清「为什么没数据」：
     * 真的没运动、网络暂时不通、还是需要重新登录，宿主对这三者的处理完全不同。
     * 详见 [FetchResult] 的类型注释。
     *
     * [FetchResult.Success] 里每条 [PluginMetric] 的 metricKey 必须属于 [metrics]，
     * 量纲由宿主按 key 反查补齐，插件不自行指定。
     *
     * **当日无数据不要用 0 代替缺失**，返回 [FetchResult.Empty]（或空列表的
     * [FetchResult.Success]）。用 0 会让「没记录」变成一条真实的零值数据，
     * 之后无法与「真的走了 0 步」区分。
     *
     * @param date 日期，格式 `yyyy-MM-dd`
     */
    suspend fun fetch(context: PluginContext, date: String): FetchResult

    /** 连通性与健康度；失败必须返回 [PluginHealth]，不要抛异常 */
    suspend fun health(context: PluginContext): PluginHealth

    /**
     * 详情页里由插件自己决定的那部分内容。
     *
     * 宿主会把返回的节点树渲染在「通用信息」（包名、版本、签名、健康度）之下、
     * 「通用操作」（停止使用、清除凭据、卸载）之上。这两个通用区由宿主固定，
     * 插件插不进去也改不了：装的是哪个包、签名是什么，必须由宿主说了算。
     *
     * 返回值是一棵**可组合节点树**（见 [PluginNode]），通常是
     * `ColumnNode(children = ...)`。想平铺几个卡片时，把子节点依次放进
     * [ColumnNode] 即可——树只有一个根，所以不存在「顶层列表」与「嵌套列表」
     * 两套规则。
     *
     * 返回 `null` 时详情页只显示通用信息与通用操作。插件不需要展示任何自有内容时
     * 不必重写本方法。
     *
     * **不要在这里发网络请求**：用户点进详情页只是想看细节，
     * 不期望顺便触发一次采集。需要实时数据请用 [ActionResult.TriggerSync] 显式触发。
     */
    suspend fun detailUi(context: PluginContext): PluginNode? = null

    /**
     * 顶栏/通知卡片（可选）。
     *
     * 返回 `null` 表示未实现或这次取不到；空列表表示明确没有卡片。
     * 宿主会限制数量并裁剪文本，插件应保持轻量，不要在这里做重网络请求。
     */
    suspend fun headerUi(context: PluginContext): List<HeaderCard>? = null

    /**
     * 沉浸页（Surface）的运行时地址（可选）。
     *
     * 只有用户进入全屏页面时才会调用；返回 external 地址字符串，
     * `null` 表示回退到 manifest/包内页面。地址必须是本机/私网 http(s)，
     * 宿主会再次校验并拒绝宿主自身 origin。
     *
     * @param budgetMs 宿主给的剩余预算；实现应在此时间内返回，忽略参数也会被硬截止。
     */
    suspend fun webPage(context: PluginContext, budgetMs: Long): String? = null

    /**
     * 带站内位置的沉浸页地址（可选）。
     *
     * 用户从卡片/顶栏卡片点击具体条目时，宿主把该条目的 `launchRoute`
     * 原样传进来，插件据此返回指向该位置的地址（如 `https://site#/t/123`）。
     * **宿主不拼路由**：不同站点的路由形态差别太大，只有插件自己知道怎么拼。
     *
     * 默认实现忽略 `route` 并退回 {@link webPage}，旧插件无须改动。
     * 插件不处理这个位置时，返回首页地址即可，宿主不会报错。
     *
     * @param route 来自节点的 `launchRoute`，非空且已限长
     */
    suspend fun webPageRoute(context: PluginContext, budgetMs: Long, route: String): String? =
        webPage(context, budgetMs)

    /**
     * 运行期下发给插件网页的配置（可选）。
     *
     * 用户打开插件的网页入口时，宿主会带 1500ms 超时调用本方法，把结果注入
     * iframe 的 `init` 消息，页面通过 `window.lifeboard.config` 读取。
     * 返回任意可 JSON 序列化对象（建议用 Map / List / 基本类型）：服务器地址、
     * 偏好、主题等**非敏感**内容，由插件自己决定。
     *
     * 序列化后不得超过 64 KiB；超限、抛异常或超时一律按 `null` 处理，
     * 不得让详情页加载失败。**不得放密钥、令牌或凭据**——这段内容会进入插件网页。
     *
     * 未实现时返回 `null`；插件未受信任时宿主不会调用本方法。
     *
     * @param instanceId 当前账号实例；默认实例为空串
     * @return JSON 文本（宿主负责解析与限长），或 `null`
     */
    suspend fun webConfig(context: PluginContext, instanceId: String = ""): String? = null

    /**
     * 用户在详情页触发了某个交互。
     *
     * 所有交互节点共用这一个入口：
     * - [ButtonNode]：只带 `actionId`（以及声明的 `payload`）
     * - [InputNode] 提交：`actionId` 是输入框的标识，[value] 是用户输入的文本
     * - [SelectNode]：单选带选中项的 value；多选带 JSON 数组文本
     * - [ToggleNode]：带 `"true"` / `"false"`
     *
     * 例外：声明了 `submitTo` 的 [InputNode] 不会到这里——它的输入直接投给绑定
     * 数据源（会话就是这么收输入的），由宿主侧控制器接管。
     *
     * 宿主会在本方法返回前禁用该按钮，插件不必自己防连点；
     * 但**同一插件可能被并发调用**（两个按钮几乎同时点），需要互斥时请自行加锁。
     *
     * 失败不要抛异常：异常会被宿主兜住并转成一句通用错误，
     * 用户看不到原因。要说明情况请返回 [ActionResult.ShowMessage]。
     *
     * @param actionId 插件在交互节点里给出的标识
     * @param value 交互产生的载荷；无载荷时为 `null`
     */
    suspend fun onAction(
        context: PluginContext,
        actionId: String,
        value: String? = null,
    ): ActionResult = ActionResult.NoOp

    /**
     * 启动一个交互式会话（例如远程 Agent 对话）。
     *
     * 这三条会话方法都是**宿主驱动的生命周期钩子**，不是「一次请求对一次响应」：
     * 宿主在用户进入会话页时调 [onSessionStart]，之后把用户的每次操作作为
     * [onSessionEvent] 投递进来，离开页面或超时后调 [onSessionStop]。
     *
     * 每次调用只应处理一件事就返回。长时间在线的收发由插件自己的后台循环完成
     * （宿主会持续推进它，见 `ctx.ws` 的拉取模型）：一次调用长期不返回，
     * 会把同一插件的其它调用（采集、健康检查）堵在后面。
     *
     * 默认不实现，返回 `false`；宿主据此在界面上标注「本插件不支持会话」，
     * 并且不会再投递后续事件。
     *
     * @param config 会话启动参数，键值对由插件自己的协议解释，宿主只原样转交
     * @return 会话是否成功启动
     */
    suspend fun onSessionStart(context: PluginContext, config: SessionConfig): Boolean = false

    /**
     * 投递一次会话事件（用户输入、审批结果、取消等）。
     *
     * 默认视为「不需要特殊处理，会话继续」。插件执行失败也不要抛异常，
     * 抛出的异常会被宿主兜底吞掉并转成一句通用错误；需要终止会话时
     * 返回 [SessionAction.Stop] 并说明原因。
     */
    suspend fun onSessionEvent(
        context: PluginContext,
        event: SessionEvent,
    ): SessionAction = SessionAction.Continue

    /** 结束会话。宿主保证在页面关闭、插件卸载前调用；默认空实现 */
    suspend fun onSessionStop(context: PluginContext) {}

    /**
     * 注册会话主动事件监听器。
     *
     * 用途是让插件在**用户没有操作时**也能把消息推给界面（服务端主动来消息、
     * 后台任务完成）。只在会话期间由宿主注册，会话结束后传 `null` 解除。
     *
     * 回调可能发生在插件自己的线程上，实现方必须自行切回主线程再更新界面状态。
     * 默认空实现：纯拉取型插件不需要主动推送。
     */
    fun setSessionUiListener(listener: ((SessionUiEvent) -> Unit)?) {}
}

/**
 * 会话启动参数。
 *
 * 刻意用「键值对 + 插件自行解释」而不是宿主定义的字段：会话里要传什么
 * （网关地址、工作区、会话 id）完全取决于插件对接的协议，宿主定义字段
 * 就等于把某一家协议固化进契约。宿主只负责原样转交。
 *
 * ## 宿主约定的保留键：`sessionKey`
 *
 * 宿主会在每次 [SourcePlugin.onSessionStart] 时写入 `options["sessionKey"]`，
 * 值是「本次要看哪一条会话」——正好等于插件在绑定里写的那个 key
 * （`session:<key>:messages` 里的 `<key>`）。
 *
 * 这是宿主与插件之间**唯一**的保留键，语义是：
 * - 首次启动与「切换会话」都会调用 `onSessionStart`，插件据此决定
 *   「复用现有连接、只换订阅」还是「需要重新拉历史」；
 * - 一条连接上有多个会话时，插件应当**不再重复认证**——认证属于连接，
 *   切换属于订阅；
 * - 插件不用这个键也完全正常：行为与升级前一致（只认一条会话）。
 *
 * 因为是保留键，插件不应在 `options` 里自行使用 `sessionKey` 传别的意思。
 */
data class SessionConfig(val options: Map<String, String> = emptyMap())

/**
 * 宿主投递给插件的会话事件。
 *
 * @property type 事件类型，语义由插件自己约定（如 `input` / `approval` / `cancel`）
 * @property payload 事件负载，JSON 文本；宿主不解析
 */
data class SessionEvent(val type: String, val payload: String = "")

/** 插件对一次会话事件的处置 */
sealed interface SessionAction {

    /** 会话继续，宿主无需额外处理 */
    data object Continue : SessionAction

    /**
     * 结束会话。
     *
     * @property reason 展示给用户的原因
     */
    data class Stop(val reason: String) : SessionAction
}

/**
 * 插件主动推给会话区块的事件。
 *
 * 与 [SessionAction] 的分工：那个是「对宿主事件的应答」，这个是「没人问也要说」。
 * 结构刻意保持最小——只够驱动消息列表、流式增量与输入可用性，
 * 不允许插件自定义任意 UI（那会绕开宿主统一的表现层）。
 */
sealed interface SessionUiEvent {

    /**
     * 追加一条完整消息。
     *
     * @param detail 可折叠的处理过程（工具调用、思考片段）；为空则不显示折叠区
     */
    data class Message(
        val role: ChatRole,
        val text: String,
        val detail: String = "",
    ) : SessionUiEvent

    /**
     * 追加到当前回复末尾的流式片段。
     *
     * 没有进行中的回复时，宿主会新建一条 assistant 消息再接上。
     */
    data class Delta(val text: String) : SessionUiEvent

    /** 更新状态文案与输入可用性（如「已连接」「正在生成」） */
    data class Status(val text: String, val inputEnabled: Boolean) : SessionUiEvent

    /** 清空消息列表（重连后由服务端快照重建时使用） */
    data object Clear : SessionUiEvent

    /** 会话被插件侧关闭，宿主应停止会话并显示原因 */
    data class Closed(val reason: String) : SessionUiEvent

    /**
     * 请宿主重新调用 [SourcePlugin.detailUi] 并重绘整棵节点树。
     *
     * ## 为什么需要它
     *
     * 节点树是拉取式的：宿主只在打开详情页或插件动作返回 `RefreshUi` 时重建。
     * 但有些 UI 变化不由用户操作触发——例如 DSH 的 `ask_user_question` 在
     * 对话进行中弹出，用户此刻并没有点任何按钮。没有这个事件，问题卡只能
     * 等到下一次用户动作才出现，而那时对话已经卡住了。
     *
     * 宿主应做去抖：一次重建就能覆盖多条消息引发的多次请求。
     * 这个事件不影响会话消息与连接状态。
     */
    data object RefreshUi : SessionUiEvent
}
