const { test } = require('node:test');
const assert = require('node:assert/strict');
const { loadSource, deferred, flush } = require('./helpers/load-source.cjs');

function fixture(responses = {}) {
  const calls = [], messages = [], subscriptions = [];
  const listeners = new Set();
  const frame = { src: '', contentWindow: { postMessage: (data) => messages.push(data) } };
  const hooks = [];
  let index = 0;
  let queued = [];
  const same = (a, b) => a && b && a.length === b.length && a.every((v, i) => Object.is(v, b[i]));
  const react = {
    useRef(value) {
      const key = index++;
      if (!hooks[key]) hooks[key] = { current: value };
      return hooks[key];
    },
    useState(value) {
      const key = index++;
      if (!hooks[key]) hooks[key] = { value };
      return [hooks[key].value, (next) => { hooks[key].value = next; }];
    },
    useMemo(fn, deps) {
      const key = index++;
      if (!same(hooks[key]?.deps, deps)) hooks[key] = { deps, value: fn() };
      return hooks[key].value;
    },
    useEffect(fn, deps) {
      const key = index++;
      if (!same(hooks[key]?.deps, deps)) queued.push(() => {
        hooks[key]?.cleanup?.();
        hooks[key] = { deps, cleanup: fn() };
      });
    },
  };
  const jsx = (type, props) => {
    if (type === 'iframe') props.ref.current = frame;
    return { type, props };
  };
  const bridge = {
    on(event, handler) { subscriptions.push(event); return () => {}; },
    async call(method, params) {
      calls.push({ method, params });
      if (responses[method]) return responses[method]();
      if (method === 'plugin.proxy.status') return { available: true, running: true, baseUrl: 'http://127.0.0.1:19890' };
      if (method === 'plugin.proxy.token') return { token: '测试代理令牌' };
      return { ok: true };
    },
  };
  const protocol = loadSource('src/plugin-iframe/protocol.ts');
  const { PluginFrame } = loadSource('src/plugin-iframe/PluginFrame.tsx', {
    react, 'react/jsx-runtime': { jsx, jsxs: jsx }, '../bridge': { bridge }, './protocol': protocol,
    '../media/player': { isMediaMethod: () => false },
  }, { window: {
    addEventListener: (_, fn) => listeners.add(fn),
    removeEventListener: (_, fn) => listeners.delete(fn),
  } });
  return {
    calls, messages, subscriptions,
    render(external) {
      index = 0; queued = [];
      const tree = PluginFrame({ pluginId: 'demo', instanceId: 'account-a', external });
      queued.forEach((effect) => effect());
      return tree.props.children.find((node) => node?.type === 'iframe');
    },
    send(data) {
      for (const listener of listeners) listener({ source: frame.contentWindow, origin: 'http://192.168.1.9', data });
    },
    hello() { return messages.find((m) => m.type === 'hello'); },
  };
}
const envelope = (ch, extra) => ({ lbf: 1, ch, ...extra });

test('外部网页不握手、不订阅事件、不接受伪造插件调用', async () => {
  const f = fixture();
  const iframe = f.render('http://192.168.1.9:3000');
  iframe.props.onLoad();
  f.send(envelope('forged', { type: 'ready' }));
  f.send(envelope('forged', { type: 'call', method: 'plugin.action', requestId: '1' }));
  await flush();
  assert.equal(f.messages.length, 0);
  assert.equal(f.calls.length, 0);
  assert.equal(f.subscriptions.length, 0);
  assert.equal(iframe.props.sandbox, undefined);
});

test('包内网页继续握手并使用宿主掌握的插件和实例身份', async () => {
  const f = fixture(); const iframe = f.render(); iframe.props.onLoad();
  const { ch } = f.hello();
  f.send(envelope(ch, { type: 'ready' })); await flush();
  assert.equal(f.messages.find((m) => m.type === 'init').payload.proxy.token, '测试代理令牌');
  f.send(envelope(ch, { type: 'call', method: 'plugin.action', requestId: '1',
    params: { pluginId: 'other', instanceId: 'other', actionId: 'refresh' } }));
  await flush();
  const call = f.calls.find((c) => c.method === 'plugin.action');
  assert.equal(call.params.pluginId, 'demo');
  assert.equal(call.params.instanceId, 'account-a');
  assert.equal(iframe.props.sandbox, 'allow-scripts');
});

for (const waitingMethod of ['plugin.proxy.status', 'plugin.proxy.token']) {
  test(`切到外部网页后，晚到的 ${waitingMethod} 不能泄露初始化载荷`, async () => {
    const pending = deferred();
    const f = fixture({ [waitingMethod]: () => pending.promise });
    f.render();
    f.send(envelope(f.hello().ch, { type: 'ready' })); await flush();
    f.render('http://192.168.1.9:3000');
    const count = f.messages.length;
    pending.resolve(waitingMethod.endsWith('status')
      ? { available: true, running: true, baseUrl: 'http://127.0.0.1:19890' }
      : { token: '不可泄露的迟到令牌' });
    await flush();
    assert.equal(f.messages.length, count);
    assert.equal(f.messages.some((m) => m.type === 'init'), false);
    if (waitingMethod.endsWith('status')) {
      assert.equal(f.calls.some((c) => c.method === 'plugin.proxy.token'), false);
    }
  });
}
