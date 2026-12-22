const { test } = require('node:test');
const assert = require('node:assert/strict');
const { loadSource } = require('./helpers/load-source.cjs');

const {
  panelStackStorageKey, parsePanelStacks, serializePanelStacks, sameStackSize, normalizeStacks,
  dropCardOntoStack, removeCardFromStacks, stackMemberMap, dropZoneAt, STACK_CENTER_EDGE_RATIO, stackDropMessage, stackOfCard,
  visibleStackCards, insertCardIntoStack,
  shouldShowStandaloneCard, pointerPoint, detachStackPreview, isStackMember, stackAnchorId, createStackForDrop, editVisibleCards,
} = loadSource('src/components/panel/panelStackModel.ts');
const gridDropMod = loadSource('src/components/panel/panelGridDrop.ts', { './panelGrid': { PANEL_GRID_MARGIN: 8 }, './panelStackModel': { dropZoneAt, STACK_CENTER_EDGE_RATIO } });
const { sizesFromGridNodes, findDropTarget, gridItemBoxPx, mergeSavedSizes, findStackInsertSlot, resolveFreePlacement } = gridDropMod;
const { beginDrop, captureDropItems, resolveDrop, previewStackForTarget } = loadSource('src/components/panel/panelGridDropSession.ts', {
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

test('拖放区（文件夹最终落点）：缩小为同尺寸卡内 40% 中心区叠放；30% 内缘环和框外 40px 换位；不同高度中心不叠', () => {
  const r = { left: 100, top: 50, width: 300, height: 200 };
  // x 中心带 100+90=190 .. 100+210=310；y 中心带 50+60=110 .. 50+140=190
  for (const [x, y, msg] of [[250, 150, '正中央'], [191, 150, '中心左边界内'], [309, 150, '中心右边界内'], [250, 111, '中心上边界内'], [250, 189, '中心下边界内'], [195, 115, '左上中心区内']]) {
    assert.equal(dropZoneAt(r, x, y), 'onto', msg);
  }
  // 原 20% 内缘的 170..190 现也属于缩小后的边缘调位区
  assert.equal(dropZoneAt(r, 170, 150), 'left', '扩大边带后170不再叠到');
  // 固定 30% 内缘带：不是旧版的 22% 卡身内都认 onto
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
  const diff = resolveDrop({ state: beginDrop('a', cells, 0), event: at(925, 250), grid: { ...grid, getFinalLayout: () => cells }, stacks: [], handledToken: 0 });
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

test('最终落点目标框：同尺寸中心 40% =onto；内缘环/框外40px=换位；用原布局卡框不取拖动后被挤走位置', () => {
  // 3列，cellW=330，12列基准4宽。a在(0,0) b在(4,0) c在(8,0) h10；1列宽=82.5px? 3列下格宽82.5px，4宽=330
  const restore=[{id:'a',x:0,y:0,w:4,h:10},{id:'b',x:4,y:0,w:4,h:10},{id:'c',x:8,y:0,w:4,h:10}];
  // b（3列）left=434,width=322；x=464 在其左 20% 内缘环→left；中心 x=510→onto
  assert.deepEqual(plain(findDropTarget(restore,'a',{left:100,top:50},330,20,3,{x:464,y:100})), {id:'b',zone:'left'});
  assert.deepEqual(plain(findDropTarget(restore,'a',{left:100,top:50},330,20,3,{x:560,y:150})), {id:'b',zone:'onto'});
  // 无 c 时 b 右框 ends 756；x=770 落 14px 在外面（≤40）→ right。
  assert.deepEqual(plain(findDropTarget(restore.slice(0,2),'a',{left:100,top:50},330,20,3,{x:770,y:100})), {id:'b',zone:'right'});
  assert.equal(findDropTarget(restore.slice(0,2),'a',{left:100,top:50},330,20,3,{x:800,y:100}), null, '超出右40px');
  // 中心边界：b boxes（3列）：left=434,top=54,width=322,height=192，underlying center [595,150]
  // b（3列）：left=434,width=322；缩小后中心横向 40% 即 [530.6, 659.4]；x=560 中心→onto；x=510 已属左边缘调位
  assert.deepEqual(plain(findDropTarget(restore,'a',{left:100,top:50},330,20,3,{x:560,y:150})), {id:'b',zone:'onto'});
  assert.deepEqual(plain(findDropTarget(restore,'a',{left:100,top:50},330,20,3,{x:470,y:150})), {id:'b',zone:'left'});
  assert.deepEqual(plain(findDropTarget(restore,'a',{left:100,top:50},330,20,3,{x:510,y:150})), {id:'b',zone:'left'});
});

test('源卡短按起火(80ms) 与滚动区分(16px)，不把落点停留300ms加在起手等待', () => {
  const g = loadSource('src/components/panel/panelGridTouch.ts');
  assert.equal(g.TOUCH_LONG_PRESS_MS, 80);
  assert.equal(g.touchLongPressElapsed(79), false);
  assert.equal(g.touchLongPressElapsed(80), true);
  assert.equal(g.touchDragShouldCancel(0, 0), false);
  assert.equal(g.touchDragShouldCancel(4, 5), false, '轻触抖动仍保留长按候选');
  assert.equal(g.touchDragShouldCancel(15, 0), false);
  assert.equal(g.touchDragShouldCancel(16, 0), true);
  assert.equal(g.touchDragShouldCancel(0, -16), true);
  assert.equal(g.touchDragShouldCancel(-30, 4), true);
});


test('文件夹式悬停：每段进入重新计满300ms，离开再同卡回来也不复用停留；未锁定抬手无提交', () => {
  const { HoverDwell, DWELL_MS } = loadSource('src/components/panel/panelGridDwell.ts');
  assert.equal(DWELL_MS, 300);
  const d = new HoverDwell();
  const z = { key: 'stack:b:onto', kind: 'stack', targetId: 'b', zone: 'onto' };
  const first = d.move(z, 1000);
  assert.deepEqual(plain(first), { kind: 'schedule', token: first.token, ms: 300 });
  assert.equal(d.move(z, 1250).kind, 'cancel', '同一段内重复move不重新开始');
  assert.equal(d.confirm(first.token, 1250), false, '250ms 时未满');
  assert.equal(d.locked, false);
  assert.equal(d.confirm(first.token, 1300), true);
  assert.equal(d.locked, true);
  // A→B→A：必须从最后一次进入重新计；旧 token 不能再确认
  const other = d.move({ key: 'stack:c:onto', kind: 'stack', targetId: 'c', zone: 'onto' }, 1301);
  assert.equal(other.kind, 'schedule'); assert.equal(d.locked, false);
  const back = d.move(z, 1310);
  assert.equal(back.kind, 'schedule'); assert.notEqual(back.token, other.token); assert.notEqual(back.token, first.token);
  assert.equal(d.confirm(other.token, 1620), false, 'B token 已作废');
  assert.equal(d.confirm(back.token, 1609), false, '回到A才299ms，不能复用之前A的停留');
  assert.equal(d.confirm(back.token, 1610), true);
  // 离区到空白再同区回来
  assert.equal(d.move(null, 1620).kind, 'cancel'); assert.equal(d.locked, false);
  const again = d.move(z, 1630); assert.equal(again.kind, 'schedule'); assert.notEqual(again.token, back.token);
  assert.equal(d.confirm(again.token, 1650), false); assert.equal(d.confirm(again.token, 1930), true);
  // grid同格也别复用
  const g2 = new HoverDwell();
  const edge = g2.move({ key: 'grid:1,10', kind: 'grid', targetId: '', zone: 'cell' }, 500);
  assert.equal(g2.confirm(edge.token, 799), false); assert.equal(g2.confirm(edge.token, 800), true);
  const edge2 = g2.move({ key: 'grid:1,9', kind: 'grid', targetId: '', zone: 'cell' }, 850);
  assert.equal(edge2.kind, 'schedule'); assert.equal(g2.locked, false);
  const edgeBack = g2.move({ key: 'grid:1,10', kind: 'grid', targetId: '', zone: 'cell' }, 860);
  assert.equal(edgeBack.kind, 'schedule'); assert.equal(g2.confirm(edge.token, 1200), false); assert.equal(g2.confirm(edgeBack.token, 1160), true);
});

test('叠组弹窗：剩余多于两张移出单张；两张时拆出并散叠；exported文案可渲染', () => {
  const dialog = loadSource('src/components/panel/panelStackDialogText.ts');
  assert.equal(dialog.stackDialogHandle('今日得分', 3), '移出 今日得分');
  assert.equal(dialog.stackDialogHandle('今日得分', 2), '拆出并散叠 今日得分');
  assert.equal(dialog.STACK_DIALOG_TEXT.close, '关闭');
  assert.equal(dialog.STACK_DIALOG_TEXT.done, '完成');
});

test('编辑态网格投影只渲染叠锚点：成员仍完整留在输入数组，拆出后恢复单卡', () => {
  const cards = [{ cardId: 'a' }, { cardId: 'b' }, { cardId: 'c' }];
  const stacks = [{ id: 's', baseCardId: 'b', cards: ['a', 'b'] }];
  assert.deepEqual(plain(editVisibleCards(cards, stacks).map((c) => c.cardId)), ['b', 'c'], '编辑后不重复遗留非锚点成员');
  assert.deepEqual(plain(cards.map((c) => c.cardId)), ['a', 'b', 'c'], '输入成员不被删');
  assert.deepEqual(plain(editVisibleCards(cards, []).map((c) => c.cardId)), ['a', 'b', 'c'], '拆散后独立卡全显示');
});

test('追加进已有叠组保留隐藏原成员：尺寸从拖动前完整快照补全，不只取可见锚点', () => {
  const restore = [{ id: 'a', x: 0, y: 0, w: 4, h: 10 }, { id: 'b', x: 4, y: 0, w: 4, h: 10 }, { id: 'c', x: 8, y: 0, w: 4, h: 10 }];
  const grid = { engine: { nodes: [{ id: 'b', x: 1, y: 0, w: 1, h: 10, _orig: { x: 1, y: 0, w: 1, h: 10 } }, { id: 'c', x: 2, y: 0, w: 1, h: 10, _orig: { x: 2, y: 0, w: 1, h: 10 } }] }, getColumn: () => 3, cellWidth: () => 330, el: { getBoundingClientRect: () => ({ left: 100, top: 50 }) } };
  const prev = [{ id: 'stack-b-a', baseCardId: 'b', cards: ['a', 'b'] }];
  // c 拖到 b 原框中心(595,150)：sizes仅从可见 nodes 不含隐藏的a；必须补自 state.restoreItems 才能a,b,c留三张。
  const plan = resolveDrop({ state: beginDrop('c', restore, 0), event: { changedTouches: [{ clientX: 595, clientY: 150 }] }, grid, stacks: prev, handledToken: 0, now: () => 'T' });
  assert.equal(plan.kind, 'stack');
  assert.deepEqual(plain(plan.stacks), [{ id: 'stack-b-a', baseCardId: 'b', cards: ['c', 'a', 'b'] }]);
  // 新拖动快照也必须含隐藏成员布局（由 hook union savedItems）；此处验证 restore 未因拖动变更丢成员。
  assert.deepEqual(plain(plan.restoreItems.map((x) => x.id)), ['a', 'b', 'c']);
});

test('rev11 连续预览：停留锁定后移出必须解锁，回到原处及新处都重新300ms；旧token不能确认', () => {
  const { HoverDwell, DWELL_MS } = loadSource('src/components/panel/panelGridDwell.ts');
  const d = new HoverDwell();
  assert.equal(DWELL_MS, 300);
  const target = { key: 'grid:1,0', kind: 'grid', targetId: '', zone: 'cell' };
  let first = d.move(target, 0);
  assert.equal(d.confirm(first.token, 300), true); assert.equal(d.lockedKind(), 'grid');
  // 手指不松开始拖走；旧预览先撤销、token/计时都失效
  d.unlock(); assert.equal(d.locked, false); assert.equal(d.confirm(first.token, 400), false);
  // 同一时刻进入新位置：不得复用旧预览或旧停留
  const second = d.move({ key: 'grid:0,10', kind: 'grid', targetId: '', zone: 'cell' }, 301);
  assert.equal(second.kind, 'schedule'); assert.notEqual(second.token, first.token);
  assert.equal(d.confirm(second.token, 550), false);
  assert.equal(d.confirm(second.token, 601), true); assert.equal(d.lockedKind(), 'grid');
  d.unlock();
  // 回到同一原位置也不能拿以前累计的时间
  const third = d.move(target, 602); assert.equal(third.kind, 'schedule');
  assert.equal(d.confirm(third.token, 800), false); assert.equal(d.confirm(third.token, 902), true);
  // 叠放预览同路径：锁定后离开，高亮撤销，换另一同尺寸卡需从零计
  const sd = new HoverDwell(); const b = { key: 'stack:b:onto', kind: 'stack', targetId: 'b', zone: 'onto' }; let sb = sd.move(b, 0);
  assert.equal(sd.confirm(sb.token, 300), true); assert.equal(sd.lockedKind(), 'stack');
  sd.unlock(); assert.equal(sd.locked, false);
  assert.equal(sd.move({ key: 'stack:c:onto', kind: 'stack', targetId: 'c', zone: 'onto' }, 310).kind, 'schedule');
  assert.equal(sd.confirm(sb.token, 650), false, '旧叠放token不可确认');
});


test('rev16 停留叠放预览：仅同尺寸，计数含已有叠组隐藏成员', () => {
  const restore = [{ id: 'a', x: 0, y: 0, w: 4, h: 10 }, { id: 'b', x: 4, y: 0, w: 4, h: 10 }, { id: 'c', x: 8, y: 0, w: 4, h: 10 }];
  const grid = { engine: { nodes: restore.map((x) => ({ ...x, w: x.w / 4 })) }, getColumn: () => 3 };
  const state = beginDrop('a', restore, 0);
  assert.deepEqual(plain(previewStackForTarget({ state, targetId: 'b', grid, stacks: [] })), { targetId: 'b', total: 2 });
  assert.equal(previewStackForTarget({ state, targetId: 'a', grid, stacks: [] }), null, '自己不是目标');
  assert.equal(previewStackForTarget({ state: beginDrop('c', restore, 0), targetId: 'missing', grid, stacks: [] }), null);
  const old = [{ id: 'stack-b-a', baseCardId: 'b', cards: ['a', 'b'] }];
  assert.deepEqual(plain(previewStackForTarget({ state: beginDrop('c', restore, 0), targetId: 'b', grid, stacks: old })), { targetId: 'b', total: 3 }, '原隐藏成员不能被预览计数漏掉');
});


test('rev17 已锁定预览的移动容差：小抖动保持，超过阈值才释放；用到时刷新不误判旧锁', () => {
  const { HoverDwell, DWELL_HOLD_SLOP_PX, GRID_ZONE_SLOP_PX } = loadSource('src/components/panel/panelGridDwell.ts');
  assert.ok(DWELL_HOLD_SLOP_PX >= 12 && DWELL_HOLD_SLOP_PX <= 20);
  assert.ok(GRID_ZONE_SLOP_PX >= DWELL_HOLD_SLOP_PX);
  const d = new HoverDwell(); const stack = { key: 'stack:b:onto', kind: 'stack', targetId: 'b', zone: 'onto' }; const r = d.move(stack, 0); assert.equal(d.confirm(r.token, 300), true);
  assert.equal(d.stays(stack, { x: 106, y: 204 }, { x: 100, y: 200 }, 600), true, '12px微移不撤掉叠放预览');
  assert.equal(d.stays(stack, { x: 117, y: 200 }, { x: 100, y: 200 }, 600), false, '明显向右移17px立即退出重计');
  d.touchLocked(1100); assert.equal(d.stays(stack, { x: 120, y: 200 }, { x: 100, y: 200 }, 1500), false, '真正移动后刷新不能无限保旧预览');
  assert.equal(d.stays(stack, { x: 108, y: 201 }, { x: 100, y: 200 }, 999999), true, '静置很久后微抖仍保持，不按时间过期');
  const g = { key: 'grid:1,0', kind: 'grid', targetId: '', zone: 'cell' }; const gr = d.move(g, 2000); assert.equal(d.confirm(gr.token, 2300), true);
  assert.equal(d.stays(g, { x: 124, y: 215 }, { x: 100, y: 200 }, 2600), true, 'grid让位容差可略大');
  assert.equal(d.stays(g, { x: 130, y: 229 }, { x: 100, y: 200 }, 2600), false);
});

test('rev17 同尺寸卡停在已有叠组边槽：识别原框边缘环，中心仍是叠放；插入保留顺序/隐藏尺寸', () => {
  const items = [{ id: 'a', x: 0, y: 0, w: 4, h: 10 }, { id: 'b', x: 4, y: 0, w: 4, h: 10 }, { id: 'c', x: 8, y: 0, w: 4, h: 10 }];
  const stacks = [{ id: 's', baseCardId: 'b', cards: ['c', 'b'] }];
  const rect = { left: 100, top: 50 }; const box = gridItemBoxPx(stacks[0] && items[1], rect, 330, 20, 3);
  // top band is inside box outer 20%, replaces center onto for edge slot preview.
  assert.deepEqual(plain(findStackInsertSlot(items, 'a', stacks, rect, 330, 20, 3, { x: box.left + box.width / 2, y: box.top + 3 })), { id: 'b:top', index: 0 });
  assert.deepEqual(plain(findStackInsertSlot(items, 'a', stacks, rect, 330, 20, 3, { x: box.left + box.width / 2, y: box.top + box.height / 2 })), null, '中心仍按叠到卡上');
  assert.deepEqual(plain(findStackInsertSlot(items, 'a', stacks, rect, 330, 20, 3, { x: box.left + box.width / 2, y: box.top + box.height - 3 })), { id: 'b:bottom', index: 2 }, '底边插入叠组底部');
  assert.equal(findStackInsertSlot(items, 'a', [], rect, 330, 20, 3, { x: box.top + 2, y: box.top + 3 }), null, '无叠组不出插入预览');
  // Real insertion preserves hidden c (no sizes for it in engine map, supplied by saved layout)
  const sizes = mergeSavedSizes(sizesFromGridNodes([{ id: 'a', w: 1, h: 10 }], 3), items);
  const inserted = insertCardIntoStack(stacks, sizes, 'a', 'b', 0);
  assert.equal(inserted.ok, true); assert.deepEqual(plain(inserted.stacks), [{ id: 's', baseCardId: 'b', cards: ['a', 'c', 'b'] }], '插顶且保留原有两张');
  const bottom = insertCardIntoStack(stacks, sizes, 'a', 'b', 2);
  assert.deepEqual(plain(bottom.stacks[0].cards), ['c', 'b', 'a']);
  assert.equal(insertCardIntoStack(stacks, sizes, 'a', 'missing', 0).ok, false);
});




test('rev18 自由排列上实际间隙 1|3|12：预览计划不把1下推，原隐藏成员几何保留', () => {
  const arg=(y) => ({
    items:[{id:'score',x:0,y:0,w:6,h:10},{id:'metric',x:0,y:0,w:6,h:10},{id:'todo',x:0,y:10,w:6,h:20},
      {id:'week',x:0,y:30,w:6,h:10}],
    dragged:'todo',stacks:[{id:'s',baseCardId:'metric',cards:['score','metric']}],
    gridRect:{left:16,top:-291},cellW:185,cellH:20,columns:2,slop:36,point:{x:150,y},
  });
  // 原布局 metric锚点位于0行，score隐藏成员占位同为0，todo原在10行；落在 current top -291 + 0行中心、贴近底带。
  const lower=resolveFreePlacement(arg(-291+182));
  assert.ok(lower);assert.equal(lower.slot.afterId,'metric');assert.equal(lower.slot.beforeId,'week');
  assert.equal(lower.slot.stackId,null,'相邻1后的空隙不按重叠组底边伪装成叠组插槽');
  const at=Object.fromEntries(lower.items.map(i=>[i.id,i]));
  assert.equal(at.metric.y,0);assert.equal(at.todo.y,10,'3排在锚点1的底边之后');
  assert.equal(at.week.y,30);assert.equal(at.score.y,0);assert.equal(at.score.h,10);
  assert.equal(at.metric.h,10);
});

test('rev18 同尺寸组顶边仍由既有叠组插槽接管，普通重排不抢已有组', () => {
  const its=[{id:'a',x:0,y:0,w:6,h:10},{id:'b',x:0,y:0,w:6,h:10},{id:'c',x:0,y:20,w:6,h:10}];
  const grp=[{id:'s',baseCardId:'b',cards:['a','b']}];
  const args={items:its,dragged:'c',stacks:grp,gridRect:{left:0,top:0},cellW:185,cellH:20,columns:2,slop:36};
  assert.equal(resolveFreePlacement({...args,point:{x:60,y:900}}),null,'远离原卡片/间隙不接管');
  const top=resolveFreePlacement({...args,point:{x:60,y:5}});
  assert.equal(top,null,'同尺寸叠组顶部20%留给专属边槽；新网格重排不能抢走顶部插入');
  const box=gridItemBoxPx(its[1],{left:0,top:0},185,20,2);
  assert.deepEqual(plain(findStackInsertSlot(its,'c',grp,{left:0,top:0},185,20,2,{x:60,y:5})),{id:'b:top',index:0});
  // 组的上方不与本组顶边重合的间隙则是普通上插，新卡续排后组原成员坐标不动。
  const gap=resolveFreePlacement({...args,point:{x:60,y:-5}});
  assert.equal(gap,null,'离开原框范围不偷接外部拖动');
  const c1={cardId:'c',w:6,h:10};
  const inserted=insertCardIntoStack(grp,new Map([['a',{cardId:'a',w:6,h:10}],['b',{cardId:'b',w:6,h:10}],['c',c1]]),'c','b',0);
  assert.equal(inserted.ok,true);assert.deepEqual(plain(inserted.stacks[0].cards),['c','a','b']);
});



test('rev18 同列远处同尺寸卡不屏蔽当前相邻间隙', () => {
  const items=[{id:'anchor',x:0,y:0,w:6,h:10},{id:'next',x:0,y:20,w:6,h:10},{id:'moving',x:0,y:40,w:6,h:10},{id:'far',x:0,y:60,w:6,h:10}];
  const plan=resolveFreePlacement({items,dragged:'moving',stacks:[],gridRect:{left:0,top:0},cellW:185,cellH:20,columns:2,point:{x:80,y:190},slop:36});
  assert.ok(plan);assert.equal(plan.slot.afterId,'anchor');assert.equal(plan.slot.beforeId,'next');assert.equal(plan.items.find(i=>i.id==='moving').y,10);
});


test('rev19 从别的列拖到目标列间隙：按手指所在列插入，不用被拖卡原列猜', () => {
  const items=[{id:'one',x:0,y:0,w:6,h:10},{id:'two',x:0,y:20,w:6,h:10},{id:'three',x:6,y:30,w:6,h:10}];
  const plan=resolveFreePlacement({items,dragged:'three',stacks:[],gridRect:{left:16,top:0},cellW:185,cellH:20,columns:2,point:{x:150,y:145},slop:36});
  assert.ok(plan);assert.equal(plan.slot.afterId,'one');assert.equal(plan.slot.beforeId,'two');
  assert.equal(plan.items.find(i=>i.id==='three').x,0);assert.equal(plan.items.find(i=>i.id==='three').y,10);
  assert.equal(plan.items.find(i=>i.id==='one').y,0);assert.equal(plan.items.find(i=>i.id==='two').y,20);
});

test('rev20 同尺寸卡1上方、叠组12下方之间拖3：普通间隙优先，预览计划为1,3,12 而不是把3塞成组顶', () => {
  const items=[
    {id:'one',x:0,y:0,w:6,h:10},
    {id:'stackAnchor',x:0,y:10,w:6,h:10},
    {id:'three',x:0,y:30,w:6,h:10},
  ];
  const stacks=[{id:'s',baseCardId:'stackAnchor',cards:['stackAnchor','other']}];
  const args={items,dragged:'three',stacks,gridRect:{left:0,top:0},cellW:185,cellH:20,columns:2,point:{x:80,y:195},slop:36};
  const plan=resolveFreePlacement(args);
  assert.ok(plan,'两卡之间存在真实间隙时不应被同尺寸组的顶部边槽抢走');
  assert.equal(plan.slot.afterId,'one');assert.equal(plan.slot.beforeId,'stackAnchor');
  assert.equal(plan.slot.stackId,null,'1,3,12 的3是普通卡，不改叠组成员表');
  const byId=Object.fromEntries(plan.items.map(i=>[i.id,i]));
  assert.equal(byId.one.y,0);assert.equal(byId.three.y,10);assert.equal(byId.stackAnchor.y,20);
  // 叠组自己的中央40%仍是叠到，不用于普通间隙
  assert.equal(resolveFreePlacement({...args,point:{x:80,y:300}}),null);
  // 普通卡中心也不能当间隙
  assert.equal(resolveFreePlacement({...args,point:{x:80,y:100}}),null);
});
