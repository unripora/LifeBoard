const { test } = require('node:test');
const assert = require('node:assert/strict');
const { loadSource } = require('./helpers/load-source.cjs');

const {
  panelStackStorageKey, parsePanelStacks, serializePanelStacks, sameStackSize, normalizeStacks,
  dropCardOntoStack, removeCardFromStacks, stackMemberMap, dropZoneAt, stackDropMessage, stackOfCard,
  visibleStackCards,
  shouldShowStandaloneCard, pointerPoint, detachStackPreview, isStackMember, stackAnchorId, createStackForDrop, editVisibleCards,
} = loadSource('src/components/panel/panelStackModel.ts');
const gridDropMod = loadSource('src/components/panel/panelGridDrop.ts', { './panelGrid': { PANEL_GRID_MARGIN: 8 }, './panelStackModel': { dropZoneAt } });
const { sizesFromGridNodes, findDropTarget, gridItemBoxPx, mergeSavedSizes } = gridDropMod;
const { beginDrop, captureDropItems, resolveDrop, resolveDropPoint, previewStackDropPoint } = loadSource('src/components/panel/panelGridDropSession.ts', {
  './panelGrid': { PANEL_GRID_ROW_HEIGHT: 20 }, './panelGridDrop': gridDropMod,
  './panelStackModel': { dropCardOntoStack, sameStackSize, pointerPoint },
});

const sizes = (...items) => new Map(items.map(([id, w, h]) => [id, { cardId: id, w, h }]));
const plain = (v) => JSON.parse(JSON.stringify(v));
const newId = (t, d) => `stack:${t}:${d}`;

test('存储键与序列化往返；坏数据回退为空', () => {
  assert.equal(panelStackStorageKey('builtin_panel'), 'web.panel.stack.builtin_panel');
  assert.deepEqual(plain(parsePanelStacks(null)), []);
  assert.deepEqual(plain(parsePanelStacks('{bad')), []);
  assert.deepEqual(plain(parsePanelStacks('{"v":1,"stacks":[{"id":"s","baseCardId":"b","cards":["a","b"]}]}')), [{ id: 's', baseCardId: 'b', cards: ['a', 'b'] }]);
  assert.equal(serializePanelStacks([]), '{"v":1,"stacks":[]}');
});

test('同尺寸才可叠；不同尺寸或同卡拒绝并给出原因', () => {
  const map = sizes(['a', 2, 2], ['b', 2, 2], ['c', 3, 2]);
  assert.equal(sameStackSize(map.get('a'), map.get('b')), true);
  assert.equal(sameStackSize(map.get('a'), map.get('c')), false);

  const ok = dropCardOntoStack([], map, 'a', 'b', newId);
  assert.equal(ok.ok, true);
  assert.deepEqual(plain(ok.stacks), [{ id: 'stack:b:a', baseCardId: 'b', cards: ['a', 'b'] }], '拖入卡在顶，目标为底');

  const bad = dropCardOntoStack([], map, 'a', 'c', newId);
  assert.equal(bad.ok, false); assert.equal(bad.reason, 'size'); assert.deepEqual(plain(bad.stacks), []);
  assert.match(bad.message, /同样大小/);
  const self = dropCardOntoStack([], map, 'a', 'a', newId);
  assert.equal(self.ok, false); assert.equal(self.reason, 'same');
  const missing = dropCardOntoStack([], map, 'x', 'a', newId);
  assert.equal(missing.ok, false); assert.equal(missing.reason, 'missing');
});

test('叠到已有的叠：拖入卡放到叠顶，保留原叠内顺序，不改其它叠', () => {
  const map = sizes(['a', 2, 2], ['b', 2, 2], ['c', 4, 4], ['d', 4, 4], ['e', 2, 2]);
  const stacks = [{ id: 's1', baseCardId: 'b', cards: ['a', 'b'] }, { id: 's2', baseCardId: 'd', cards: ['c', 'd'] }];
  const r = dropCardOntoStack(stacks, map, 'e', 'b', newId);
  assert.equal(r.ok, true);
  assert.deepEqual(plain(r.stacks), [
    { id: 's1', baseCardId: 'b', cards: ['e', 'a', 'b'] },
    { id: 's2', baseCardId: 'd', cards: ['c', 'd'] },
  ]);
});

