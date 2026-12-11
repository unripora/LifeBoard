const { test } = require('node:test');
const assert = require('node:assert/strict');
const { loadSource, deferred, flush } = require('./helpers/load-source.cjs');

const request = (name = 'track') => ({ url: `https://media.example.test/${name}.mp3`, title: name });
function fixture({ nativeProbe = null } = {}) {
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
    call(method, params) {
      if (method === 'media.native.available') {
        return nativeProbe?.promise ?? Promise.reject(new Error('METHOD_NOT_FOUND'));
      }
      assert.equal(method, 'plugin.proxy.allowlist');
      const task = deferred(); allowances.set(params.pluginId, task); return task.promise;
    },
    on() { return () => {}; },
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

for (const action of ['stop', 'pause', 'stopCurrent', 'suspendOwner']) {
  test(`等待原生能力探测期间 ${action} 后不能开播`, async () => {
    const probe = deferred();
    const f = fixture({ nativeProbe: probe });
    const pending = f.player.play('a', request());
    const cancelled = assert.rejects(pending, /本次播放已取消/);
    f.allow('a'); await flush();
    f.player[action](action === 'suspendOwner' ? 'b' : 'a');
    probe.reject(new Error('METHOD_NOT_FOUND'));
    await cancelled;
    assert.equal(f.plays(), 0);
    assert.equal(f.player.useMedia.getState().status, 'idle');
  });
}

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

for (const action of ['stop', 'pause']) {
  for (const succeeds of [true, false]) {
    test(`原生恢复${succeeds ? '成功' : '失败'}晚于 ${action} 时不能复活会话`, async () => {
      const resuming = deferred();
      const events = new Map();
      let starts = 0;
      const player = loadSource('src/media/player.ts', { '../bridge': { bridge: {
        call(method) {
          if (method === 'plugin.proxy.allowlist') return Promise.resolve({ effective: ['media.example.test'] });
          if (method === 'media.native.resume') return resuming.promise;
          if (method === 'media.native.play') starts++;
          return Promise.resolve(true);
        },
        on(name, fn) { events.set(name, fn); return () => {}; },
      } } });
      await player.play('a', request());
      events.get('media.state')({ status: 'playing' });
      player.pause('a');
      const pending = player.resume('a');
      player[action]('a');
      if (succeeds) resuming.resolve(true);
      else resuming.reject(new Error('迟到的恢复失败'));
      await pending;
      assert.equal(player.useMedia.getState().status, action === 'stop' ? 'idle' : 'paused');
      assert.equal(starts, 1, '迟到的失败不能回退为一次新播放');
    });
  }
}

test('迟到的旧原生状态不能清空或改写新会话', async () => {
  const events = new Map();
  const starts = [];
  const player = loadSource('src/media/player.ts', { '../bridge': { bridge: {
    call(method, params) {
      if (method === 'plugin.proxy.allowlist') return Promise.resolve({ effective: ['media.example.test'] });
      if (method === 'media.native.play') starts.push(params);
      return Promise.resolve(true);
    },
    on(name, fn) { events.set(name, fn); return () => {}; },
  } } });
  const old = await player.play('a', request('old'));
  player.stop('a');
  const current = await player.play('b', request('current'));
  assert.equal(starts.at(-1).sessionId, current.sessionId);
  for (const status of ['idle', 'playing', 'error']) {
    events.get('media.state')({ sessionId: old.sessionId, status, positionMs: 999 });
    assert.equal(player.useMedia.getState().pluginId, 'b');
    assert.equal(player.useMedia.getState().status, 'loading');
    assert.equal(player.useMedia.getState().positionMs, 0);
  }
  events.get('media.state')({ sessionId: null, status: 'idle' });
  assert.equal(player.useMedia.getState().pluginId, 'b');
  events.get('media.state')({ sessionId: current.sessionId, status: 'playing', positionMs: 500 });
  assert.equal(player.useMedia.getState().status, 'playing');
  assert.equal(player.useMedia.getState().positionMs, 500);
  events.get('media.state')({ sessionId: current.sessionId, status: 'idle' });
  assert.equal(player.useMedia.getState().status, 'idle');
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
