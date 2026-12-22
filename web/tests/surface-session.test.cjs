const { test } = require('node:test');
const assert = require('node:assert/strict');
const { loadSource, deferred } = require('./helpers/load-source.cjs');
const session = loadSource('src/surface/session.ts');
const { ownsContainerEvent, parseContainerEvent } = session;

function setup() {
  const frames = [];
  const cleared = [];
  const calls = [];
  const bridge = { async call(method, params) {
    calls.push({ method, params });
    if (method === 'settings.get') return 'granted';
    if (method === 'surface.skin.clear') cleared.push(params.resolutionId);
    if (method === 'surface.skin.set') return { state: 'active' };
  } };
  const globals = { requestAnimationFrame: fn => frames.push(fn) };
  const runtime = loadSource('src/store/surfaceRuntime.ts', { '../bridge': { bridge } }, globals);
  const skin = loadSource('src/store/surfaceSkin.ts', {
    '../bridge': { bridge },
    './surfaceRuntime': runtime,
  });
  const { useSurface } = loadSource('src/store/surface.ts', {
    '../bridge': { bridge },
    '../media/player': { suspendOwner() {}, stop() {}, async restore() {} },
    './surfaceRuntime': runtime,
    './surfaceSkin': skin,
  }, globals);
  return { state: useSurface.getState, cleared, calls, unmount() { while (frames.length) frames.shift()(); } };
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

test('跨插件多开：旧前台折叠带会话令牌，恢复回到同一会话', async () => {
  const { state, unmount } = setup();
  await state().enter('alpha', { instanceId: 'a', label: 'Alpha A' });
  state().bindSurfaceId('surface-1')
  const first = state().sessionId
  await state().enter('beta', { instanceId: 'b', label: 'Beta B' })
  assert.equal(state().pluginId, 'beta')
  assert.equal(state().collapsed.length, 1)
  const folded = state().collapsed[0]
  assert.equal(folded.pluginId, 'alpha')
  assert.equal(folded.instanceId, 'a')
  assert.equal(folded.surfaceId, 'surface-1')
  assert.equal(folded.sessionId, first)
  // 宿主最小化旧会话后补缩略图，只更新对应折叠条目
  state().updateCollapsedFrame('data:image/jpeg;base64,old', { surfaceId: 'surface-1' })
  assert.equal(state().collapsed[0].collapsedFrame, 'data:image/jpeg;base64,old')
  // 恢复折叠会话：会话编号推进以拒绝旧事件，令牌与插件身份保留；
  // 原前台 beta 被折叠保活，不丢失
  await state().resume({ surfaceId: 'surface-1' })
  assert.equal(state().phase, 'collapsed')
  assert.equal(state().pluginId, 'alpha')
  assert.equal(state().surfaceId, 'surface-1')
  assert.notEqual(state().sessionId, first)
  assert.equal(state().collapsed.length, 1)
  assert.equal(state().collapsed[0].pluginId, 'beta')
  state().finishResume()
  assert.equal(state().phase, 'foreground')
  // 折叠 beta 后再恢复 alpha：只剩对应条目被移除
  const collapsing = state().collapse({ keepSkin: true })
  assert.equal(state().phase, 'closed')
  assert.equal(state().collapsed.length, 2)
  unmount()
  await collapsing
  const alphaEntry = state().collapsed.find((item) => item.pluginId === 'alpha')
  assert.ok(alphaEntry)
  await state().resume({ sessionId: alphaEntry.sessionId })
  assert.equal(state().collapsed.length, 1)
  assert.equal(state().collapsed[0].pluginId, 'beta')
  assert.equal(state().pluginId, 'alpha')
})

test('关闭折叠会话会通知宿主定向关闭并清理对应条目', async () => {
  const { state, calls } = setup();
  await state().enter('alpha', { instanceId: 'a' })
  state().bindSurfaceId('surface-7')
  const sessionId = state().sessionId
  await state().enter('beta', { instanceId: 'b' })
  const before = state().collapsed.length
  await state().finishResume()
  const folded = state().collapsed[0]
  await state().closeCollapsed(folded.sessionId)
  assert.equal(state().collapsed.length, before - 1)
  const closeCall = calls.find((item) => item.method === 'surface.container.close')
  assert.ok(closeCall, '应调用宿主关闭')
  assert.equal(closeCall.params.surfaceId, 'surface-7')
  assert.equal(closeCall.params.sessionId, sessionId)
})

test('同一自然键快速连点合并为一次进入请求', async () => {
  const { state } = setup();
  const first = state().enter('alpha', { instanceId: 'a' })
  const second = state().enter('alpha', { instanceId: 'a' })
  assert.equal(first, second)
  await first
  assert.equal(state().phase, 'foreground')
  assert.equal(state().pluginId, 'alpha')
})

test('openFailed 与 surfaceId 事件字段可被解析', () => {
  const event = parseContainerEvent({
    pluginId: 'demo', instanceId: 'a', surfaceId: 'surface-3', sessionId: '9',
    code: 'SURFACE_OPEN_FAILED', message: '旧环境未释放', retryable: true,
  })
  assert.equal(event.surfaceId, 'surface-3')
  assert.equal(event.code, 'SURFACE_OPEN_FAILED')
  assert.equal(event.message, '旧环境未释放')
  assert.equal(event.retryable, true)
  assert.equal(parseContainerEvent({ pluginId: 'demo', surfaceId: ' ' }), null)
})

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
