const { test } = require('node:test');
const assert = require('node:assert/strict');
const { loadSource, deferred } = require('./helpers/load-source.cjs');
const session = loadSource('src/surface/session.ts');
const { ownsContainerEvent, parseContainerEvent } = session;

function setup() {
  const frames = [];
  const cleared = [];
  const bridge = { async call(method, params) {
    if (method === 'settings.get') return 'granted';
    if (method === 'surface.skin.clear') cleared.push(params.resolutionId);
    if (method === 'surface.skin.set') return { state: 'active' };
  } };
  const { useSurface } = loadSource('src/store/surface.ts', {
    '../bridge': { bridge },
    '../media/player': { suspendOwner() {}, stop() {}, async restore() {} },
  }, { requestAnimationFrame: fn => frames.push(fn) });
  return { state: useSurface.getState, cleared, unmount() { while (frames.length) frames.shift()(); } };
}

test('同插件重开或换账号后，旧关闭、最小化和旧打开确认均无效', async () => {
  const { state } = setup();
  await state().enter('demo', { instanceId: 'a' });
  const first = state().sessionId;
  const event = { pluginId: 'demo', sessionId: first };
  for (const instanceId of ['a', 'b']) {
    await state().enter('demo', { instanceId });
    const attempt = { sessionId: state().sessionId, kind: 'embedded' };
    assert.notEqual(first, attempt.sessionId);
    assert.equal(ownsContainerEvent(state(), attempt, event), false);
    const current = { ...event, sessionId: attempt.sessionId };
    assert.equal(ownsContainerEvent(state(), attempt, current), true);
    assert.equal(ownsContainerEvent(state(), attempt, { ...current, instanceId: 'other' }), false);
    assert.equal(ownsContainerEvent(state(), attempt, { ...current, pluginId: 'other' }), false);
    assert.equal(ownsContainerEvent(state(), { sessionId: first, kind: 'pending' }, current), false);
  }
});

test('无编号只兼容旧版，错误编号不能降级', () => {
  const owner = { pluginId: 'demo', sessionId: '3', phase: 'foreground' };
  for (const kind of ['legacy', 'pending', 'embedded', 'standalone']) {
    const attempt = { sessionId: '3', kind };
    assert.equal(ownsContainerEvent(owner, attempt, { pluginId: 'demo' }), kind === 'legacy');
  }
  for (const payload of [null, 0, {}, { pluginId: '' }, { pluginId: 'demo', instanceId: 2 },
    ...[null, ' ', 2].map(sessionId => ({ pluginId: 'demo', sessionId }))]) {
    assert.equal(parseContainerEvent(payload), null);
  }
});

for (const action of ['collapse', 'close']) {
  test(`${action} 延迟两帧期间重入，不能释放新注册`, async () => {
    const { state, unmount, cleared } = setup();
    await state().enter('demo');
    await state().prepareSkin({ resolutionId: 'old' });
    const sessionId = state().sessionId;
    const pending = state()[action]();
    assert.equal(ownsContainerEvent(state(), { sessionId, kind: 'embedded' }, { sessionId, pluginId: 'demo' }), false);
    if (action === 'collapse') await state().resume();
    else await state().enter('demo');
    assert.notEqual(state().sessionId, sessionId);
    await state().prepareSkin({ resolutionId: 'new' });
    unmount();
    await pending;
    assert.equal(state().resolutionId, 'new');
    assert.deepEqual(cleared, ['old']);
  });
}

test('内嵌确认要回传本次编号，原生事件保留编号和账号', async () => {
  const pending = deferred();
  let listener;
  const bridge = {
    call(method, input) { assert.equal(input.sessionId, '4'); return pending.promise; },
    on(name, fn) { listener = fn; return () => {}; },
  };
  const site = loadSource('src/surface/nativeSite.ts', {
    '../bridge': { bridge }, './session': session,
    './desktopSite': { hasDesktopShell: () => true }, './platform': { hasAndroidShell: () => false },
  });
  const opening = site.openNativeSite({ sessionId: '4', pluginId: 'demo', instanceId: 'b', url: 'about:blank' });
  pending.resolve({ accepted: true, embedded: true, sessionId: '3' });
  await assert.rejects(opening, /会话不匹配/);
  for (const subscribe of [site.onNativeSiteClosed, site.onNativeSiteMinimized]) {
    const events = [];
    subscribe(event => events.push(event));
    listener({ pluginId: 'demo', sessionId: 4 });
    listener({ pluginId: 'demo', sessionId: '4', instanceId: 'b' });
    assert.equal(events.length, 1);
    assert.equal(events[0].instanceId, 'b');
    assert.equal(events[0].sessionId, '4');
  }
});
