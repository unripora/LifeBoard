const { test } = require('node:test');
const assert = require('node:assert/strict');
const { loadSource, deferred } = require('./helpers/load-source.cjs');

function fixture() {
  const requests = [];
  const module = loadSource('src/store/pluginWeb.ts', { '../bridge': { bridge: {
    on: () => () => {},
    call(method, params) {
      const task = deferred(); requests.push({ ...task, method, params }); return task.promise;
    },
  } } });
  return { store: module.usePluginWeb, key: module.pluginWebKey, requests };
}
const page = (resolutionId, instanceId = '') => ({
  available: true, purpose: 'surface', instanceId, resolutionId,
  external: `http://192.168.1.1/${resolutionId}`,
});

test('同一实例旧解析晚到不覆盖新页面，也不返回旧快照', async () => {
  const { store, key, requests } = fixture();
  const old = store.getState().resolveSurface('demo');
  const current = store.getState().resolveSurface('demo');
  requests[1].resolve(page('new')); await current;
  requests[0].resolve(page('old'));
  assert.equal(await old, null);
  assert.equal(store.getState().pages[key('demo', '', 'surface')].resolutionId, 'new');
});

test('旧解析失败不覆盖新页面的成功状态', async () => {
  const { store, key, requests } = fixture();
  const old = store.getState().resolveSurface('demo');
  const current = store.getState().resolveSurface('demo');
  requests[1].resolve(page('new')); await current;
  requests[0].reject(new Error('旧网络失败')); await old;
  assert.equal(store.getState().errors[key('demo', '', 'surface')], null);
});

test('新解析失败后旧成功也不能复活页面', async () => {
  const { store, key, requests } = fixture();
  const old = store.getState().resolveSurface('demo');
  const current = store.getState().resolveSurface('demo');
  requests[1].reject(new Error('当前网络失败')); await current;
  requests[0].resolve(page('old')); await old;
  assert.equal(store.getState().pages[key('demo', '', 'surface')], undefined);
  assert.equal(store.getState().errors[key('demo', '', 'surface')], '当前网络失败');
});

test('不同实例的并行解析互不取消', async () => {
  const { store, key, requests } = fixture();
  const a = store.getState().resolveSurface('demo', 'a');
  const b = store.getState().resolveSurface('demo', 'b');
  requests[1].resolve(page('page-b', 'b')); await b;
  requests[0].resolve(page('page-a', 'a')); await a;
  assert.equal(store.getState().pages[key('demo', 'a', 'surface')].resolutionId, 'page-a');
  assert.equal(store.getState().pages[key('demo', 'b', 'surface')].resolutionId, 'page-b');
});

for (const resetAll of [false, true]) {
  test(`${resetAll ? '全部' : '单插件'}失效后在途解析不能写回`, async () => {
    const { store, key, requests } = fixture();
    const pending = store.getState().resolveSurface('demo');
    if (resetAll) store.getState().reset(); else store.getState().invalidate('demo');
    requests[0].resolve(page('stale'));
    assert.equal(await pending, null);
    assert.equal(store.getState().pages[key('demo', '', 'surface')], undefined);
  });
}

test('surface 解析命中缓存并后台重解析，变化在下次进入生效', async () => {
  const { store, key, requests } = fixture();
  const first = store.getState().resolveSurface('demo');
  requests[0].resolve(page('old')); await first;
  const cached = await store.getState().resolveSurface('demo');
  assert.equal(cached.resolutionId, 'old');
  assert.equal(requests.length, 2, '命中缓存时应在后台重解析');
  requests[1].resolve(page('new'));
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(store.getState().pages[key('demo', '', 'surface')].resolutionId, 'old');
  const next = await store.getState().resolveSurface('demo');
  assert.equal(next.resolutionId, 'new');
});

test('view 页面仍合并在途请求，完成后命中缓存', async () => {
  const { store, requests } = fixture();
  const first = store.getState().load('demo');
  const second = store.getState().load('demo');
  assert.equal(requests.length, 1);
  requests[0].resolve({ available: true }); await Promise.all([first, second]);
  await store.getState().load('demo');
  assert.equal(requests.length, 1);
});
