/**
 * LifeBoard JS 插件宿主上下文 `ctx` 的类型声明。
 *
 * ## 这份文件从哪来
 *
 * 逐字段对照宿主实现写出，**不是照抄文档**：
 * - `shared/src/jvmMain/kotlin/com/lifeboard/shared/plugin/js/JsPluginContextBridge.kt`
 * - `shared/src/jvmMain/kotlin/com/lifeboard/shared/plugin/js/JsHttpBridge.kt`
 * - `shared/src/jvmMain/kotlin/com/lifeboard/shared/plugin/js/JsCryptoBridge.kt`
 * - `shared/src/jvmMain/kotlin/com/lifeboard/shared/plugin/js/JsWebSocketBridge.kt`
 * - `shared/src/jvmMain/kotlin/com/lifeboard/shared/plugin/js/JsStreamBridge.kt`
 *
 * 宿主新增函数时这份声明要同步跟着改，否则 TS 会报「属性不存在」而宿主明明支持。
 *
 * ## 最重要的约束：只声明 QuickJS 真实存在的能力
 *
 * 插件跑在 QuickJS 里，不是 Node，也不是浏览器。下面这些在本地 Node 调试时能用，
 * 在真机上**直接抛 `xxx is not defined`**：
 *
 * | 不能用 | 替代 |
 * |---|---|
 * | `new URL()` / `URLSearchParams` | 自己拆 host / path |
 * | `TextEncoder` / `TextDecoder` | 手写 UTF-8 编码 |
 * | `Buffer` | `number[]`（字节数组） |
 * | `atob` / `btoa` | `ctx.codec.base64Encode/base64Decode` |
 * | `crypto.getRandomValues` | `Math.random()` |
 * | `fetch` / `require` / `process` / `fs` | `ctx.http` / 包内相对 import |
 *
 * 所以 `tsconfig.json` 里**不要**引入 `"lib": ["DOM", "Node"]`。
 * 让 TS 在这些全局对象上报错，正是这份声明的主要价值——它在编译期就挡住
 * 「本地能跑、手机崩」这类问题。
 */

/** 字节数组。QuickJS 没有 Buffer / Uint8Array 的完整支持，统一用普通数组。 */
export type Bytes = number[];

/** 键为小写、值为字符串的响应头表。 */
export type HeaderMap = Record<string, string>;

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------

/** 单次请求的可选项。 */
export interface HttpOptions {
    /** 仅对白名单 HTTPS 域名。代理优先；无代理时走 DoH + ECH 直连。使用前检查 supportsEch。 */
    doh?: 'ech';
    /** 额外请求头，会覆盖会话默认头。 */
    headers?: HeaderMap;

    /** 本次请求的 User-Agent，覆盖会话级设置。 */
    userAgent?: string;

    /** body 的 Content-Type，不传按 `application/json; charset=utf-8`。 */
    contentType?: string;

    /**
     * 是否跟随 3xx 重定向。不传则读会话设置（默认 true）。
     *
     * 语义是「设为 false 就只发一次」，把 3xx 原样返回给调用方，
     * 不是「最多跳一次」。逐跳拿中间 Set-Cookie 时靠它。
     */
    followRedirects?: boolean;

    /**
     * 本次请求超时（毫秒），会被收敛到 1000～180000。
     * 不传用默认（连接 15s，读写 30s）。
     */
    timeoutMs?: number;

    /**
     * 是否允许宿主在网络层重试。
     *
     * 默认只对 GET / HEAD / OPTIONS 开启。POST 想重试必须显式传 true，
     * 因为重复提交可能让服务端执行两次（重复发短信、重复下单）。
     */
    retry?: boolean;
}

/**
 * 一次 HTTP 响应。
 *
 * **4xx / 5xx 不会 reject**，正常返回并由调用方读 `status` 判断。
 * 只有网络层失败（超时、DNS、证书）才抛异常。
 */
export interface HttpResponse {
    /** 显式请求 ECH 时返回实际路由：`ech` 为 DoH + ECH 直连，`proxy` 为经代理出站。 */
    dnsMode?: 'normal' | 'ech' | 'proxy';
    /** 走 ECH 出站时，对端是否接受了 ECH 配置（`false` 表示未加密 ClientHello 被拒绝或未生效）。 */
    echAccepted?: boolean;

    /** 生效的网络方案。未选择方案、沿用旧设置时不返回这三个字段。 */
    networkProfileId?: string;

    /** 本次请求使用的方案版本。 */
    networkProfileRevision?: number;

    /** 生效的连接方式。 */
    networkMode?: 'legacy' | 'system' | 'direct' | 'ech' | 'manual';

    /** HTTP 状态码（数字，可直接与 400 比较）。 */
    status: number;

    /** 是否 2xx（布尔，可直接 `if (!res.ok)`）。 */
    ok: boolean;

    /** 文本响应体；二进制响应时为空串。 */
    body: string;

    /**
     * 二进制响应体的 base64；文本响应时为 null。
     *
     * 图片这类响应 `body` 是空串，内容只在这里。
     */
    bodyBase64: string | null;

    /**
     * 宿主用**严格** `JSON.parse` 解析出的对象，解析失败为 null。
     *
     * 注意：响应带前缀（如 `&&&START&&&`）时这里**恒为 null**，
     * 必须自己从 `body` 解析。
     */
    json: unknown | null;

    /** 响应头，键已转小写。 */
    headers: HeaderMap;

