const { test } = require('node:test');
const assert = require('node:assert/strict');
const { loadSource } = require('./helpers/load-source.cjs');

const { surfaceChromeOf } = loadSource('src/shell/surfaceChrome.ts');

// vm 里创建的对象原型与测试进程不同，deepEqual 前先做一次 JSON 往返
const plain = (value) => JSON.parse(JSON.stringify(value));

test('未声明时两个按钮都在右上，与旧行为一致', () => {
  const { styleVars, actionGroups } = surfaceChromeOf(null);
  assert.deepEqual(plain(styleVars), {});
  assert.deepEqual(plain(actionGroups), [{ placement: 'top-right', kinds: ['collapse', 'close'] }]);
});

test('声明位置后按角位分组', () => {
  const { actionGroups } = surfaceChromeOf({
    chrome: { collapse: 'top-left', close: 'top-right' },
  });
  assert.deepEqual(plain(actionGroups), [
    { placement: 'top-left', kinds: ['collapse'] },
    { placement: 'top-right', kinds: ['close'] },
  ]);
});

test('同一角位的按钮合并到一组且顺序稳定', () => {
  const { actionGroups } = surfaceChromeOf({
    chrome: { collapse: 'bottom-left', close: 'bottom-left' },
  });
  assert.deepEqual(plain(actionGroups), [{ placement: 'bottom-left', kinds: ['collapse', 'close'] }]);
});

test('隐藏一项时只渲染另一项', () => {
  const { actionGroups } = surfaceChromeOf({ chrome: { collapse: 'hidden', close: 'top-right' } });
  assert.deepEqual(plain(actionGroups), [{ placement: 'top-right', kinds: ['close'] }]);
});

test('两项都隐藏时兜底保留关闭，避免用户被困在页面里', () => {
  const { actionGroups } = surfaceChromeOf({ chrome: { collapse: 'hidden', close: 'hidden' } });
  assert.deepEqual(plain(actionGroups), [{ placement: 'top-right', kinds: ['close'] }]);
});

test('effects 转成 CSS 变量', () => {
  const { styleVars } = surfaceChromeOf({
    effects: { blur: 10, radius: 16, accent: '#4F8CFF' },
  });
  assert.equal(styleVars['--lb-surface-blur'], '10px');
  assert.equal(styleVars['--lb-surface-radius'], '16px');
  assert.equal(styleVars['--lb-surface-accent'], '#4F8CFF');
});

test('非法 accent 不写入 CSS 变量', () => {
  const { styleVars } = surfaceChromeOf({ effects: { accent: 'red; background:url(x)' } });
  assert.equal(styleVars['--lb-surface-accent'], undefined);
});
