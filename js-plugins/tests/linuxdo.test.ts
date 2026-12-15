import assert from 'node:assert/strict';
import { test } from 'node:test';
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
        supportsDoh: true,
        mode: 'cloudflare',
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
    assert.match(JSON.stringify(await onAction('doh-toggle')), /关闭 Cloudflare DoH/);
    assert.match(JSON.stringify(await onAction('refresh')), /最新 已更新 · DoH/);
    assert.equal(calls[2].options.doh, 'cloudflare');
    assert.equal(calls[3].options.followRedirects, false);
    http.mode = 'proxy';
    assert.match(JSON.stringify(await onAction('refresh')), /最新 已更新 · 代理/);
    await onAction('doh-toggle');
    await onAction('refresh');
    assert.equal(calls.at(-1).options, undefined);
});

test('旧宿主拒绝开启，已保存开启状态时不静默退回普通请求', async () => {
    const {http, calls, store} = setupNetwork();
    http.supportsDoh = false;
    assert.equal((await onAction('doh-toggle')).type, 'showMessage');
    store.set('network.doh', 'cloudflare');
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
    await onAction('profile-load');
    assert.equal(calls.length, 2);
    globalThis.ctx.surface.json = async () => {throw Error('未开窗')};
    await onAction('profile-load');
    assert.equal(calls[2].options.doh, 'cloudflare');
});