    /** 原始 Set-Cookie，一个响应可能下发多条。 */
    setCookie: string[];
}

/** `ctx.http.lastError()` 的稳定分类。 */
export type HttpErrorKind = 'timeout' | 'connect' | 'dns' | 'tls' | 'other';

/** 表单参数：对象，或 `[[key, value]]` 二元组数组（用于同名参数）。 */
export type FormParams = Record<string, string | number | boolean | null> | Array<[string, string | number | boolean | null]>;

export interface HttpApi {
    /** 为 true 时支持显式 ECH（DoH + ECH）和响应路由标识。 */
    readonly supportsEch?: boolean;
    /** GET 请求。`session` 缺省落到当前默认会话。 */
    get(url: string, options?: HttpOptions, session?: string): Promise<HttpResponse>;

    /** POST 请求。body 传 `''` 或 `null` 都会补成合法的空 body。 */
    post(url: string, body?: string | null, options?: HttpOptions, session?: string): Promise<HttpResponse>;

    /** 任意方法。 */
    request(method: string, url: string, body?: string | null, options?: HttpOptions, session?: string): Promise<HttpResponse>;

    /**
     * 纯表单编码，不发请求。支持对象与二元组数组。
     *
     * @throws 入参既不是对象也不是数组时直接报错，不会静默返回空表单。
     */
    form(params: FormParams): string;

    /**
     * 表单 POST，自动带 `application/x-www-form-urlencoded`。
     *
     * @throws 入参类型错误时直接报错。
     */
    postForm(url: string, params: FormParams, options?: HttpOptions, session?: string): Promise<HttpResponse>;

    /**
     * 上一次失败的稳定分类，没有失败时为 null。
     *
     * 这是瞬时状态：并发请求会互相覆盖，需要精确归属时请在同一个 catch 里立刻读。
     * 不要用异常 message 做字符串匹配——OkHttp 的措辞会随版本变。
     */
    lastError(): HttpErrorKind | null;

    /**
     * 建一个会话（或在已存在时取回它），返回会话名。
     *
     * cookie 由宿主按会话自动管理，插件不要手写 `Cookie` 头。
     * `adoptAsDefault` 默认 true：后建的会话成为默认，后续不带会话名的请求走它。
     *
     * @param name 会话名，只在**本插件内**有效，不同插件互不可见
     */
    session(name?: string, adoptAsDefault?: boolean): string;

    /** 设置会话默认头；`value` 传 null 表示删除该头。 */
    setHeader(session: string, name: string, value: string | null): void;

    /** 设置会话默认 User-Agent。 */
    setUserAgent(session: string, userAgent: string | null): void;

    /** 设置会话级是否跟随重定向。 */
    setFollowRedirects(session: string, follow: boolean): void;

    /** 读 cookie，取不到返回 null。同名 cookie 可用 domain 区分。 */
    cookieGet(session: string, name: string, domain?: string): string | null;

    /**
     * 种一个 cookie。
     *
     * 主要用在**伪造客户端身份**：服务端要求先看到某个它没下发过的 cookie。
     *
     * @param domain 必填，**只能是主机名，不能带端口**（`example.com`，不是
     *   `example.com:8443`）。带端口时 cookie 会被拒绝、静默种不进去，
     *   随后每个请求都拿不到它。注意与 `Host` 头区分：后者要带端口。
     * @param path 默认 `/`
     */
    cookieSet(session: string, name: string, value: string, domain: string, path?: string): void;

    /** 删除同名 cookie。 */
    cookieRemove(session: string, name: string): void;

    /** 清空会话全部 cookie。 */
    cookieClear(session: string): void;

    /** 导出会话全部 cookie 为 `{ name: value }`。 */
    cookieAll(session: string): Record<string, string>;

    /**
     * 取回一个自签服务的 CA 证书（DER 的 base64）。
     *
     * 这一步**不校验**服务端 TLS——此刻 CA 还没被信任，正常校验必然失败。
     * 安全性由随后的 {@link HttpApi.trustCa trustCa} 指纹比对保证：
     * 中间人替换的证书过不了那一步。
     *
     * @param url 必须是 `https://`；http 拿回一张「CA」毫无意义
     */
    caCertificate(url: string): Promise<string>;

    /**
     * 信任一张自签 CA。
     *
     * 只在指纹与期望值一致时装上，否则抛错——插件确实可以声明信任目标，
     * 但只能在 manifest 允许的范围内：写死指纹时只认那一张；写 `runtime`
     * 时必须由 `expectedSha256` 明确给出。装好之后，本插件的 `ctx.http.*`
     * 与 `ctx.ws.*` 都只信任这张 CA。必须在第一次业务请求之前调用。
     *
     * @param caBase64 `caCertificate` 返回的 base64，或包内自带的证书
     * @param expectedSha256 manifest 为 `runtime` 时必填：期望的 CA 指纹
     *   （64 位十六进制，通常取自配对链接的 `instance=` 段）
     */
    trustCa(caBase64: string, expectedSha256?: string): void;
}

// ---------------------------------------------------------------------------
// WebSocket
// ---------------------------------------------------------------------------

/** 建立连接的可选项。 */
export interface WsOptions {
    /** 握手请求额外请求头。 */
    headers?: HeaderMap;

