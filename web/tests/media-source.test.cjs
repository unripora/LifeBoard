const { test } = require('node:test');
const assert = require('node:assert/strict');
const { loadSource } = require('./helpers/load-source.cjs');

const { isInlineMedia, httpsHost, hostAllowed, safePoster } = loadSource(
  'src/plugin-node/mediaSource.ts',
);

test('内联媒体按 kind 限定 mime 前缀', () => {
  assert.equal(isInlineMedia('data:audio/mpeg;base64,AAAA', 'audio'), true);
  assert.equal(isInlineMedia('data:video/mp4;base64,AAAA', 'video'), true);
  assert.equal(isInlineMedia('data:text/html;base64,AAAA', 'audio'), false);
  assert.equal(isInlineMedia('data:video/mp4;base64,AAAA', 'audio'), false);
});

test('只接受 https 并解析出主机名', () => {
  assert.equal(httpsHost('https://cdn.example.com/a.mp3'), 'cdn.example.com');
  assert.equal(httpsHost('http://cdn.example.com/a.mp3'), null);
  assert.equal(httpsHost('not-a-url'), null);
});

test('白名单规则与后端一致（star 通配与精确匹配）', () => {
  assert.equal(hostAllowed('example.com', ['example.com']), true);
  assert.equal(hostAllowed('api.example.com', ['*.example.com']), true);
  assert.equal(hostAllowed('example.com', ['*.example.com']), false);
  assert.equal(hostAllowed('example.com.evil.com', ['example.com']), false);
  assert.equal(hostAllowed('example.com', []), false);
});

test('视频海报只接受内联图片', () => {
  assert.equal(safePoster('data:image/png;base64,AAAA'), 'data:image/png;base64,AAAA');
  assert.equal(safePoster('https://x/y.png'), null);
  assert.equal(safePoster('data:text/html;base64,AAAA'), null);
});
