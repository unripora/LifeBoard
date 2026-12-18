import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadConnectStats, mergeTrustStats, parseConnectHtml } from '../linuxdo/connect.ts';
import { onAction } from '../linuxdo/main.ts';

// 宿主只在本地切换内嵌页签，不会为「热门」触发一次额外的 tab 动作。
test('刷新同时填充最新与热门，单栏失败保留原数据', async () => {
    const cache = new Map<string, string>();
    let round = 1;
    globalThis.ctx = {
        storage: {
            get: (key: string) => cache.get(key) ?? null,
            set: (key: string, value: string) => cache.set(key, value),
        },
        log: { i() {}, w() {} },
        auth: { ensureSession: async () => ({ loggedIn: false }) },
        http: {
            get: async (url: string) => {
                const top = url.endsWith('/top.json?period=weekly');
                if (top && round === 2) return { ok: false, status: 503 };
                const id = (top ? 100 : 0) + round;
                return { ok: true, json: { topic_list: { topics: [{ id, title: `话题${id}` }] } } };
            },
        },
    } as any;
    for (round = 1; round <= 2; round++) {
        const result = await onAction('refresh');
        assert.equal(result.type, 'refreshUi');
        const card = result.root.children.find((child) => child.widget?.id === 'linuxdo-topics');
        const lists = card.children[0].children.map((tab) => tab.children[0].feedItems);
        assert.deepEqual(lists.map((items) => items[0]?.launchRoute), [`/t/${round}`, '/t/101']);
        if (round === 2) assert.match(card.children[1].body, /热门 HTTP 503（缓存）/);
    }
});

function setupNetwork() {
    const store = new Map<string, string>();
    const calls: any[] = [];
    const http = {
        supportsEch: true,
        mode: 'ech',
        get: async (url: string, options?: unknown) => {
            calls.push({ url, options });
            return { ok: true, dnsMode: options ? http.mode : undefined,
                json: { topic_list: { topics: [{ id: 1, title: '新话题' }] } } };
        },
    };
    globalThis.ctx = {
        storage: {get: (k: string) => store.get(k) ?? null, set: (k: string, v: string) => store.set(k, v)},
        auth: {ensureSession: async () => ({loggedIn: false})}, log: {i() {}, w() {}}, http,
    } as any;
    return {http, calls, store};
}

test('默认关闭，开启后显示真实解析或代理，关闭恢复原请求', async () => {
    const {http, calls} = setupNetwork();
    await onAction('refresh');
    assert.equal(calls[0].options, undefined);
    assert.match(JSON.stringify(await onAction('doh-toggle')), /关闭 ECH 直连/);
    assert.match(JSON.stringify(await onAction('refresh')), /最新 已更新 · ECH/);
    assert.equal(calls[2].options.doh, 'ech');
    assert.equal(calls[3].options.followRedirects, false);
    http.mode = 'proxy';
    assert.match(JSON.stringify(await onAction('refresh')), /最新 已更新 · 代理/);
    await onAction('doh-toggle');
    await onAction('refresh');
    assert.equal(calls.at(-1).options, undefined);
});

test('旧宿主拒绝开启，已保存开启状态时不静默退回普通请求', async () => {
    const {http, calls, store} = setupNetwork();
    http.supportsEch = false;
    assert.equal((await onAction('doh-toggle')).type, 'showMessage');
    store.set('network.doh', 'ech');
    assert.match(JSON.stringify(await onAction('refresh')), /请求已暂停/);
    assert.equal(calls.length, 0);
    await onAction('doh-toggle');
    await onAction('refresh');
    assert.equal(calls.length, 2);
});