    /**
     * 复用 HTTP 会话的 cookie。
     *
     * WS 与 HTTP 是两套客户端，`CookieJar` 挂在 HTTP 会话上，握手不会自动带上。
     * 给会话名后，宿主取该会话里对握手 URL 生效的 cookie 并写成 `Cookie` 头；
     * 插件自己写了 `Cookie` 头时以插件为准。
     *
     * 网关这类「只读 Cookie 鉴权」的服务必须给，否则握手会被当成匿名请求拒绝。
     */
    session?: string;
}

/** `ctx.ws.state()` 的返回值。 */
export interface WsState {
    /** `closed` 之后 `recv` 不再返回帧，直接抛错。 */
    state: 'connecting' | 'open' | 'closing' | 'closed';

    /** 已到达、但插件还没取走的帧数。 */
    queued: number;

    /** 因插件消费过慢被丢弃的帧数。上界为每条连接 512 帧，超出丢最旧。 */
    dropped: number;
}

/** 文本帧。 */
export interface WsTextFrame {
    type: 'text';
    data: string;
}

/** 二进制帧。 */
export interface WsBinaryFrame {
    type: 'binary';
    bytes: Bytes;
}

/**
 * 终态帧，`recv` 拿到它之后连接不再产出任何帧。
 *
 * 写法上仍是一条「帧」而不是 reject：对端正常关闭是业务事件，
 * 不应该以异常形式进入插件的 catch，否则控制流会被打乱。
 */
export interface WsCloseFrame {
    type: 'close';
    code: number;
    reason: string;
    /** 对端正常关闭为 true；传输层失败（断网、证书、DNS）为 false。 */
    clean: boolean;
    /** 传输层失败原因；正常关闭为 null。 */
    error: string | null;
}

export type WsFrame = WsTextFrame | WsBinaryFrame | WsCloseFrame;

/**
 * 宿主提供的 WebSocket 长连接。
 *
 * **没有「注册回调」这种用法**：宿主函数只能收发 JSON，JS 函数传不进来。
 * 改用拉取模型，插件自己循环消费：
 *
 * ```js
 * const id = await ctx.ws.connect(url);
 * for (;;) {
 *     const frame = await ctx.ws.recv(id);
 *     if (frame.type === 'close') break;
 *     handle(frame);
 * }
 * ```
 */
export interface WsApi {
    /** 建连。握手成功后 resolve 为连接 id；失败时 reject。 */
    connect(url: string, options?: WsOptions): Promise<string>;

    /**
     * 取下一条帧；当前没有帧时挂起，直到帧到达或连接终结。
     *
     * 同一条连接**同一时刻只允许一个** `recv` 在等待，第二个会同步抛错。
     *
     * @throws 连接不存在、或已关闭且帧已取完
     */
    recv(id: string): Promise<WsFrame>;

    /**
     * 发一条文本帧。
     *
     * @throws 连接不在 `open` 状态时同步抛错
     */
    send(id: string, text: string): void;

    /**
     * 发一条二进制帧。字节每个应在 0~255。
     *
     * @throws 连接不在 `open` 状态、或字节越界时同步抛错
     */
    sendBinary(id: string, bytes: Bytes): void;

    /**
     * 主动关闭。
     *
     * `code` 只允许 `1000` 或 `3000~4999`，`reason` 不超过 123 个 UTF-8 字节——
     * 这是 WebSocket 协议自身的限制，越界宿主会同步抛错而不是发出去再说。
     */
    close(id: string, code?: number, reason?: string): void;

    /** 读连接状态与积压计数，用于自检与日志。 */
    state(id: string): WsState;
}

// ---------------------------------------------------------------------------
// 实时订阅
// ---------------------------------------------------------------------------

/** 建立订阅的可选项。 */
export interface LiveOptions {
    /** 握手请求额外请求头。 */
    headers?: HeaderMap;
}

/** `ctx.live.state()` 的返回值。 */
export interface LiveState {
    /** `closed` 之后 `next` 取完剩余事件会报错。 */
    state: 'connecting' | 'open' | 'closed';

    /** 是否处于暂停投递状态。 */
    paused: boolean;

    /** 已到达、但插件还没取走的事件数。 */
    queued: number;

    /** 因插件消费过慢被丢弃的事件数。 */
    dropped: number;

    /** 已连续重连次数，连上后清零。 */
    attempts: number;
}

/** 连接建立（首次或重连成功）。 */
export interface LiveOpenEvent {
    type: 'open';
    /** true 表示这是断线后的重连成功，false 表示首次连上。 */
    reconnected: boolean;
}

/** 收到一条文本消息。 */
export interface LiveMessageEvent {
    type: 'message';
    data: string;
}

/** 连接断开，宿主正在按指数退避重连。 */
export interface LiveReconnectingEvent {
    type: 'reconnecting';
    /** 第几次重连（从 1 开始）。 */
    attempt: number;
    /** 本次重连等待的毫秒数。 */
    delayMs: number;
}

/** 订阅终结，之后不再产出事件。 */
export interface LiveClosedEvent {
    type: 'closed';
    code: number;
    reason: string;
    /** 主动关闭或对端正常关闭为 true；连接失败导致终结为 false。 */
    clean: boolean;
    /** 终结原因；正常关闭为 null。 */
    error: string | null;
}

export type LiveEvent =
    | LiveOpenEvent
    | LiveMessageEvent
    | LiveReconnectingEvent
    | LiveClosedEvent;

