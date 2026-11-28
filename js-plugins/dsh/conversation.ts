// 插件侧展示账本：宿主只支持 append/delta/clear，这里维护一份可重放的已提交消息。
import type { FollowMessage } from './sessionWire.js';

/**
 * 展示账本。
 *
 * 除了保留原始消息用于重放，还负责把「连续的处理过程」合成一条。
 *
 * ## 为什么要合并
 *
 * 一轮里助手会连续落很多条只有处理过程（思考、工具调用）的消息。
 * 每条都发一个气泡的话，聊天区会被「查看处理过程」入口挤满，
 * 正文反而看不见。这里把同一段内的处理过程攒起来，
 * 等到段边界（正文落库、用户消息、系统消息、轮次结束）再合成一条发出。
 *
 * ## 段边界
 *
 * 出现下列任一情况，当前段结束，攒下的处理过程立即合并发出：
 * - 带正文的助手消息（正文是主体，处理过程属于它之前）
 * - 用户消息（宿主乐观追加的那条也一样）
 * - 系统消息（失败提示等）
 * - 轮次结束 / 本轮失败重来
 *
 * 被隔开的处理过程自然分成两段，各一个入口。
 *
 * ## 取舍
 *
 * 处理过程要等段结束才出现，段进行中只有「正在处理」状态兜底。
 * 换来的是一段只占一个入口，且不需要 `clear` 全量重放——重放会
 * 让列表重建、展开状态丢失。
 */
export class Conversation {
    private messages: FollowMessage[] = [];
    private readonly localRequests = new Set<string>();
    /** 当前段尚未展示的处理过程，按到达顺序累积 */
    private pendingDetail: string[] = [];
    /** 流式正文缓冲；宿主据此显示 pending 气泡 */
    buffer = '';

    constructor(private readonly emit: (event: unknown) => void) {}

    snapshot(messages: FollowMessage[]): void {
        this.messages = messages.slice(-500);
        this.buffer = '';
        this.pendingDetail = [];
        this.replay();
    }

    submitted(requestId: string, text: string): void {
        // 用户消息由宿主乐观追加；它同时是段边界，先把攒着的处理过程发出去，
        // 否则处理过程气泡会跑到这条用户消息后面
        this.flushProcess();
        // 提交已由宿主乐观追加；这里只保留重放与 rpcId 关联所需的记录。
        this.localRequests.add(requestId);
        if (this.localRequests.size > 500) {
            const oldest = this.localRequests.values().next().value;
            if (oldest !== undefined) this.localRequests.delete(oldest);
        }
        this.remember({ role: 'user', text });
    }

    message(message: FollowMessage): void {
        if (message.role === 'user' && message.rpcId !== undefined && this.localRequests.has(message.rpcId)) return;
        this.remember(message);

        // 纯处理过程先攒着：不立即成气泡，减少入口数量
        if (isProcessOnly(message)) {
            this.pendingDetail.push(message.detail as string);
            return;
        }

        if (message.role === 'assistant' && this.buffer.length > 0) {
            // 落库正文是权威结果，也结束宿主的 pending assistant 气泡。
            // 重放会带着账本里的处理过程一起重建，所以这里只清空待发状态。
            this.buffer = '';
            this.pendingDetail = [];
            this.replay();
            return;
        }

        this.flushProcess();
        this.emit(appendEvent(message));
    }

    delta(text: string): void {
        this.buffer += text;
        if (text.length > 0) this.emit({ type: 'delta', text });
    }

    resetAttempt(): void {
        if (this.buffer.length === 0) {
            // 没有流式正文，但可能攒着处理过程：轮次结束时把它们放出来
            this.flushProcess();
            return;
        }
        this.buffer = '';
        this.pendingDetail = [];
        this.replay();
    }

    private remember(message: FollowMessage): void {
        this.messages.push(message);
        if (this.messages.length > 500) this.messages.shift();
    }

    /** 把当前段攒下的处理过程合成一条发出 */
    private flushProcess(): void {
        if (this.pendingDetail.length === 0) return;
        const detail = this.pendingDetail.join('\n');
        this.pendingDetail = [];
        this.emit({ type: 'message', role: 'assistant', text: '', detail });
    }

    private replay(): void {
        this.emit({ type: 'clear' });
        // 重放同样按合并规则生成展示序列，保证刷新后与增量结果一致
        for (const message of mergePresentation(this.messages)) this.emit(appendEvent(message));
    }
}

/** 一条消息的宿主事件；处理过程随消息一起下发，由宿主折叠展示 */
function appendEvent(message: FollowMessage): unknown {
    return message.detail !== undefined && message.detail.length > 0
        ? { type: 'message', role: message.role, text: message.text, detail: message.detail }
        : { type: 'message', role: message.role, text: message.text };
}

/** 只有处理过程、没有正文的助手消息 */
function isProcessOnly(message: FollowMessage): boolean {
    return message.role === 'assistant'
        && message.text.trim().length === 0
        && message.detail !== undefined
        && message.detail.trim().length > 0;
}

/**
 * 把账本压成展示序列：连续纯处理过程合并成一条。
 *
 * 带正文的助手消息不参与合并——正文气泡自己带处理过程入口，
 * 合并进去会让人以为处理过程属于下一条正文。
 */
function mergePresentation(messages: FollowMessage[]): FollowMessage[] {
    const out: FollowMessage[] = [];
    let detail: string[] = [];
    const flush = (): void => {
        if (detail.length === 0) return;
        out.push({ role: 'assistant', text: '', detail: detail.join('\n') });
        detail = [];
    };
    for (const message of messages) {
        if (isProcessOnly(message)) {
            detail.push(message.detail as string);
            continue;
        }
        flush();
        out.push(message);
    }
    flush();
    return out;
}