test('把已叠卡移到另一叠：原叠剩 1 张自动散开，该卡成为目标叠顶', () => {
  const map = sizes(['a', 2, 2], ['b', 2, 2], ['c', 2, 2], ['d', 2, 2], ['e', 2, 2]);
  const stacks = [{ id: 's1', baseCardId: 'b', cards: ['a', 'b'] }, { id: 's2', baseCardId: 'd', cards: ['c', 'd', 'e'] }];
  const r = dropCardOntoStack(stacks, map, 'a', 'e', newId);
  assert.equal(r.ok, true);
  assert.deepEqual(plain(r.stacks), [{ id: 's2', baseCardId: 'd', cards: ['a', 'c', 'd', 'e'] }]);
});

test('normalize：尺寸变化后退群、失效/停用卡移除、一卡只在一叠、少于两张散叠', () => {
  const map = sizes(['a', 2, 2], ['b', 2, 2], ['c', 3, 2]);
  const raw = [{ id: 's', baseCardId: 'b', cards: ['a', 'c', 'b', 'b'] }];
  assert.deepEqual(plain(normalizeStacks(raw, map)), [{ id: 's', baseCardId: 'b', cards: ['a', 'b'] }], 'c 尺寸不同退回游离');
  assert.deepEqual(plain(normalizeStacks([{ id: 's', baseCardId: 'x', cards: ['a', 'b'] }, { id: 't', baseCardId: 'a', cards: ['a', 'b'] }], map)), [{ id: 's', baseCardId: 'a', cards: ['a', 'b'] }]);
  assert.deepEqual(plain(normalizeStacks([{ id: 's', baseCardId: 'a', cards: ['a'] }], map)), []);
  const valid = new Set(['a']);
  assert.deepEqual(plain(normalizeStacks([{ id: 's', baseCardId: 'a', cards: ['a', 'b'] }], map, valid)), []);
});

test('拆出卡片后剩 1 张整叠散开；stackOfCard / stackMemberMap', () => {
  const map = sizes(['a', 2, 2], ['b', 2, 2], ['c', 2, 2]);
  const stacks = [{ id: 's', baseCardId: 'b', cards: ['a', 'b'] }];
  assert.deepEqual(plain(removeCardFromStacks(stacks, 'a', map)), []);
  assert.equal(stackOfCard(stacks, 'a').id, 's');
  const three = [{ id: 's', baseCardId: 'b', cards: ['a', 'b', 'c'] }];
  const mm = stackMemberMap(three);
  assert.deepEqual(plain(mm.get('a')), { stackId: 's', index: 0, count: 3, top: 'a' });
  assert.equal(mm.get('b').index, 1);
  assert.equal(mm.get('c').top, 'a');
  assert.equal(mm.get('zz'), undefined);
});

test('拖放区（文件夹最终落点）：同尺寸卡内 60% 中心区叠放；20% 内缘环和框外 40px 换位；不同高度中心不叠', () => {
  const r = { left: 100, top: 50, width: 300, height: 200 };
  // x 中心带 100+60=160 .. 100+240=340；y 中心带 50+40=90 .. 50+160=210
  for (const [x, y, msg] of [[250, 150, '正中央'], [161, 150, '中心左边界内'], [339, 150, '中心右边界内'], [250, 91, '中心上边界内'], [250, 209, '中心下边界内'], [165, 95, '左上中心区内']]) {
    assert.equal(dropZoneAt(r, x, y), 'onto', msg);
  }
  // 固定 20% 内缘带：不是旧版的 22% 卡身内都认 onto
  assert.equal(dropZoneAt(r, 111, 150), 'left', '左内缘11px'); assert.equal(dropZoneAt(r, 390, 150), 'right'); assert.equal(dropZoneAt(r, 250, 55), 'above'); assert.equal(dropZoneAt(r, 250, 245), 'below');
  assert.equal(dropZoneAt(r, 80, 150), 'left', '框外20px'); assert.equal(dropZoneAt(r, 420, 150), 'right'); assert.equal(dropZoneAt(r, 250, 30), 'above'); assert.equal(dropZoneAt(r, 250, 270), 'below');
  assert.equal(dropZoneAt(r, 59, 150), null, '距框外41px, 超40'); assert.equal(dropZoneAt(r, 441, 150), null); assert.equal(dropZoneAt(r, 250, 300), null);
});

