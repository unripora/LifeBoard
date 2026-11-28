// DSH 会话层的线上调用：列会话、发 prompt、跟随会话流。
//
// 依据：`deepseek-ai/deepseek-harness` 的
//   `packages/api/session-controller/src/types.ts`（请求/响应与 follow 帧）
//   `packages/api/session-controller/src/index.ts`（`@Remote('list')` 等装饰器）
//
// ## 两条通道分工
//
// | 用途 | 通道 | 原因 |
// |---|---|---|
// | 列会话、发 prompt、中断 | `POST /api/session/*` | 一问一答，不必管 streamId |
// | 收消息与流式增量 | WS `session/follow` 流 | 服务端主动推送，必须常驻订阅 |
//
// ## 消息从哪来
//
// `session/follow` 的帧有三种（`SessionFollowFrame`）：
// - `snapshot`：打开时的窗口（历史 + 是否还有更多）
// - `event`：一条新落库事件（`user/message`、`assistant/message`、`tool/result` 等）
// - `assistant-stream`：**流式增量**，`start`/`chunk`/`end` 三段
//
// 正文最终以 `assistant/message` 事件的落库版本为准；`assistant-stream`
// 只是让用户提前看到「正在写」。两者不一致时以事件为准——这与宿主
// 对 `ctx.stream.emit` 的约定一致（增量仅即时展示，权威结果是最终区块）。

/// <reference path="../types/index.d.ts" />

import { MuxConnection } from './mux.js';
import { rpcCall, type RpcOptions } from './rpc.js';

/** 会话列表里的一行（只取界面与路由要用的字段） */
export interface SessionSummary {
    sessionId: string;
    updatedAt: number;
    running: boolean;
    blank: boolean;
    /** 是否有一台在线的 Agent 持有它——决定「能不能发消息」 */
    agentAvailable: boolean;
    cwd?: string;
    parentSessionId?: string;
    /** 子代理会话不该出现在主列表里 */
    origin?: string;
    /**
     * 会话标题（宿主 `title` 投影）。
     *
     * 这是唯一能让人认出「这是哪条对话」的字段：`sessionId` 只是随机 id，
     * 工作目录只说明在哪跑的，都不代表聊了什么。
     */
    title?: string;
}

/**
 * 列可见会话。
 *
 * 返回按活动时间排序。`agentAvailable` 为 false 的会话只能看历史，
 * 发 prompt 会被服务端拒绝（需要 resume），所以首期只允许选可用会话。
 *
 * ## 为什么是 `_request: {}`
 *
 * Remote 端点的 `args` 里每个键都对应**服务端方法的一个形参名**，不是随便起的。
 * `@Remote('list') list(_request: SessionListRequest, signal)` 的首参就叫
 * `_request`，所以必须送 `{_request: {}}`。少这个键会报
 * `args fields do not match the descriptor: missing "_request"`。
 */
export async function listSessions(options: RpcOptions): Promise<SessionSummary[]> {
    const value = await rpcCall<{ items?: unknown[] }>(options, 'session/list', { _request: {} });
    const items = Array.isArray(value.items) ? value.items : [];
    const out: SessionSummary[] = [];
    for (const raw of items) {
        const row = readSummary(raw);
        // 子代理会话是父会话的实现细节，混进列表会让人以为有多个对话
        if (row !== null && row.origin !== 'subagent') out.push(row);
    }
    return out;
}

function readSummary(raw: unknown): SessionSummary | null {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
    const r = raw as Record<string, unknown>;
    // 没有 sessionId 的行没法路由，丢弃比留一个点不动的条目好
    if (typeof r.sessionId !== 'string' || r.sessionId.length === 0) return null;
    const row: SessionSummary = {
        sessionId: r.sessionId,
        updatedAt: typeof r.updatedAt === 'number' ? r.updatedAt : 0,
        running: r.running === true,
        blank: r.blank === true,
        agentAvailable: r.agentAvailable === true,
    };
    if (typeof r.cwd === 'string' && r.cwd.length > 0) row.cwd = r.cwd;
    if (typeof r.parentSessionId === 'string') row.parentSessionId = r.parentSessionId;
    if (typeof r.origin === 'string') row.origin = r.origin;
    const title = readProjectedTitle(r);
    if (title !== undefined) row.title = title;
    return row;
}

