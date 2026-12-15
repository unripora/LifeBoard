const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const source = fs.readFileSync(require.resolve('../../src-tauri/src/plugins/surface_fetch.js'), 'utf8');

// 运行宿主实际注入的脚本，使用可控制完成顺序的本地响应和时钟。
function page() {
  const timers = new Set();
  const pending = new Map();
  const window = {};
  const run = vm.runInNewContext(source, {
    window, AbortController,
    setTimeout(fn) { timers.add(fn); return fn; },
    clearTimeout(fn) { timers.delete(fn); },
    fetch(url, { signal }) {
      return new Promise((resolve, reject) => pending.set(url, {
        signal, reject, finish: text => resolve({ text: () => text }),
      }));
    },
  });
  return { run, pending, timers, window };
}

const flush = () => new Promise(resolve => setImmediate(resolve));

test('同页两次取数按正序和逆序完成时都只能领取各自的结果一次', async () => {
  for (const order of [['a', 'b'], ['b', 'a']]) {
    const { run, pending, timers, window } = page();
    for (const id of ['a', 'b']) assert.equal(run(id, id, 20000), 'started');
    for (const id of order) {
      assert.equal(run(id).state, 'pending');
      pending.get(id).finish(JSON.stringify({ id }));
      await flush();
    }
    for (const id of ['a', 'b']) {
      assert.equal(run(id).data.id, id);
      assert.equal(run(id).state, 'expired');
    }
    assert.equal(timers.size, 0);
    assert.equal(window.__lbSurfaceJsonRequests.size, 0);
  }
});

test('超时中止请求，迟到结果不会写入重开的页面', async () => {
  const { run, pending, timers } = page();
  run('1', 'a', 20000);
  const next = page();
  next.run('2', 'b', 20000);
  for (const expire of timers) expire();
  assert.equal(pending.get('a').signal.aborted, true);
  pending.get('a').finish('42');
  await flush();
  assert.equal(run('1').state, 'expired');
  assert.equal(next.run('1').state, 'expired');
  assert.equal(next.run('2').state, 'pending');
});

test('无效正文与网络失败不回传原文，领取错误后释放槽位', async () => {
  const { run, pending, timers } = page();
  run('1', 'a', 20000);
  run('2', 'b', 20000);
  pending.get('a').finish('invalid');
  pending.get('b').reject(Error('internal'));
  await flush();
  assert.equal(run('1').error, '响应不是 JSON');
  assert.equal(run('2').error, '页面取数失败');
  assert.equal(timers.size, 0);
});