/**
 * 宿主托管的实时订阅。
 *
 * 与 {@link WsApi} 的分工：`ws` 是原始连接（建连/收发/重连都由插件自己管），
 * `live` 由宿主负责断线重连、心跳与暂停/恢复，插件只消费事件。
 *
 * **同样是拉取模型**：宿主函数收不了 JS 回调，插件用循环取事件：
 *
 * ```js
 * const id = ctx.live.watch('wss://gw/events');
 * for (;;) {
 *     const ev = await ctx.live.next(id);
 *     if (ev.type === 'closed') break;
 *     if (ev.type === 'message') handle(ev.data);
 * }
 * ```
 *
 * 只投递**文本帧**；二进制帧会被丢弃并记一条宿主日志。
 */
export interface LiveApi {
    /**
     * 建一个订阅，**同步**返回订阅 id。
     *
     * 连接结果通过 `next` 取到的 `open` / `closed` 事件给出，
     * 因此不必处理「Promise 成功但连接马上又掉了」的两段状态。
     *
     * @throws 超过每插件 8 条订阅上限、或 url 非法时同步报错
     */
    watch(url: string, options?: LiveOptions): string;

    /**
     * 取下一个事件；当前没有事件时挂起。
     *
     * 同一条订阅**同一时刻只允许一个** `next` 在等待，第二个会同步抛错。
     *
     * @throws 订阅不存在、或已关闭且事件已取完
     */
    next(id: string): Promise<LiveEvent>;

    /**
     * 暂停投递。
     *
     * 暂停期间收到的消息只保留**最新一条**，恢复时投递它——
     * 页面不可见时应该关心「现在是什么状态」，而不是补播攒下的历史。
     * 连接状态事件（open/reconnecting）不受暂停影响。
     */
    pause(id: string): void;

    /** 恢复投递，并把暂停期间保留的最新一条消息交给等待方或队列。 */
    resume(id: string): void;

    /** 主动关闭订阅：取消重连，产出一条 `closed` 事件。 */
    close(id: string): void;

    /** 读订阅状态与积压计数，用于自检与日志。 */
    state(id: string): LiveState;
}

// ---------------------------------------------------------------------------
// 流式输出
// ---------------------------------------------------------------------------

/**
 * 把生成中的片段推给界面。**同步返回，不等待界面**。
 *
 * 与 HTTP / WS 的根本区别：那两个是「插件问宿主」，这个是「插件告诉宿主」。
 * 宿主不做确认、不做排队、也不回传任何结果，所以调用后立刻继续跑自己的逻辑。
 *
 * 三条使用约定：
 * 1. 只在 `onAction` 执行期间推送——别的时机推出去没有任何人接收，内容会被丢掉；
 * 2. 推的是**新增片段**，不是完整回复。宿主负责拼接，插件不要自己累积后整段重发；
 * 3. 最终结论必须通过 `onAction` 的返回值（`refreshUi` 的区块）给出。
 *    增量只是给用户「在动」的感觉，刷新后的区块才是权威结果——两者不一致时以区块为准。
 *
 * ```js
 * for (const chunk of chunks) {
 *     ctx.stream.emit(chunk);
 * }
 * // 完整消息列表由插件自己组装后作为最终结果返回
 * return { type: 'refreshUi', blocks: blocks };
 * ```
 */
export interface StreamApi {
    /**
     * 推一段增量文本。
     *
     * @param text 片段内容。空串会被忽略；单段过大时宿主按缓冲区上限自然丢弃最旧的片段，
     *             所以不要把整篇回复一次性当一段推。
     */
    emit(text: string): void;
}

// ---------------------------------------------------------------------------
// 其它能力
// ---------------------------------------------------------------------------

/** 字符串 → 字节数组。插件需自己实现，`ctx.crypto.*` 只收字节。 */
export interface CryptoApi {
    md5Hex(bytes: Bytes): string;
    sha1Base64(bytes: Bytes): string;
    sha256Base64(bytes: Bytes): string;
    sha256Hex(bytes: Bytes): string;

    /** SHA-256，字节进、字节出（32 字节）。需要原始摘要时用这个，不是 hex。 */
    sha256Bytes(bytes: Bytes): Bytes;

    /**
     * 安全随机字节，等价于 `crypto.getRandomValues(new Uint8Array(n))`。
     *
     * @param length 1~4096，越界宿主抛错
     */
    randomBytes(length: number): Bytes;
}

export interface CodecApi {
    /** 标准 Base64（带 `=` 补齐）。 */
    base64Encode(bytes: Bytes): string;
    /** 标准 Base64 解码，返回字节数组，不是字符串。 */
    base64Decode(text: string): Bytes;

    /** URL-safe Base64，**不带 `=` 补齐**，与上游 `toBase64Url` 输出一致。 */
    base64UrlEncode(bytes: Bytes): string;
    /** URL-safe Base64 解码；带不带 `=` 都能解。非法输入返回空数组。 */
    base64UrlDecode(text: string): Bytes;

    /**
     * UTF-8 编码。QuickJS 没有 `TextEncoder`，用这个替代。
     *
     * @param text 允许空串（结果是零字节）
     */
    utf8Encode(text: string): Bytes;

    /**
     * UTF-8 解码。QuickJS 没有 `TextDecoder`，用这个替代。
     *
     * 与 `TextDecoder` 默认行为一致：非法字节序列解成替换符 `\uFFFD`，不抛错。
     */
    utf8Decode(bytes: Bytes): string;
}

/**
 * 插件私有文件目录，卸载时清空。
 *
 * 只能读写相对路径，`..` 会被宿主的规范化检查拦掉。
 */