test('提示文案：叠放/调换/尺寸不同', () => {
  assert.equal(stackDropMessage('above', true, false), '放到目标卡片上方：调换位置/顺序');
  assert.equal(stackDropMessage('left', false, false), '放到目标卡片左侧：调换位置/顺序');
  assert.equal(stackDropMessage('onto', false, false), '尺寸不同：只能调换位置，不能叠放');
  assert.equal(stackDropMessage('onto', true, false), '叠放成卡堆');
  assert.equal(stackDropMessage('onto', true, true), '叠放到该卡堆顶部');
});

test('visibleStackCards：每叠只让 baseCardId 独立成格，其它成员仍保留在同网格数据里被隐藏', () => {
  const cards = [{ cardId: 'a' }, { cardId: 'b' }, { cardId: 'c' }, { cardId: 'd' }];
  const stacks = [{ id: 's', baseCardId: 'c', cards: ['b', 'c', 'd'] }];
  const r = visibleStackCards(cards, stacks);
  assert.deepEqual(plain(r.visible.map((c) => c.cardId)), ['a', 'c'], 'c 是锚点占一个网格格，b/d 被隐藏但仍在叠内');
  const m = r.members.get('d');
  assert.deepEqual(JSON.parse(JSON.stringify(m)), { stackId: 's', cards: ['b', 'c', 'd'], primaryCardId: 'c' });
  assert.deepEqual([...r.primaryByStack.entries()], [['s', 'c']]);
  // 没有叠：所有卡独立可见
  assert.deepEqual(plain(visibleStackCards(cards, []).visible.map((c) => c.cardId)), ['a', 'b', 'c', 'd']);
});

test('两态可见性：隐藏叠内非锚点，锚点保留（编辑态不画重复单卡）；不同尺寸成员退出叠', () => {
  const map = sizes(['a', 2, 2], ['b', 2, 2], ['c', 3, 2]);
  const stacks = [{ id: 's', baseCardId: 'b', cards: ['a', 'b'] }];
  const enabled = new Set(['a', 'b', 'c']);
  assert.equal(shouldShowStandaloneCard('a', false, enabled, stacks), false, '非锚点在普通态隐藏');
  assert.equal(shouldShowStandaloneCard('b', false, enabled, stacks), true, '锚点占原格并渲染整叠');
  assert.equal(shouldShowStandaloneCard('a', true, enabled, stacks), false, '编辑态不单独渲染非锚点（由锚点卡堆预览，避免重复卡片遗留）');
  assert.equal(shouldShowStandaloneCard('c', false, enabled, stacks), true);
  assert.equal(shouldShowStandaloneCard('a', false, new Set(['b']), stacks), false, '停用卡不显示');
  assert.deepEqual(plain(normalizeStacks(stacks, map)), [{ id: 's', baseCardId: 'b', cards: ['a', 'b'] }]);
  // resize 后 a 变 4×2 不再同尺寸：退群；b 单卡回普通卡
  const changed = sizes(['a', 4, 2], ['b', 2, 2]);
  assert.deepEqual(plain(normalizeStacks(stacks, changed)), []);
});

test('辅助：pointerPoint 支持鼠标/触摸；detach 预览只拆一张，剩 1 张/锚点更新', () => {
  assert.deepEqual(plain(pointerPoint({ changedTouches: [{ clientX: 12, clientY: 30 }] })), { x: 12, y: 30 });
  assert.deepEqual(pointerPoint({ clientX: NaN, clientY: 1 }), null);
  const s = [{ id: 's', baseCardId: 'b', cards: ['a', 'b', 'c'] }];
  assert.deepEqual(plain(detachStackPreview(s, 'b')), [{ id: 's', baseCardId: 'a', cards: ['a', 'c'] }]);
  assert.deepEqual(plain(detachStackPreview(s, 'a')), [{ id: 's', baseCardId: 'b', cards: ['b', 'c'] }]);
  assert.equal(isStackMember(s[0], 'c'), true); assert.equal(stackAnchorId(s[0]), 'b');
  assert.deepEqual(plain(createStackForDrop('b', 'a', 'id1')), { id: 'id1', baseCardId: 'b', cards: ['a', 'b'] });
});

