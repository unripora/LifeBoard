const { test } = require('node:test');
const assert = require('node:assert/strict');
const { loadSource } = require('./helpers/load-source.cjs');

const { feedItemsOf, FEED_MAX_ITEMS } = loadSource('src/plugin-node/feed.ts');
// vm 里创建的对象原型不同，deepEqual 前先做 JSON 往返
const plain = (value) => JSON.parse(JSON.stringify(value));

test('空标题与空摘要的条目被丢弃', () => {
  const items = feedItemsOf([
    { title: '标题' },
    { title: '   ' },
    { subtitle: '只有摘要' },
    {},
  ]);
  assert.equal(items.length, 2);
  assert.equal(items[0].title, '标题');
  assert.equal(items[1].title, '只有摘要');
});

test('缩略图只保留 https 与 data:image', () => {
  const items = feedItemsOf([
    { title: 'a', thumbnailUri: 'https://img.example/x.png' },
    { title: 'b', thumbnailUri: 'data:image/png;base64,AAAA' },
    { title: 'c', thumbnailUri: 'http://img.example/x.png' },
    { title: 'd', thumbnailUri: 'javascript:alert(1)' },
    { title: 'e', thumbnailUri: 'data:text/html;base64,AAAA' },
  ]);
  assert.deepEqual(
    plain(items.map((item) => item.thumbnail)),
    ['https://img.example/x.png', 'data:image/png;base64,AAAA', null, null, null],
  );
});

test('条目数上限生效', () => {
  const many = Array.from({ length: FEED_MAX_ITEMS + 20 }, (_, index) => ({ title: `t${index}` }));
  assert.equal(feedItemsOf(many).length, FEED_MAX_ITEMS);
});

test('时间戳格式化为短时间，非法值留空', () => {
  const [valid] = feedItemsOf([{ title: 'a', timestamp: new Date(2026, 11, 10, 9, 5).getTime() }]);
  assert.equal(valid.timeLabel, '2026-12-10 09:05');
  const [invalid] = feedItemsOf([{ title: 'b', timestamp: -1 }]);
  assert.equal(invalid.timeLabel, '');
});

test('缺省 id 用位置兜底，动作与载荷透传', () => {
  const items = feedItemsOf([{ title: 'a', actionId: 'open', payload: '42' }]);
  assert.equal(items[0].key, '0');
  assert.equal(items[0].actionId, 'open');
  assert.equal(items[0].payload, '42');
});

test('站内位置透传，缺省为空串', () => {
  const [withRoute, without] = feedItemsOf([
    { title: 'a', launchRoute: ' /t/42 ' },
    { title: 'b' },
  ]);
  assert.equal(withRoute.launchRoute, '/t/42');
  assert.equal(without.launchRoute, '');
});