export interface FilesApi {
    /** 读文本；不存在返回 null。 */
    read(path: string): string | null;

    /** 写文本（覆盖）。 */
    write(path: string, content: string): void;

    /**
     * 读二进制，返回 base64；不存在返回 null。
     *
     * 别用 `read` 读二进制：它走 UTF-8 解码，图片 / protobuf 会**不可逆**损坏。
     */
    readBase64(path: string): string | null;

    /** 写二进制（内容为 base64）。base64 非法时宿主报错，不会写空文件。 */
    writeBase64(path: string, base64: string): void;

    /** 列出私有目录下的文件名。 */
    list(): string[];
}

/**
 * 插件实例私有的小数据存储（草稿、阅读位置、私钥等）。
 *
 * ## 定位
 *
 * 作用域天然是 `pluginId + instanceId`：同一插件的两个账号互不可见，
 * 也不会同步到别的设备（需要跨设备共享请用 `ctx.credentials` 的非敏感槽位）。
 * 落盘为插件私有目录下的 `storage.json`，卸载插件时随之清空。
 *
 * ## 约束
 *
 * - key 必须匹配 `^[A-Za-z0-9._-]{1,128}$`，否则抛错；
 * - value 必须是**字符串**（按 UTF-8 计字节），单条上限 64 KiB；
 * - 单个插件实例的总量上限 1 MiB，超出抛错，需先用 `remove` / `clear` 腾出空间。
 *
 * ## 适合存什么
 *
 * 一次几 KB 以内、丢了可以重建的东西：表单草稿、列表阅读位置、上次同步游标。
 * 不要拿它当数据库：条目多、体积大、需要查询时，应该用 `ctx.dataset`。
 */
export interface StorageApi {
    /** 读一条；没设置过返回 null。 */
    get(key: string): string | null;

    /** 写一条（同名覆盖）；key 或配额不合规时抛错。 */
    set(key: string, value: string): void;

    /** 删一条；本来就不存在时静默成功。 */
    remove(key: string): void;

    /** 清空本插件实例的全部小数据。 */
    clear(): void;

    /** 当前占用与上限（字节）。 */
    quota(): StorageQuota;
}

/** `ctx.storage.quota()` 的返回值。 */
export interface StorageQuota {
    /** 已用字节数：所有 value 的 UTF-8 字节数之和 */
    used: number;
    /** 总量上限（字节），当前为 1 MiB */
    limit: number;
}

/**
 * 声明式页面读取规格（`ctx.surface.read`）。
 *
 * 宿主只认选择器与字段映射，**不接受任意 JS**：脚本由宿主生成并执行，
 * 插件无法借读取通道点击、输入、滚动或导航。
 *
 * 属性读取有白名单：`href / src / title / alt / datetime / data-*`；
 * `value` 等可能泄露密码框内容的属性一律返回 null。
 */
export interface SurfaceReadSpec {
    /** 结果根节点选择器；缺省为 `body` */
    selector?: string;
    /** 最多返回多少条，1~100，缺省 20 */
    limit?: number;
    /** 先等这个选择器出现（最多 3 秒）再读取；超时按空结果返回 */
    waitFor?: string;
    /** 字段名 → 取法；`selector` 缺省表示根节点自身 */
    fields: Record<string, { selector?: string; attr?: string }>;
}

/**
 * 登录态同步（`ctx.auth.ensureSession`）。
 *
 * ## 解决什么问题
 *
 * 用户在插件自己的沉浸页里登录后，那份 Cookie 存在 WebView 里；而 `ctx.http`
 * 走的是宿主为本插件单独派生的 CookieJar，两套存储互不相通。于是「用户明明
 * 已登录，取『我的』数据仍返回匿名」。
 *
 * `ensureSession` 把**本插件白名单内站点自己那份** Cookie 搬进本插件的 HTTP
 * 会话，之后 `ctx.http.get('/session/current.json')` 就带上了登录态。
 * 它不会让用户重新登录，也不会把宿主凭据透给插件。
 *
 * ## 使用前提
 *
 * 1. manifest `requires` 必须声明 `ctx.auth.ensureSession`，否则调用直接抛错；
 * 2. 当前端必须注入 `WebCookieProvider`。Android 与桌面（WebView2 沉浸通道）均已支持；
 *    都没有通道的旧宿主会在加载期拒载。
 *
 * ## 安全边界
 *
 * - 只能同步 manifest `httpAllowlist` 里的站点；传其它站点会被拒绝；
 * - 返回值只含 Cookie 名，**不含值**：插件拿不到凭据原文；
 * - 同步的是「插件自己打开的沉浸页」那份登录态，不是宿主账号凭据。
 */
export interface AuthApi {
    /**
     * 把沉浸页已有的登录态同步到本插件的 HTTP 会话。
     *
     * @param spec.origin 要同步的站点；缺省取 `httpAllowlist` 的第一个域名
     * @returns `loggedIn` 为 true 表示 Cookie 已就绪，可以取「我的」数据；
     *   为 false 时 `reason` 说明原因（通常是「沉浸页尚未登录」），
     *   插件应引导用户打开沉浸页登录
     */
    ensureSession(spec?: { origin?: string }): Promise<EnsureSessionResult>;
}

/** `ctx.auth.ensureSession` 的结果。 */
export interface EnsureSessionResult {
    /** 本插件 HTTP 会话里是否已有该站点的登录 Cookie */
    loggedIn: boolean;
    /** 已同步的 Cookie 名（不含值），便于插件判断关键凭据是否存在 */
    cookieNames: string[];
    /** `loggedIn` 为 false 时的原因说明 */
    reason?: string;
}