test('尺寸表：当前网格列折算回 12 列；同宽不同高不合组；保存布局尺寸合并只补缺失项', () => {
  const live = sizesFromGridNodes([{ id: 'a', w: 1, h: 10 }, { id: 'b', w: 1, h: 20 }, { id: 'c', w: 2, h: 15 }], 3);
  assert.deepEqual(plain(live.get('a')), { cardId: 'a', w: 4, h: 10 });
  assert.deepEqual(plain(live.get('b')), { cardId: 'b', w: 4, h: 20 });
  assert.deepEqual(plain(live.get('c')), { cardId: 'c', w: 8, h: 15 });
  const merged = mergeSavedSizes(live, [{ id: 'hidden', w: 4, h: 10 }, { id: 'a', w: 12, h: 2 }]);
  assert.deepEqual(plain(merged.get('hidden')), { cardId: 'hidden', w: 4, h: 10 });
  assert.deepEqual(plain(merged.get('a')), { cardId: 'a', w: 4, h: 10 }, '已有当前尺寸时不覆盖');
});

test('拖放会话：中央同尺寸 → stack；不同尺寸/边带 → normal；一遍 token 只处理一次', () => {
  const cells = [
    { id: 'a', x: 0, y: 0, w: 4, h: 10 }, { id: 'b', x: 4, y: 0, w: 4, h: 10 }, { id: 'c', x: 8, y: 0, w: 4, h: 20 },
    { id: 'd', x: 12, y: 0, w: 4, h: 10 },
  ];
  // 3列: 12列基准4格宽=当前1列, cellW=82.5 (columns/12*cellW = 330/4 =82.5 per 4-wide). Grid 元素宽取 330。
  const grid = { engine: { nodes: [{ id: 'a', w: 1, h: 10 }, { id: 'b', w: 1, h: 10 }, { id: 'c', w: 1, h: 20 }, { id: 'd', w: 1, h: 10 }] }, getColumn: () => 3, cellWidth: () => 330, el: { getBoundingClientRect: () => ({ left: 100, top: 50 }) } };
  // b 原框 left=100+4*82.5+4=434, width=330-8=322 (434..756), top=54..246。
  const branch = beginDrop('a', cells, 0);
  const at = (x, y) => ({ changedTouches: [{ clientX: x, clientY: y }] });
  const stacked = resolveDrop({ state: branch, event: at(595, 150), grid, stacks: [], handledToken: 0, now: () => 'S' });
  assert.equal(stacked.kind, 'stack');
  assert.deepEqual(plain(stacked.stacks), [{ id: 'stack-b-a-S', baseCardId: 'b', cards: ['a', 'b'] }]);
  assert.equal(resolveDrop({ state: branch, event: at(150, 33), grid, stacks: [], handledToken: branch.token, now: () => 'S' }).kind, 'noop', '重复事件不再处理');
  // 在 b 原框内靠上/靠左边缘也是叠（旧22%边带问题）：不再是上下换位
  assert.equal(resolveDrop({ state: branch, event: at(442, 62), grid, stacks: [], handledToken: 0, now: () => 'S' }).kind, 'normal', '原卡框内边缘环: 按边缘调换不叠');
  assert.equal(resolveDrop({ state: branch, event: at(625, 150), grid, stacks: [], handledToken: 0, now: () => 'S' }).kind, 'stack', 'b 中心带内 x595~655 → stack');
  // 最终布局兜底：b 原框在 434..756。拖入 a 的布局格移到(4,0)后，最终布局 b 在 x=8（left=764）。
  // 松手 x=770 在 b 新卡身左侧 6px（卡框内）→ onto；但要拿同尺寸 d 才确定；这里用 id 同网格 b(相同大小)卡身
  const moved = [{ id: 'a', x: 4, y: 0, w: 4, h: 10 }, { id: 'b', x: 8, y: 0, w: 4, h: 10 }];
  const side = resolveDrop({ state: beginDrop('a', cells, 0), event: at(760, 150), grid: { ...grid, getFinalLayout: () => moved }, stacks: [], handledToken: 0, now: () => 'M' });
  assert.equal(side.kind, 'normal', '最终布局 b 新框 left=764，x=760 在其左框外 4px（≤40）→ 左边带换位，不叠');
  assert.ok(side.notice.includes('调换位置'), side.notice);
  // 不同尺寸（a 4×10 落在 c 4×20 卡身）：拒绝叠并说明
  const diff = resolveDrop({ state: beginDrop('a', cells, 0), event: at(100 + 8 * 82.5 + 4 + 120, 150), grid: { ...grid, getFinalLayout: () => cells }, stacks: [], handledToken: 0 });
  assert.equal(diff.kind, 'normal'); assert.ok(diff.notice.includes('4×10') && diff.notice.includes('4×20') && diff.notice.includes('同样大小的卡片'), '拖到不同高卡身拒绝叠放并说明尺寸');
});

