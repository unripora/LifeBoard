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
    }
});