/**
 * 声明式读取当前沉浸页（只读）。
 *
 * ## 使用前提
 *
 * 1. manifest `requires` 必须声明 `ctx.surface.read`，否则调用直接抛错；
 * 2. 本插件的沉浸页容器正在前台（折叠/关闭后没有可读取的页面）；
 * 3. 未触发限流：全局每分钟最多 30 次。
 *
 * ## 只读与边界
 *
 * - 只有外站页面可读；包内页（`lbplugin.localhost`）不支持；
 * - 结果总大小上限 64 KB，单字段文本截断到 4096 字符；
 * - 站点改版会让选择器失效：读取只作补充，结构化数据仍应优先走站点 API。
 *
 * ## 失败语义
 *
 * 失败时 Promise **reject**（与 `ctx.http.*` 一致），插件应在 catch 里回落到
 * API 或提示用户；不要把它当成「页面没有内容」。
 */
export interface SurfaceApi {
    /**
     * 读取当前沉浸页的结构化信息。
     *
     * @returns 每条结果的字段名与取到的文本/属性值；没有命中节点时返回空数组
     */
    read(spec: SurfaceReadSpec): Promise<Array<Record<string, string | null>>>;

    /**
     * 在插件自己的沉浸页里发起**同源 GET**，取回站点返回的 JSON（`ctx.surface.json`）。
     *
     * ## 什么时候用它
     *
     * 站点（linux.do 等）用 Cloudflare 挡「机器客户端」时，`ctx.http` 从宿主进程
     * 直连会被 403；而沉浸页发出的同源请求带着真实浏览器指纹与站点自己的
     * `cf_clearance`，能正常返回。
     *
     * ## 宿主强制的边界
     *
     * 1. 只允许 manifest `httpAllowlist` 内的站点，别的一律拒绝；
     * 2. 只允许 GET，没有 method 参数；
     * 3. 每分钟最多 30 次，响应上限 512 KB，15 秒超时。
     *
     * ## 容器
     *
     * 优先复用当前打开的、属于本插件的沉浸页；没有打开时宿主会静默拉起一个，
     * 取完即关。因此首次调用可能比 `ctx.http` 慢（要等页面就绪）。
     *
     * @param spec.url 完整地址（必须同源白名单内）
     * @returns 站点返回的 JSON（已解析为对象/数组）
     */
    json<T = unknown>(spec: SurfaceJsonSpec): Promise<T>;
}

/** `ctx.surface.json` 的入参 */
export interface SurfaceJsonSpec {
    /** 完整地址；不在 manifest `httpAllowlist` 内会被拒绝 */
    url: string;
}

/**
 * 插件数据集总线。
 *
 * provider 通过 `publish` 把自己的数据交给宿主保存，consumer 在 manifest
 * `consumes` 声明并通过用户授权后，用 `query` 按 `seq` 游标增量读取。
 *
 * ## 三条硬约束
 *
 * 1. 只能发布 manifest `datasets` 声明过的数据集；归属由宿主绑定，无法伪造。
 * 2. 只能读取 `consumes` 里声明过、且已授权的数据集。
 * 3. `seq` 单调递增且永不重置。遇到 `hasGap` 说明早期记录已被淘汰，
 *    **不要静默把游标重置为 0**，应先与目标端核对再从 `earliestSeq - 1` 续读。
 */
export interface DatasetApi {
    /**
     * 发布一批记录。
     *
     * `upsert`（默认）按 `recordId` 覆盖：`data` 序列化后完全相同则 no-op，
     * 不新增行、不分配新 `seq`——可以放心每轮重发同一批数据。
     * `replace` 会先清空该数据集再写入（`seq` 仍从上一个值续，不会重置）。
     *
     * @param options.records 单次最多 500 条、合计不超过 1 MiB，超限整体报错
     * @returns `lastSeq` 是本次发布后的游标上界
     */
    publish(options: {
        key: string;
        schema: number;
        mode?: 'upsert' | 'replace';
        cursor?: string;
        records: Array<{ id: string; at?: number; data: unknown }>;
    }): {
        accepted: number;
        unchanged: number;
        rejected: number;
        evicted: number;
        lastSeq: number;
        updatedAt: number;
    };

    /**
     * 按 `seq` 增量读取。
     *
     * 只返回 `seq > afterSeq` 的记录，`nextSeq` 供下次调用。
     * `hasMore` 为真时继续翻页；`hasGap` 为真表示中间有记录已被淘汰。
     *
     * @param options.instanceId 省略时按「默认实例 → 唯一实例」消歧；
     *   provider 有多个账号且无默认实例时报 `DATASET_INSTANCE_AMBIGUOUS`
     * @param options.limit 1~500，默认 200
     */
    query(options: {
        provider: string;
        key: string;
        schema: number;
        instanceId?: string;
        afterSeq?: number;
        limit?: number;
    }): {
        records: Array<{ seq: number; id: string; at: number; data: unknown }>;
        nextSeq: number;
        hasMore: boolean;
        hasGap: boolean;
        earliestSeq: number | null;
        lastSeq: number;
        providerInstanceId: string;
        updatedAt: number;
    };