test('命中：在原布局目标框上的中央判定，忽略只是拖动中的伪目标；框外 noop', () => {
  const box = gridItemBoxPx({ id: 'b', x: 4, y: 0, w: 4, h: 10 }, { left: 100, top: 50 }, 330, 20, 12);
  // columns 12: ratio=1 -> left=100+4*330+4=1424, top=54, width=1312, height=192
  assert.deepEqual(plain(box), { left: 1424, top: 54, width: 1312, height: 192 });
  assert.deepEqual(plain(findDropTarget([{ id: 'a', x: 0, y: 0, w: 4, h: 10 }, { id: 'b', x: 4, y: 0, w: 4, h: 10 }], 'a', { left: 100, top: 50 }, 330, 20, 12, { x: 2000, y: 120 })), { id: 'b', zone: 'onto' });
  assert.equal(findDropTarget([{ id: 'a', x: 0, y: 0, w: 4, h: 10 }], 'a', { left: 100, top: 50 }, 330, 20, 12, { x: 500, y: 100 }), null);
});

test('内容高度 → 网格行数：8..40 行 clamp、使用20px行高和8px间距；拖放快照与新 token 单调递增', () => {
  const fit = loadSource('src/components/panel/panelGridFit.ts', { './panelGrid': { PANEL_GRID_ROW_HEIGHT: 20, PANEL_GRID_MARGIN: 8 } });
  assert.equal(fit.contentRowsForHeight(0), 8);
  assert.equal(fit.contentRowsForHeight(192), 10);
  assert.equal(fit.contentRowsForHeight(400), 21);
  assert.equal(fit.contentRowsForHeight(9999), 40);
  const snap = captureDropItems({ engine: { nodes: [{ id: 'a', w: 1, h: 10, x: 0, y: 0 }, { id: 'b', w: 2, h: 15, x: 1, y: 10 }] }, getColumn: () => 3 });
  assert.deepEqual(plain(snap), [{ id: 'a', x: 0, y: 0, w: 4, h: 10 }, { id: 'b', x: 4, y: 10, w: 8, h: 15 }]);
  const next = beginDrop('a', snap, 4);
  assert.equal(next.token, 5);
  snap[0].x = 999;
  assert.equal(next.restoreItems[0].x, 0, 'beginDrop 拷贝布局防外部修改');
});

test('最终落点目标框：同尺寸中心 60% =onto；内缘环/框外40px=换位；用原布局卡框不取拖动后被挤走位置', () => {
  // 3列，cellW=330，12列基准4宽。a在(0,0) b在(4,0) c在(8,0) h10；1列宽=82.5px? 3列下格宽82.5px，4宽=330
  const restore=[{id:'a',x:0,y:0,w:4,h:10},{id:'b',x:4,y:0,w:4,h:10},{id:'c',x:8,y:0,w:4,h:10}];
  // b（3列）left=434,width=322；x=464 在其左 20% 内缘环→left；中心 x=510→onto
  assert.deepEqual(plain(findDropTarget(restore,'a',{left:100,top:50},330,20,3,{x:464,y:100})), {id:'b',zone:'left'});
  assert.deepEqual(plain(findDropTarget(restore,'a',{left:100,top:50},330,20,3,{x:510,y:100})), {id:'b',zone:'onto'});
  // 无 c 时 b 右框 ends 756；x=770 落 14px 在外面（≤40）→ right。
  assert.deepEqual(plain(findDropTarget(restore.slice(0,2),'a',{left:100,top:50},330,20,3,{x:770,y:100})), {id:'b',zone:'right'});
  assert.equal(findDropTarget(restore.slice(0,2),'a',{left:100,top:50},330,20,3,{x:800,y:100}), null, '超出右40px');
  // 中心边界：b boxes（3列）：left=434,top=54,width=322,height=192，underlying center [595,150]
  // b（3列）：left=434,width=322；中心横向内60% 即 [498.8, 691.2]；x=510 中心靠左→onto
  assert.deepEqual(plain(findDropTarget(restore,'a',{left:100,top:50},330,20,3,{x:510,y:150})), {id:'b',zone:'onto'});
  assert.deepEqual(plain(findDropTarget(restore,'a',{left:100,top:50},330,20,3,{x:470,y:150})), {id:'b',zone:'left'});
});

