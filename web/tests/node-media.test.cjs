const { test } = require('node:test');
const assert = require('node:assert/strict');
const { loadSource, deferred, flush } = require('./helpers/load-source.cjs');

function fixture() {
  const hooks = [];
  const pending = [];
  let index = 0;
  let effects = [];
  const react = {
    useState(value) {
      const key = index++;
      if (!hooks[key]) hooks[key] = { value };
      return [hooks[key].value, (value) => { hooks[key].value = value; }];
    },
    useEffect(fn, deps) {
      const key = index++;
      if (hooks[key]?.deps.every((v, i) => Object.is(v, deps[i]))) return;
      effects.push(() => {
        hooks[key]?.cleanup?.();
        hooks[key] = { deps, cleanup: fn() };
      });
    },
  };
  const jsx = (type, props) => ({ type, props });
  const mediaSource = loadSource('src/plugin-node/mediaSource.ts');
  const { NodeMedia } = loadSource('src/plugin-node/NodeMedia.tsx', {
    react, 'react/jsx-runtime': { jsx, jsxs: jsx }, './mediaSource': mediaSource,
    '../bridge': { bridge: { call() {
      const task = deferred(); pending.push(task); return task.promise;
    } } },
  });
  return {
    render(source, pluginId = 'a', type = 'audio') {
      index = 0; effects = [];
      const tree = NodeMedia({ node: { type, source }, pluginId });
      return tree.props.children.find((child) => child?.type === 'audio' || child?.type === 'video');
    },
    commit() { effects.forEach((fn) => fn()); },
    allow() { pending.at(-1).resolve({ effective: ['media.example.test'] }); },
    deny() { pending.at(-1).resolve({ effective: [] }); },
  };
}

const allowed = 'https://media.example.test/song.mp3';

test('允许的音源正常显示；换到未授权地址的首帧不创建媒体元素', async () => {
  const f = fixture();
  assert.equal(f.render(allowed), undefined);
  f.commit(); f.allow(); await flush();
  assert.equal(f.render(allowed).props.src, allowed);
  const denied = 'https://forbidden.example.test/collect';
  assert.equal(f.render(denied), undefined, 'effect 运行前也不能写入未经校验的 src');
  f.commit(); f.deny(); await flush();
  assert.equal(f.render(denied), undefined);
});

test('同一音源切换插件身份后必须重新校验', async () => {
  const f = fixture();
  f.render(allowed); f.commit(); f.allow(); await flush();
  assert.ok(f.render(allowed));
  assert.equal(f.render(allowed, 'b'), undefined);
  f.commit(); f.deny(); await flush();
  assert.equal(f.render(allowed, 'b'), undefined);
});

test('音频内联地址不能继承为视频地址的授权', () => {
  const f = fixture();
  const source = 'data:audio/mpeg;base64,AA==';
  f.render(source); f.commit();
  assert.ok(f.render(source));
  assert.equal(f.render(source, 'a', 'video'), undefined);
  f.commit();
  assert.equal(f.render(source, 'a', 'video'), undefined);
});