    /**
     * 查询数据集元信息（记录数、占用、最新游标）。不返回真实数据。
     */
    info(options: {
        provider: string;
        key: string;
        schema: number;
        instanceId?: string;
    }): {
        displayName: string;
        recordCount: number;
        totalBytes: number;
        lastSeq: number;
        earliestSeq: number | null;
        updatedAt: number;
        schema: number;
        providerInstanceId: string;
    };
}

/**
 * 凭据槽位存取。**只有 manifest 的 `credentialSpec` 声明过的槽位能用。**
 */
export interface CredentialsApi {
    /** 取不到返回 null。 */
    get(slot: string): string | null;

    /** 写入（覆盖）。 */
    set(slot: string, value: string | null): void;

    put(slot: string, value: string): void;

    remove(slot: string): void;

    /** 清空本插件全部凭据。 */
    clear(): void;
}

/**
 * 会话推送通道：插件 → 宿主。
 *
 * 只在会话期间有效。事件是**受控 JSON**，不是任意 UI——宿主只认下面几种，
 * 未知 `type` 直接报错（便于开发期发现拼写错误），不会静默丢弃。
 */
export interface SessionApi {
    /**
     * 推一条会话事件。
     *
     * | type | 字段 | 作用 |
     * |---|---|---|
     * | `message` | `role`、`text` | 追加一条完整消息 |
     * | `delta` | `text` | 追加到当前回复末尾（增量，不是累计） |
     * | `status` | `text`、`inputEnabled` | 状态文案与输入可用性 |
     * | `clear` | 无 | 清空消息 |
     * | `refreshUi` | 无 | 请宿主重拉 `detailUi`（问题卡等非用户操作触发的界面变化） |
     * | `closed` | `reason` | 插件侧关闭会话 |
     */
    emit(payload: string): void;
}

/**
 * 日志。**这是唯一的日志出口**，`console.log` 进不了宿主的日志页。
 *
 * 四条硬约定：
 * 1. 日志失败不能影响业务（包 try/catch）；
 * 2. 不写敏感值（密码、令牌、完整账号）；
 * 3. URL 只记路径（签名常在 query 上）；
 * 4. 关键分支都要留一行。
 */
export interface LogApi {
    d(tag: string, message: string): void;
    i(tag: string, message: string): void;
    w(tag: string, message: string): void;
    e(tag: string, message: string): void;
}

/**
 * 扫码。
 *
 * - 返回 Promise：等用户扫完才落定。**必须 `await`**，
 *   直接取值会拿到挂起标记而不是条码
 * - 落定值是条码内容；用户取消返回 `null`（不是错误）
 * - `continuous` 为 true 时命中后不关闭，可连续扫多个，完成时返回最后一个
 * - 平台没有扫码能力（如桌面）或后台调用（界面未就绪）时 Promise 以可读错误拒绝
 *
 * 需要相机权限：首次调用时由平台申请，被拒会以可读错误返回。
 */
export interface BarcodeApi {
    scan(continuous?: boolean): Promise<string | null>;
}

/** 已落库的历史指标样本。 */
export interface MetricSample {
    /** `YYYY-MM-DD` */
    date: string;
    /**
     * 数值。
     *
     * 宿主桥接按字符串下发（`s.value.toString()`），TS 在两侧都可能出现，
     * 用之前请 `Number(...)` 转一次。
     */
    value: string | number;
}

/** 上报给宿主的原始条目。 */
export interface RawRecord {
    timestamp: number;
    value: number;
    detail?: string;
}

/**
 * 插件上下文。
 *
 * 插件源码里直接引用裸 `ctx`（不 import），由宿主在每次调用插件方法时注入。
 *
 * `session` 只在会话期间可用：宿主在调用 `sessionStart` 之前就挂上
 * `ctx.session.emit`，`sessionStop` 之后移除。
 */
/**
 * 宿主驱动的后台任务。
 *
 * 插件只声明任务并导出 `taskStep(request)`：宿主在自己的线程/协程里按批调用，
 * **批次之间释放插件线程**，详情页/列表不会被长任务堵住。进度进入任务环，
 * 取消在批次边界生效。
 *
 * 约束：
 * 1. 同一 `(pluginId, instanceId)` 同时只允许 1 个运行中任务，重复 `run` 会被拒绝；
 * 2. `taskStep` 必须幂等：先把游标写进 `ctx.files` 再返回，崩溃后从落盘值续跑；
 * 3. 单批应在 `budgetMs`（默认 5 秒）内返回；宿主 30 秒兜底按失败处理。
 */
export interface TaskApi {
    /**
     * 启动任务，立即返回；真正的执行由宿主按批推进。
     *
     * 宿主不支持时抛错（如 Rust 核心不可用），
     * 插件应捕获并回退到「详情页进度环 + 小批量动作」。
     */
    run(options: {
        /** 插件自定义任务类型，`taskStep` 据此分支 */
        kind: string;
        /** 任务环标题 */
        title: string;
        /** 总量，用于进度 */
        total?: number;
        /** 单位，如「条」「张」 */
        unit?: string;
        /** 起始游标；缺省由插件在 `taskStep` 里自行初始化 */
        cursor?: string;
        /** 单批时间预算（毫秒），默认 5000 */
        budgetMs?: number;
    }): { id: number };

    /** 读取任务状态；未登记返回 null。 */
    status(id: number): {
        id: number;
        running: boolean;
        done: number;
        total: number | null;
        message: string | null;
        failed: boolean;
        cancelled: boolean;
    } | null;
}