/**
 * 读宿主给的会话标题。
 *
 * 标题是宿主的 `title` 投影，随列表一起下发在 `projections.values.title`。
 * 它是**唯一**能区分「这是哪条对话」的信息：`sessionId` 是随机 id，
 * 工作目录只说明在哪跑的。没有标题时返回 `undefined`，由界面退回 id 显示。
 */
function readProjectedTitle(row: Record<string, unknown>): string | undefined {
    const projections = asRecord(row.projections);
    const values = asRecord(projections?.values);
    const title = values?.title;
    if (typeof title !== 'string') return undefined;
    const trimmed = title.trim();
    return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * 发一条 prompt。
 *
 * ## 请求体的四个字段都必须有
 *
 * `sessionId` 定会话；`mode: 'queue'` 表示「排队执行」（另一选项是 `steer`，
 * 用于打断当前回合插话，首期不用）；`content` 是内容块数组，纯文本就是
 * `[{type:'text', text}]`；`clientTimeZone` 让服务端按用户时区解释时间。
 *
 * ## 重发不安全
 *
 * prompt 会写进会话日志。网络抖动时重发可能让同一条消息出现两次，
 * 所以 `retry: false` 已在 [rpcCall] 里定死。
 *
 * 服务端对同一 `requestId` 的重复提交返回原接受结果（幂等），
 * 因此这里也带上 requestId，方便未来做「重试同一请求」而不重发。
 */
export async function promptSession(
    options: RpcOptions,
    sessionId: string,
    text: string,
    requestId: string,
): Promise<void> {
    // 形参名叫 `request`（`prompt(request: SessionPromptRequest, signal)`），
    // 所以 args 里必须是 `request` 这个键
    await rpcCall<{ accepted: true }>(options, 'session/prompt', {
        request: {
            sessionId,
            mode: 'queue',
            content: [{ type: 'text', text }],
            requestId,
        },
    });
}

// ---------------------------------------------------------------------------
// 用户问答（ask_user_question）
// ---------------------------------------------------------------------------

/** 一个可选项；`label` 既是展示文案，也是回传值 */
export interface UserQuestionOption {
    label: string;
    description?: string;
}

/** 一道等待回答的题 */
export interface UserQuestionItem {
    id: string;
    question: string;
    detail?: string;
    header?: string;
    options?: UserQuestionOption[];
    multiSelect?: boolean;
    /** 是否允许「其他」文字答案；审批/计划评审是固定选项，置 false */
    allowCustom?: boolean;
}

/** 一条等待回答的调用 */
export interface PendingUserQuestion {
    callId: string;
    state: 'open' | 'continued';
    questions: UserQuestionItem[];
}

/** 一道题的答案：选中项按 label 原样回传，`custom` 是选项之外的文字 */
export interface UserQuestionAnswerItem {
    id: string;
    selected: string[];
    custom?: string;
}

/**
 * 读某个会话当前还能回答的问题。
 *
 * ## 为什么读投影而不是等事件
 *
 * DSH 把 timed `ask_user_question` 折进 `userQuestions` 投影：
 * `session/projections` 返回 `values.userQuestions.active`，里面就是还能回答
 * 的调用。插件不在 Host 进程内，拿不到 `user-questions/request` waterfall；
 * 投影是唯一稳定可读的数据源。
 *
 * 注意：**只有带 wait/callId 的 timed 请求会进投影**，纯 blocking 请求不在其中。
 * 后者在当前 App 里拿不到，界面会显示为空——这是协议边界，不是解析遗漏。
 *
 * @param sessionId 要读哪条会话
 * @returns 可回答的调用；接口不认或没有时返回空数组，**请求失败返回 null**
 *   （调用方据此保留上一次缓存，而不是把问题卡误清掉）
 */
export async function fetchUserQuestions(
    options: RpcOptions,
    sessionId: string,
): Promise<PendingUserQuestion[] | null> {
    try {
        const value = await rpcCall<{
            values?: { userQuestions?: { active?: unknown[] } };
        }>(options, 'session/projections', { request: { sessionId } });
        const active = value.values?.userQuestions?.active;
        if (!Array.isArray(active)) return [];
        const out: PendingUserQuestion[] = [];
        for (const raw of active) {
            const parsed = readPendingQuestion(raw);
            if (parsed !== null) out.push(parsed);
        }
        return out;
    } catch {
        // 老版本 Host 可能没有这个端点；问答不是对话主链路，失败时保留旧缓存
        return null;
    }
}

/**
 * 提交一整批答案。
 *
 * `answer(agent, callId, answer)` 的 `agent` 在 Typert 线上的 wire 名是
 * `agentId`，类型是 SessionId——所以这里传 `{agentId: sessionId}`，
 * 而不是看起来更自然的 `sessionId`。
 *
 * @param answers 与题目逐题对应；长度不符会被 Host 拒绝
 */
export async function answerQuestions(
    options: RpcOptions,
    sessionId: string,
    callId: string,
    answers: UserQuestionAnswerItem[],
): Promise<void> {
    await rpcCall(options, 'userQuestions/answer', {
        agentId: sessionId,
        callId,
        answer: { answers },
    });
}

function readPendingQuestion(raw: unknown): PendingUserQuestion | null {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
    const row = raw as Record<string, unknown>;
    if (typeof row.callId !== 'string' || row.callId.length === 0) return null;
    const questions = Array.isArray(row.questions) ? row.questions.map(readQuestion).filter((q): q is UserQuestionItem => q !== null) : [];
    if (questions.length === 0) return null;
    const state = row.state === 'continued' ? 'continued' : 'open';
    return { callId: row.callId, state, questions };
}

function readQuestion(raw: unknown): UserQuestionItem | null {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
    const row = raw as Record<string, unknown>;
    if (typeof row.id !== 'string' || row.id.length === 0) return null;
    if (typeof row.question !== 'string' || row.question.trim().length === 0) return null;
    const item: UserQuestionItem = { id: row.id, question: row.question.trim() };
    if (typeof row.detail === 'string' && row.detail.trim().length > 0) item.detail = row.detail.trim();
    if (typeof row.header === 'string' && row.header.trim().length > 0) item.header = row.header.trim();
    if (row.multiSelect === true) item.multiSelect = true;
    // 审批与计划评审是固定选项：给一个「其他」输入框只会让用户以为
    // 随便填什么都算批准
    const intent = asRecord(row.intent);
    const kind = typeof intent?.kind === 'string' ? intent.kind : '';
    item.allowCustom = kind !== 'approval' && kind !== 'plan-review';
    if (Array.isArray(row.options)) {
        const options = row.options.map(readOption).filter((o): o is UserQuestionOption => o !== null);
        // 没有有效选项时保持 undefined：宿主会退回「只能填自定义答案」
        if (options.length > 0) item.options = options;
    }
    return item;
}

function readOption(raw: unknown): UserQuestionOption | null {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
    const row = raw as Record<string, unknown>;
    if (typeof row.label !== 'string' || row.label.trim().length === 0) return null;
    const option: UserQuestionOption = { label: row.label.trim() };
    if (typeof row.description === 'string' && row.description.trim().length > 0) {
        option.description = row.description.trim();
    }
    return option;
}

// ## 为什么不传 clientTimeZone
//
// 服务端只接受 `UTC` 或合法的 IANA 名称（如 `Asia/Shanghai`），
// 传 `+08:00` 这种偏移量会被 `session/invalid-time-zone` 拒掉。
// 而 QuickJS 没有完整的 `Intl`，拿不到 IANA 名称——`Intl` 可能不存在，
// `resolvedOptions()` 也可能返回 `undefined`。
//
// 好在这个字段是**可选**的：省略时服务端退回它自己的时区。
// 猜一个错的比不传更糟（会把用户消息的时间标到别的时区），所以直接省略。

/**
 * 中断当前回合。
 *
 * 走 `session/control` 之外没有专门的 cancel 端点，DST 的取消语义绑定在
 * 会话的 live 状态上。首期不做中断，留这个注释是为了说明「为什么没有」：
 * 不是漏了，是需要先确认哪个端点承担它。
 */

// ---------------------------------------------------------------------------
// 会话跟随流
// ---------------------------------------------------------------------------

/**
 * 从 follow 流里解析出来的一条消息
 */
export interface FollowMessage {
    role: 'user' | 'assistant' | 'system';
    text: string;
    /** 可折叠的处理过程（工具调用、思考片段）；空表示没有可展开的内容 */
    detail?: string;
    /** prompt.requestId 的服务端回执，来源是 message.source.rpcId */
    rpcId?: string;
}

/** 跟随流的回调 */
export interface FollowHandlers {
    /** 打开时的历史消息（snapshot 帧） */
    onSnapshot(messages: FollowMessage[]): void;
    /** 远端 turn 开始；assistant attempt 的重试不代表新 turn */
    onTurnStart(): void;
    /** 新 attempt 或未提交 attempt 结束，撤回临时展示 */
    onAttemptReset(): void;
    /** 一条新落库的消息 */
    onMessage(message: FollowMessage): void;
    /** 流式增量：助手正在写的片段（**增量**，不是累计） */
    onDelta(text: string): void;
    /** 这一轮结束（以 `turn/end` 为准，见 [handleFollowFrame]） */
    onTurnEnd(): void;
    /**
     * 这一轮以错误结束。
     *
     * 必须单独回调而不是并进 [onTurnEnd]：用户需要看到「为什么没回复」。
     * 实测最常见的形态是模型 provider 返回 503（`xingchi API error (503)`），
     * 服务端会自动重试 5 次，全失败才落到 `turn/end` 的 error 分支。
     */
    onError(message: string): void;
    /** 流失败或被关闭 */
    onClosed(reason: string): void;
    /**
     * 收到一条**落库事件**（不是流式增量）。
     *
     * 用途是「界面可能需要重建」：待回答问题只存在于 projection 里，
     * 不在消息正文里，收到 `tool/call` 这类事件时插件要重新读一次投影。
     * 实现方应自行去抖。
     */
    onActivity?(): void;
}

/**
 * 打开一条 `session/follow` 订阅。
 *
 * 返回的对象用于关闭。调用方必须保证只开一条——多条会收到重复帧，
 * 表现为消息重复出现。
 */
export async function followSession(
    gateway: string,
    sessionId: string,
    handlers: FollowHandlers,
): Promise<{ close(): void }> {
    const mux = await MuxConnection.connect(gateway);
    // `follow(request: SessionFollowRequest, signal)`：形参名 `request`，
    // 其内部直接是 `address`（`SessionAddress` 是平铺对象，没有额外包装）。
    //
    // 两个开关都必须显式给，少一个就「收得到历史、收不到新消息」：
    // - `activate: true`：不传时这是**被动读取**，服务端发完 snapshot 就结束流
    //   （`web/controller.ts:62` 只有它为 true 才 `retain()` 提升成长期订阅）
    // - `assistantStream: true`：不传就只有落库事件，没有逐字增量
    const stream = mux.open('session/follow', {
        args: {
            request: {
                address: { kind: 'session', sessionId },
                activate: true,
                assistantStream: true,
            },
        },
    });
    let closed = false;
    const state: FollowState = { attemptId: null, nextIndex: 0, revision: -1 };

    void (async () => {
        try {
            // 循环**永不因一轮对话结束而退出**。
            //
            // 这里踩过一个严重的坑：早先版本在「助手消息落库」或
            // `assistant-stream` 的 `end` 时 return，顺手把整条订阅关了。
            // 表现是第一条消息有回复、第二条永远没反应——因为流已经没了。
            // 一轮结束只是「可以恢复输入框」，订阅必须一直活着等下一轮。
            for (;;) {
                const value = await stream.next();
                if (closed) return;
                handleFollowFrame(value, handlers, state);
            }
        } catch (error) {
            if (closed) return;
            const reason = error instanceof Error ? error.message : String(error);
            handlers.onClosed(reason);
        } finally {
            mux.close();
        }
    })();

    return {
        close() {
            if (closed) return;
            closed = true;
            stream.cancel();
            mux.close();
        },
    };
}

/**
 * 处理一帧 follow 数据。
 *
 * ## 为什么返回 void 而不是「该不该继续」
 *
 * 早先版本返回 `'stop'` 让调用方结束读取循环，这是个错误设计：
 * 一轮对话结束不等于订阅结束。现在由调用方无条件循环，
 * 只有 `close()` 或连接错误才会停。
 */
interface FollowState {
    attemptId: string | null;
    nextIndex: number;
    revision: number;
}

function handleFollowFrame(
    value: unknown,
    handlers: FollowHandlers,
    state: FollowState,
): void {
    if (typeof value !== 'object' || value === null) return;
    const frame = value as Record<string, unknown>;

    if (frame.type === 'snapshot') {
        const records = Array.isArray(frame.records) ? frame.records : [];
        const messages: FollowMessage[] = [];
        for (const record of records) {
            const message = readEventMessage(record);
            if (message !== null) messages.push(message);
        }
        handlers.onSnapshot(messages);
        handlers.onActivity?.();
        // snapshot 没有 running；运行态初值由 session/list 提供。
        const baseline = asRecord(frame.assistantStream);
        state.revision = typeof baseline?.revision === 'number' ? baseline.revision : -1;
        const attempt = asRecord(baseline?.activeAttempt);
        state.attemptId = typeof attempt?.attemptId === 'string' ? attempt.attemptId : null;
        state.nextIndex = typeof attempt?.nextIndex === 'number' ? attempt.nextIndex : 0;
        if (state.attemptId !== null) {
            handlers.onTurnStart();
            handlers.onAttemptReset();
            // 重连快照保存的是紧凑流：保留每个 text-chunks 成员的 delta 边界。
            for (const raw of Array.isArray(attempt?.stream) ? attempt.stream : []) {
                const record = asRecord(raw);
                if (record?.type === 'text-chunks' && Array.isArray(record.texts)) {
                    for (const text of record.texts) if (typeof text === 'string') handlers.onDelta(text);
                } else if (record?.type === 'chunk') {
                    const text = readChunkText(record.chunk);
                    if (text.length > 0) handlers.onDelta(text);
                }
            }
        }
        return;
    }

    if (frame.type === 'event') {
        // 先通知「可能有界面变化」：问题卡出现时往往只有一条 tool/call 事件，
        // 没有消息正文，等到 onMessage 就永远等不到
        handlers.onActivity?.();
        const event = readEventObject(frame);
        if (event === null) return;
        // `turn/end` 才是**一轮**的真正结束。
        //
        // 一次 turn 可能经历多次 attempt：provider 报错会自动重试（实测 503
        // 重试 5 次，共 6 次 attempt）。拿 `assistant-stream` 的 `end` 当结束，
        // 会在同一轮里误报 6 次「已完成」，输入框反复闪。
        if (event.type === 'turn/start') {
            handlers.onTurnStart();
            return;
        }
        if (event.type === 'turn/end') {
            state.attemptId = null;
            const failure = readTurnEndError(event);
            if (failure !== null) handlers.onError(failure);
            handlers.onTurnEnd();
            return;
        }
        const message = readEventMessage(frame);
        if (message !== null) handlers.onMessage(message);
        return;
    }

    if (frame.type === 'assistant-stream') {
        const inner = frame.frame;
        if (typeof inner !== 'object' || inner === null) return;
        const f = inner as Record<string, unknown>;
        // revision 是连接内单调的展示版本；index 是 attempt 内稠密帧序号。
        // 重复帧只能按协议身份过滤，绝不能按 text 前缀猜成累计值。
        if (typeof f.revision !== 'number' || f.revision <= state.revision) return;
        if (typeof f.attemptId !== 'string') return;
        if (f.type === 'start') {
            state.revision = f.revision;
            state.attemptId = f.attemptId;
            state.nextIndex = 0;
            handlers.onTurnStart();
            handlers.onAttemptReset();
            return;
        }
        if (f.attemptId !== state.attemptId || f.index !== state.nextIndex) return;
        state.revision = f.revision;
        if (f.type === 'chunk') {
            state.nextIndex += 1;
            const text = readChunkText(f.chunk);
            if (text.length > 0) handlers.onDelta(text);
        } else if (f.type === 'end') {
            state.attemptId = null;
            // attempt 结束不解锁输入；只有 turn/end 才结束一轮。
            const outcome = asRecord(f.outcome);
            if (outcome?.kind !== 'committed' || outcome.eventType !== 'assistant/message') {
                handlers.onAttemptReset();
            }
        }
    }
}

/** 从 `{type:'event', event:{...}}` 里取出事件对象 */
function readEventObject(raw: unknown): Record<string, unknown> | null {
    if (typeof raw !== 'object' || raw === null) return null;
    const frame = raw as Record<string, unknown>;
    if (frame.type !== 'event') return null;
    const event = frame.event;
    if (typeof event !== 'object' || event === null || Array.isArray(event)) return null;
    return event as Record<string, unknown>;
}

function asRecord(value: unknown): Record<string, unknown> | null {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
        ? value as Record<string, unknown> : null;
}

/**
 * 从 `turn/end` 事件里读出失败原因。
 *
 * 实测形态：`data.reason = {kind:'error', error:{message, code}}`。
 * 成功结束时 `kind` 是 `'user'` / `'complete'` 之类，不算失败。
 */
function readTurnEndError(event: Record<string, unknown>): string | null {
    const data = event.data;
    if (typeof data !== 'object' || data === null) return null;
    const reason = (data as Record<string, unknown>).reason;
    if (typeof reason !== 'object' || reason === null) return null;
    const r = reason as Record<string, unknown>;
    if (r.kind !== 'error') return null;
    const err = r.error;
    if (typeof err === 'object' && err !== null) {
        const message = (err as Record<string, unknown>).message;
        if (typeof message === 'string' && message.length > 0) return message;
    }
    return '本轮执行失败';
}

/**
 * 从一条落库事件里读出消息。
 *
 * 只认三种 surface 消息：`user/message`、`assistant/message`、`system/message`。
 * 其它事件（`turn/start`、`tool/result`、`request/header` 等）不产生聊天气泡——
 * 把它们也塞进会话区块会让用户看到一堆内部过程。
 */
function readEventMessage(raw: unknown): FollowMessage | null {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
    const record = raw as Record<string, unknown>;
    // `snapshot.records` 是 `{type:'event', event:{...}}`，live 帧直接是 event
    const event = record.type === 'event' && typeof record.event === 'object' && record.event !== null
        ? record.event as Record<string, unknown>
        : record;
    const type = event.type;
    if (typeof type !== 'string') return null;

    const role = type === 'user/message'
        ? 'user'
        : type === 'assistant/message'
            ? 'assistant'
            : type === 'system/message'
                ? 'system'
                : null;
    if (role === null) return null;

    const data = typeof event.data === 'object' && event.data !== null
        ? event.data as Record<string, unknown>
        : {};
    const parsed = readMessageContent(data.message ?? data);
    // 正文和折叠区都空：这条事件没有可展示内容（纯工具结果等），不产生气泡
    if (parsed.text.length === 0 && parsed.detail.length === 0) return null;
    // user/message 的 data 本身就是 UserMessage；assistant/system 才有 message 包装。
    const body = asRecord(data.message) ?? data;
    const source = asRecord(body.source);
    const rpcId = typeof source?.rpcId === 'string' ? source.rpcId : undefined;
    return parsed.detail.length > 0
        ? { role, text: parsed.text, detail: parsed.detail, rpcId }
        : { role, text: parsed.text, rpcId };}

/**
 * 从 `data.message` 里拼出正文与可折叠的处理过程。
 *
 * 消息体是 `{role, content: [...]}`，`content` 是块数组：
 * - `text`：对话正文
 * - `reasoning` / `tool-call` / `image` / `file` 等：**处理过程**
 *
 * 处理过程不放进正文（否则会把对话淹掉），但也不该静默丢弃——
 * 用户排查「刚才发生了什么」时需要能展开看。所以汇总成一段 `detail`，
 * 由宿主渲染成折叠区；汇总不出有用信息时留空，界面上不出现折叠入口。
 *
 * 正文里若夹着宿主注入的 `<system-reminder>` 上下文（时间采样、模型切换等），
 * 那是给模型的调度信息，必须剥掉。
 */
function readMessageContent(raw: unknown): { text: string; detail: string } {
    if (typeof raw !== 'object' || raw === null) return { text: '', detail: '' };
    const message = raw as Record<string, unknown>;
    const content = message.content;
    if (typeof content === 'string') return { text: stripHostContext(content), detail: '' };
    if (!Array.isArray(content)) return { text: '', detail: '' };

    const parts: string[] = [];
    const process: string[] = [];
    for (const block of content) {
        if (typeof block !== 'object' || block === null) continue;
        const b = block as Record<string, unknown>;
        if (b.type === 'text' && typeof b.text === 'string') {
            const text = stripHostContext(b.text);
            if (text.length > 0) parts.push(text);
            continue;
        }
        const line = describeBlock(b);
        if (line.length > 0) process.push(line);
    }
    return {
        text: parts.join('\n').trim(),
        detail: dedupeLines(process).join('\n'),
    };
}

/**
 * 把一个非文本块描述成一行可读文字。
 *
 * 只写「做了什么」，不倾倒原始负载：工具结果可能是一大段 JSON 或文件内容，
 * 塞进折叠区也读不了，还会把界面撑爆。
 */
function describeBlock(block: Record<string, unknown>): string {
    const type = typeof block.type === 'string' ? block.type : 'unknown';
    if (type === 'reasoning') {
        const text = typeof block.text === 'string' ? block.text.trim() : '';
        return text.length > 0 ? '思考：' + ellipsis(text, 160) : '';
    }
    if (type === 'tool-call') {
        const name = firstString(block.name, block.toolName, block.tool);
        return name.length > 0 ? '调用工具：' + name : '调用工具';
    }
    if (type === 'tool-result') {
        return ''; // 结果与调用成对出现，只报调用即可，避免重复
    }
    if (type === 'image') return '图片 ×1';
    if (type === 'file') {
        const name = firstString(block.name, block.filename);
        return name.length > 0 ? '文件：' + name : '文件 ×1';
    }
    return '';
}

function firstString(...values: unknown[]): string {
    for (const value of values) {
        if (typeof value === 'string' && value.trim().length > 0) return value.trim();
    }
    return '';
}

function ellipsis(text: string, limit: number): string {
    return text.length <= limit ? text : text.slice(0, limit) + '…';
}

/** 相邻重复行合并（多轮尝试常把同一工具重复列出） */
function dedupeLines(lines: string[]): string[] {
    const out: string[] = [];
    for (const line of lines) {
        if (out[out.length - 1] !== line) out.push(line);
    }
    return out;
}

/** 宿主注入的上下文片段，整段丢弃 */
const HOST_CONTEXT_BLOCK = /<system-reminder>[\s\S]*?<\/system-reminder>/gi;

/**
 * 剥掉 `<system-reminder>` 片段并整理空白。
 *
 * 这些片段由宿主的上下文插件写入用户消息：时间采样、浏览器时区、
 * 模型切换、附加说明等。它们对模型有意义，对「聊天记录」只是噪音。
 */
function stripHostContext(text: string): string {
    const stripped = text.replace(HOST_CONTEXT_BLOCK, '');
    if (stripped === text) return text.trim();
    // 整段被切掉后会留下连续空行
    return stripped.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

/** 从 assistant-stream 的 chunk 里读文本增量 */
function readChunkText(raw: unknown): string {
    if (typeof raw !== 'object' || raw === null) return '';
    const chunk = raw as Record<string, unknown>;
    // 只有 `text-delta` 带正文增量。DSH 的 `StreamChunk` 联合类型里还有
    // `reasoning-delta`（思考过程）、`tool-call-delta`（工具参数）、
    // `usage`、`finish`、`block-end`——都不该进正文气泡。
    // 尤其 `block-end` 带的是**完整块**，当增量拼会重复整段文字。
    if (chunk.type !== 'text-delta') return '';
    return typeof chunk.text === 'string' ? chunk.text : '';
}