test('未确认模式不写缓存，资料卡仅在沉浸页失败后使用 DoH', async () => {
    const {http, calls, store} = setupNetwork();
    await onAction('doh-toggle');
    http.mode = '';
    await onAction('refresh');
    assert.equal(store.has('cache.topics.latest'), false);
    Object.assign(globalThis.ctx, {auth: {ensureSession: async () => ({loggedIn:true,cookieNames:[]})}, surface: {json:async () => ({})}});
    await onAction('surface-lifecycle', 'loaded');
    assert.equal(calls.length, 2);
    globalThis.ctx.surface.json = async () => {throw Error('未开窗')};
    await onAction('surface-lifecycle', 'minimized');
    assert.equal(calls[2].options.doh, 'ech');
});

const CONNECT_HTML = `<div class="card">
  <div class="card-subtitle">信任等级周期 · 近 100 天</div>
  <div class="tl3-ring"><div class="tl3-ring-label">访问天数</div><div class="tl3-ring-circle met" style="--val: 29; --max: 50"></div></div>
  <div class="tl3-bar-item"><div class="tl3-bar-label">浏览话题</div><div class="tl3-bar-nums">123/500</div><div class="tl3-bar-fill" style="--val: 123; --max: 500"></div></div>
  <div class="tl3-bar-item"><div class="tl3-bar-label">已读帖子</div><div class="tl3-bar-nums">23456/100000</div><div class="tl3-bar-fill" style="--val: 23456; --max: 100000"></div></div>
  <div class="tl3-bar-item"><div class="tl3-bar-label">获赞</div><div class="tl3-bar-nums">12 个</div><div class="tl3-bar-fill" style="--val: 12; --max: 20"></div></div>
  <div class="tl3-bar-item"><div class="tl3-bar-label">点赞</div><div class="tl3-bar-nums">20</div><div class="tl3-bar-fill" style="--val: 20; --max: 30"></div></div>
</div>`;

test('解析 connect 信任等级周期统计', () => {
    const stats = parseConnectHtml(CONNECT_HTML);
    assert.ok(stats);
    assert.equal(stats.daysVisited, 29);
    assert.equal(stats.topicsViewed, 123);
    assert.equal(stats.postsRead, 23456);
    assert.equal(stats.likesReceived, 12);
    assert.equal(stats.likesGiven, 20);
    assert.equal(stats.timePeriod, 100);
    assert.equal(parseConnectHtml(''), null);
    assert.equal(parseConnectHtml('<div class="card empty-state">暂无数据</div>'), null);
});

test('周期统计覆盖 summary 的对应字段，保留其余字段', () => {
    const merged = mergeTrustStats(
        {
            postsRead: 23499, topicsEntered: 1972, timeReadSeconds: 190192, daysVisited: 31,
            postsReadCount: 23499, postCount: 94, topicCount: 5, likesReceived: 137, likesGiven: 20,
        },
        {
            daysVisited: 29, topicsViewed: 123, topicsRepliedTo: 7, postsRead: 23456,
            likesGiven: 30, likesReceived: 12, timePeriod: 100,
        },
    );
    assert.ok(merged);
    assert.equal(merged.daysVisited, 29);
    assert.equal(merged.topicsEntered, 123);
    assert.equal(merged.postCount, 94);
    assert.equal(merged.timeReadSeconds, 190192);
});

test('connect 请求附带周期统计解析，失败返回 null', async () => {
    const store = new Map<string, string>();
    const calls: any[] = [];
    globalThis.ctx = {
        storage: { get: (key: string) => store.get(key) ?? null, set: (key: string, value: string) => store.set(key, value) },
        log: { i() {}, w() {} },
        auth: { ensureSession: async (spec: unknown) => ({ loggedIn: true, cookieNames: [], spec }) },
        http: {
            supportsEch: true,
            get: async (url: string, options?: unknown) => {
                calls.push({ url, options });
                return { ok: true, status: 200, body: CONNECT_HTML };
            },
        },
    } as any;
    const stats = await loadConnectStats();
    assert.equal(stats?.daysVisited, 29);
    assert.equal(calls[0].url, 'https://connect.linux.do/');
    assert.equal(calls[0].options.followRedirects, undefined);
    globalThis.ctx.http.get = async () => ({ ok: false, status: 403, body: '' });
    assert.equal(await loadConnectStats(), null);
});