export interface PluginCtx {
    credentials: CredentialsApi;
    files: FilesApi;
    storage: StorageApi;
    surface: SurfaceApi;
    auth: AuthApi;
    session: SessionApi;
    http: HttpApi;
    crypto: CryptoApi;
    codec: CodecApi;
    ws: WsApi;
    live: LiveApi;
    stream: StreamApi;
    dataset: DatasetApi;
    task: TaskApi;
    log: LogApi;

    /**
     * 读本插件已落库的指标，不发网络请求。
     *
     * @param metricKey manifest 里声明的 metricKey
     * @param days 取最近多少天，默认 7
     */
    recentMetrics(metricKey: string, days?: number): MetricSample[];

    /**
     * 读本插件历史指标并按时间桶聚合，返回图表点（按时间升序，空桶补 0）。
     *
     * 周桶以**周一**为起点，按宿主本地时区划分。数据源是按天聚合的指标表，
     * 因此 `bucket` 只支持 `day / week / month`；传 `hour` 会报错
     * （日聚合数据无法还原小时颗粒度）。
     *
     * 多个指标各调一次、拼成折线图的多序列即可实现叠加对比。
     *
     * @param options.metricKey manifest 里声明的 metricKey
     * @param options.days 最近多少天（含今天），默认 30
     * @param options.bucket 桶粒度，默认 `day`
     * @param options.agg 聚合方式，默认 `avg`
     */
    metricSeries(options: {
        metricKey: string;
        days?: number;
        bucket?: 'day' | 'week' | 'month';
        agg?: 'avg' | 'min' | 'max' | 'sum' | 'count';
    }): Array<{ label: string; value: number }>;

    /**
     * 请求宿主按天回补历史数据（宿主逐日调用本插件的 `fetch`）。
     *
     * 与插件自己在 `onAction` 里跑循环的区别：宿主**每天一次独立调用**，
     * 调用之间释放插件线程，详情页等请求可以插进来；进度进任务环，可取消。
     *
     * 宿主不支持时**抛错**（不要当成成功）：插件应自行回退到本地分批逻辑，
     * 否则会出现「点了回补、任务环没动静、数据也没动」的假成功。
     *
     * @param days 回补天数（含今天），宿主会夹到合理范围
     * @returns 宿主任务 id（仅用于日志，插件无需保存）
     */
    backfill(days: number): number;

    /**
     * 上报原始条目。
     *
     * @param date 缺省用本次采集日；按日回补历史时显式传
     */
    reportRawRecords(metricKey: string, records: RawRecord[], date?: string): void;

    /**
     * 标记「这个指标查过、但这天确实没数据」。
     *
     * **必须在请求成功后调用**。请求失败时调用它，会把「网络断了」
     * 显示成「当天没有数据」，用户会去怀疑设备而不是网络。
     *
     * @param date 缺省用本次采集日
     */
    reportMetricQueried(metricKey: string, date?: string): void;

    /**
     * 给某个指标**加上**一个值（累加，不是覆盖）。
     *
     * ## 和 `fetch` 的分工
     *
     * `fetch` 是宿主定时拉取的「每日聚合量」；这个函数是插件在任意时刻上报的
     * 「刚刚发生了一件事」。会话完成一轮、任务失败一次，都走这条。
     *
     * 同一天同一指标多次调用会累加——这正是事件计数想要的。
     * 需要覆盖语义请返回 `fetch` 的结果，不要用 `report` 硬凑。
     *
     * `metricKey` 必须属于 manifest 的 `metrics`；未声明的键会被丢弃并记一条
     * 宿主告警（写进去就是一行没有量纲、没人能解释的数据）。
     *
     * **不保证幂等**：只在自己确知「这件事发生了一次」时调用，
     * 不要在重试循环里调用。
     *
     * @param value 本次增量，通常是 1
     * @param at 归属日期 `yyyy-MM-dd`；缺省为宿主本地时区的今天
     */
    report(metricKey: string, value: number, at?: string): void;

    /**
     * 发一条本地通知。
     *
     * ## 宿主替你做的事
     *
     * - **限频**：每个插件每小时最多 10 条，超出返回 `delivered: 'none'` 且
     *   `reason: 'rate-limited'`，不抛异常（通知失败不该打断业务逻辑）。
     * - **同 tag 覆盖**：相同 `tag` 的通知复用同一个 id，新的一条覆盖旧的，
     *   适合「同步进度」这类只需要看最新状态的提示。
     * - **权限**：Android 13+ 需要用户授予通知权限；未授权时返回 `none`。
     *
     * ## 点击行为
     *
     * 点击回到 LifeBoard（当前不保证直达插件详情页）。不要指望点击一定会发生：
     * 用户可能直接划掉通知。
     *
     * @param options.title 标题，**必填**（为空时调用失败）
     * @param options.body 正文
     * @param options.tag 同 tag 覆盖
     * @returns 实际送达程度；`delivered` 为 `weak` / `strong` / `none`
     */
    notify(options: {
        title: string;
        body?: string;
        tag?: string;
    }): { delivered: 'weak' | 'strong' | 'none'; reason?: string };

    /**
     * 调起平台扫码界面（实现见 {@link BarcodeApi}）。
     */
    barcode: BarcodeApi;

    /** 本插件 id。 */
    pluginId(): string;
}

// 见 index.d.ts：这条语句让本文件成为模块，export type { … } from './ctx.js' 才生效。
// 缺少它时 TS 把本文件当全局脚本，所有 re-export 静默退化成 any。
export {};