test('触摸起手适配：约80ms交出原生拖动，起手前先移动≥16px则让给滚动', () => {
  const g = loadSource('src/components/panel/panelGridTouch.ts');
  assert.equal(g.TOUCH_LONG_PRESS_MS, 80);
  assert.equal(g.touchLongPressElapsed(79), false);
  assert.equal(g.touchLongPressElapsed(80), true);
  assert.equal(g.touchDragShouldCancel(0, 0), false);
  assert.equal(g.touchDragShouldCancel(4, 5), false, '轻触抖动仍保留抓起候选');
  assert.equal(g.touchDragShouldCancel(15, 0), false);
  assert.equal(g.touchDragShouldCancel(16, 0), true);
  assert.equal(g.touchDragShouldCancel(0, -16), true);
});

test('标准实时拖动：指针一进入同尺寸中心立即预测叠放，和松手判定共用同一套规则', () => {
  const restore = [{ id: 'a', x: 0, y: 0, w: 4, h: 10 }, { id: 'b', x: 4, y: 0, w: 4, h: 10 }, { id: 'c', x: 8, y: 0, w: 4, h: 10 }];
  const geom = { engine: { nodes: restore.map((x) => ({ ...x, w: x.w / 4 })) }, getColumn: () => 3, cellWidth: () => 330, el: { getBoundingClientRect: () => ({ left: 100, top: 50 }) } };
  const state = beginDrop('a', restore, 0);
  const preview = previewStackDropPoint({ state, point: { x: 595, y: 150 }, grid: geom, stacks: [] });
  assert.deepEqual(plain(preview), { targetId: 'b', total: 2 }, '无需等待任何锁定时间，中心即显示叠放与将成数量');
  const plan = resolveDropPoint({ state, point: { x: 595, y: 150 }, grid: geom, stacks: [], handledToken: 0, now: () => 'T' });
  assert.equal(plan.kind, 'stack');
  assert.deepEqual([plan.targetId, plan.total], [preview.targetId, preview.total], '预览和松手结果来自同一判定');
  // 边缘只让位，不出叠放预览；松手也没有叠放
  assert.equal(previewStackDropPoint({ state, point: { x: 470, y: 150 }, grid: geom, stacks: [] }), null);
  assert.equal(resolveDropPoint({ state, point: { x: 470, y: 150 }, grid: geom, stacks: [], handledToken: 0 }).kind, 'normal');
  // 空白不出叠放预览
  assert.equal(previewStackDropPoint({ state, point: { x: 120, y: 400 }, grid: geom, stacks: [] }), null);
  // 换目标实时切换：b→c→b 立即可预测，旧预览不会卡住；不需要重新等 300ms
  const restore3 = restore.map((x) => ({ ...x }));
  const stateC = beginDrop('c', restore3, 0);
  assert.equal(previewStackDropPoint({ state: stateC, point: { x: 925, y: 150 }, grid: geom, stacks: [] }), null, '拖回自己的原位置不把自身当叠放目标');
  assert.deepEqual(plain(previewStackDropPoint({ state, point: { x: 925, y: 150 }, grid: geom, stacks: [] })), { targetId: 'c', total: 2 });
  assert.deepEqual(plain(previewStackDropPoint({ state, point: { x: 595, y: 150 }, grid: geom, stacks: [] })), { targetId: 'b', total: 2 });
  // 拖入已有叠组：预测总张数包含隐藏的原成员
  const stacked = [{ id: 'stack-b-a', baseCardId: 'b', cards: ['a', 'b'] }];
  assert.deepEqual(plain(previewStackDropPoint({ state: stateC, point: { x: 595, y: 150 }, grid: geom, stacks: stacked })), { targetId: 'b', total: 3 });
  // 不同尺寸的中心不预测叠放
  const diff = [{ id: 'a', x: 0, y: 0, w: 4, h: 10 }, { id: 'b', x: 4, y: 0, w: 8, h: 10 }];
  const geomDiff = { engine: { nodes: diff.map((x) => ({ ...x, w: x.w / 4 })) }, getColumn: () => 3, cellWidth: () => 330, el: { getBoundingClientRect: () => ({ left: 100, top: 50 }) } };
  assert.equal(previewStackDropPoint({ state: beginDrop('a', diff, 0), point: { x: 760, y: 150 }, grid: geomDiff, stacks: [] }), null);
});
