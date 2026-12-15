const { test } = require('node:test');
const assert = require('node:assert/strict');
const { loadSource, deferred } = require('./helpers/load-source.cjs');
const crypto = require('node:crypto').webcrypto;

function setup(raw = null) {
  const db = { raw, writes: 0 };
  const bridge = { async call(method, { key, value }) {
    assert.equal(key, 'pluginNetworkProfiles');
    if (method === 'settings.get') return db.raw;
    assert.equal(method, 'settings.set');
    db.writes++;
    if (db.fail) throw Error('写入失败');
    if (db.pause) await db.pause.promise;
    if (!db.ignore) db.raw = value;
  } };
  const api = loadSource('src/store/networkProfiles.ts', { '../bridge': { bridge } }, { crypto });
  return { ...api, db, state: api.useNetworkProfiles.getState };
}

const manual = { name: ' 本地 ', mode: 'manual', host: '127.0.0.1', port: '8080' };

test('三端共享配置样例，绑定优先于默认值', () => {
  const { parseProfiles } = setup();
  for (const { config, label, plugin, expected } of require('../../shared/src/desktopTest/resources/network-profiles.json')) {
    const parse = () => parseProfiles(JSON.stringify(config));
    if (expected === '!invalid') assert.throws(parse, Error, label);
    else {
      const { bindings, defaultId } = parse();
      assert.equal(bindings[plugin] ?? defaultId, expected, label);
    }
  }
});

test('未配置时保留旧逻辑，五种模式可保存，编辑保留 ID 并移除旧代理字段', async () => {
  const { state, db, putProfile, modes } = setup();
  await state().load();
  assert.equal(state().data.defaultId, null);
  assert.equal(db.writes, 0);
  assert.equal(await state().save(data => putProfile(data, null, manual)), true);
  const [{ id, name, revision, port }] = JSON.parse(db.raw).profiles;
  assert.equal(name, '本地');
  assert.equal(revision, 1);
  assert.equal(port, 8080);
  for (const mode of Object.keys(modes)) {
    assert.equal(await state().save(data => putProfile(data, id, { ...manual, mode })), true);
    const [p] = JSON.parse(db.raw).profiles;
    assert.equal(p.id, id);
    assert.equal(p.mode, mode);
    assert.equal(p.host, mode === 'manual' ? manual.host : undefined);
  }
  assert.equal(state().data.profiles[0].revision, 6);
});

test('手动代理拒绝协议、账号、路径、非法主机名和无效端口', () => {
  const { putProfile, parseProfiles } = setup();
  const make = fields => putProfile(parseProfiles(null), null, { ...manual, ...fields });
  for (const host of ['', 'http://localhost', 'x:80', 'u@host', 'a/path', 'a..b', '-bad', '1.2.3.256', '127.1', '1.01.1.1']) {
    assert.throws(() => make({ host }), /主机名/);
  }
  for (const port of ['0', '-1', '65536', '1e3', '1.2', '']) assert.throws(() => make({ port }), /整数/);
  for (const host of ['localhost', 'proxy.example.com', '10.0.0.1']) {
    for (const port of ['1', '65535']) assert.equal(make({ host, port }).profiles[0].port, +port);
  }
  assert.throws(() => make({ name: ' ' }), /名称/);
  assert.throws(() => putProfile(make({}), null, manual), /同名/);
});

test('绑定独立于默认值，解除后继承，引用中的方案不能删除', async () => {
  const { state, putProfile, selectProfile } = setup();
  await state().load();
  await state().save(data => putProfile(data, null, manual));
  const id = state().data.profiles[0].id;
  const remove = data => ({ ...data, profiles: [] });
  for (const target of [null, 'demo', '__proto__']) {
    assert.equal(await state().save(data => selectProfile(data, target, id)), true);
    assert.equal(await state().save(remove), false);
    assert.match(state().error, /引用/);
    assert.equal(await state().save(data => selectProfile(data, target, '')), true);
  }
  assert.equal(await state().save(remove), true);
});

test('损坏、未知版本、无效引用均不覆盖，保存失败和写入被忽略均保留快照', async () => {
  const { db, state, putProfile } = setup();
  const add = data => putProfile(data, null, manual);
  for (const invalid of ['{', '{}', '{"schema":2}', '{"schema":1,"defaultId":"missing","profiles":[],"bindings":{}}']) {
    db.raw = invalid;
    await state().load();
    assert.equal(state().data, null);
    assert.equal(await state().save(add), false);
  }
  assert.equal(db.writes, 0);
  db.raw = null;
  await state().load();
  for (const reason of ['fail', 'ignore']) {
    db[reason] = true;
    assert.equal(await state().save(add), false);
    assert.equal(state().data.profiles.length, 0);
    assert.match(state().error, /保存/);
    db[reason] = false;
  }
  db.raw = JSON.stringify(add(state().data));
  assert.equal(await state().save(add), false);
  assert.match(state().error, /其他页面/);
  assert.equal(db.writes, 2);
});

test('正在保存时拒绝重复写入', async () => {
  const { db, state, putProfile } = setup();
  await state().load();
  db.pause = deferred();
  const add = data => putProfile(data, null, manual);
  const saving = state().save(add);
  assert.equal(await state().save(add), false);
  db.pause.resolve();
  assert.equal(await saving, true);
  assert.equal(db.writes, 1);
});
