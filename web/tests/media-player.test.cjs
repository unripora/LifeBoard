const { test } = require('node:test');
const assert = require('node:assert/strict');
const { loadSource, deferred } = require('./helpers/load-source.cjs');

const request = (name = 'track') => ({ url: `https://media.example.test/${name}.mp3`, title: name });
function fixture() {
  const allowances = new Map();
  let plays = 0;
  let playResult = null;
  const events = new Map();
  const audio = {
    style: {}, src: '', currentTime: 0, duration: 60,
    setAttribute() {},
    getAttribute(key) { return key === 'src' ? this.src : null; },
    removeAttribute(key) { if (key === 'src') this.src = ''; },
    addEventListener(name, fn) { events.set(name, fn); },
    pause() {}, load() {},
    play() {
      plays++;
      if (playResult) return playResult;
      events.get('playing')?.();
      return Promise.resolve();
    },
  };
  const player = loadSource('src/media/player.ts', { '../bridge': { bridge: {
    call(method, { pluginId }) {
      const task = deferred(); allowances.set(pluginId, task); return task.promise;
    },
  } } }, { document: { createElement: () => audio, body: { appendChild() {} } } });
  return { player, audio, allowances, plays: () => plays,
    allow(id) { allowances.get(id).resolve({ effective: ['media.example.test'] }); },
    setPlayResult(result) { playResult = result; },
  };
}

for (const action of ['stop', 'pause', 'stopCurrent']) {
  test(`等待白名单期间 ${action} 后不能开播`, async () => {
    const f = fixture();
    const pending = f.player.play('a', request());
    const cancelled = assert.rejects(pending, /本次播放已取消/);
    f.player[action]('a'); f.allow('a'); await cancelled;
    assert.equal(f.plays(), 0);
    assert.equal(f.player.useMedia.getState().status, 'idle');
  });
}

test('切换插件会取消尚未建立会话的播放', async () => {
  const f = fixture();
  const pending = f.player.play('a', request());
  const cancelled = assert.rejects(pending, /本次播放已取消/);
  f.player.suspendOwner('b'); f.allow('a'); await cancelled;
  assert.equal(f.plays(), 0);
});

test('较早请求晚返回不能抢走较新插件的播放器', async () => {
  const f = fixture();
  const old = f.player.play('a', request('old'));
  const cancelled = assert.rejects(old, /本次播放已取消/);
  const current = f.player.play('b', request('new'));
  f.allow('b'); await current;
  f.allow('a'); await cancelled;
  assert.equal(f.plays(), 1);
  assert.equal(f.player.useMedia.getState().pluginId, 'b');
  assert.equal(f.audio.src, request('new').url);
});

test('同插件连点时只播放最后一次请求', async () => {
  const f = fixture();
  const old = f.player.play('a', request('old'));
  const cancelled = assert.rejects(old, /本次播放已取消/);
  const current = f.player.play('a', request('new'));
  f.allow('a'); await Promise.all([cancelled, current]);
  assert.equal(f.plays(), 1);
  assert.equal(f.audio.src, request('new').url);
});

test('停止其他插件不误取消当前等待中的播放', async () => {
  const f = fixture();
  const pending = f.player.play('b', request());
  f.player.stop('a'); f.allow('b'); await pending;
  assert.equal(f.plays(), 1);
  assert.equal(f.player.useMedia.getState().pluginId, 'b');
});

test('正常播放、暂停、恢复与停止继续可用', async () => {
  const f = fixture();
  const pending = f.player.play('a', request()); f.allow('a'); await pending;
  f.audio.currentTime = 12;
  f.player.pause('a');
  assert.equal(f.player.useMedia.getState().status, 'paused');
  await f.player.resume('a');
  assert.equal(f.player.useMedia.getState().status, 'playing');
  assert.equal(f.audio.currentTime, 12);
  f.player.stop('a');
  assert.equal(f.player.useMedia.getState().status, 'idle');
  assert.equal(f.audio.src, '');
});

test('恢复播放的 Promise 晚到不能复活已停止会话', async () => {
  const f = fixture();
  const initial = f.player.play('a', request()); f.allow('a'); await initial;
  f.player.pause('a');
  const playback = deferred(); f.setPlayResult(playback.promise);
  const resuming = f.player.resume('a');
  f.player.stop('a'); playback.resolve(); await resuming;
  assert.equal(f.player.useMedia.getState().status, 'idle');
});

test('恢复播放等待期间再次暂停，晚到成功仍保持暂停', async () => {
  const f = fixture();
  const initial = f.player.play('a', request()); f.allow('a'); await initial;
  f.player.pause('a');
  const playback = deferred(); f.setPlayResult(playback.promise);
  const resuming = f.player.resume('a');
  f.player.pause('a'); playback.resolve(); await resuming;
  assert.equal(f.player.useMedia.getState().status, 'paused');
});

test('没有快照的重复恢复晚到失败不能改写已停止状态', async () => {
  const f = fixture();
  const initial = f.player.play('a', request()); f.allow('a'); await initial;
  f.player.pause('a');
  const playback = deferred(); f.setPlayResult(playback.promise);
  const first = f.player.resume('a');
  const second = f.player.resume('a');
  f.player.stop('a'); playback.reject(new Error('迟到的播放失败'));
  await Promise.all([first, second]);
  assert.equal(f.player.useMedia.getState().status, 'idle');
});
