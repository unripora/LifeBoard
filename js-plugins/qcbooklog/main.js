/**
 * 图书管理（QCBookLog 数据集成）。
 *
 * ## 设计取舍
 *
 * - **只读后端、不建本地库**：书架、书摘仍以 QCBookLog 为准，这里只做数据汇总，
 *   避免两边各存一份书籍数据后对不上。
 * - **鉴权用口令换 Cookie**：QCBookLog 的局域网模式接受 `?t=<口令>`，但返回的是
 *   302 + Set-Cookie（而不是直接给数据）。所以先用一次「不跟随重定向」的请求换
 *   Cookie，之后所有请求只带 Cookie，不再重复带口令。
 * - **未配置时不白屏**：直接给一段可执行的引导文案，而不是抛错让宿主显示堆栈。
 */

const SLOT_BASE = 'baseUrl';
const SLOT_PASS = 'passcode';
const READER_ID = 0;

/** 本插件专用会话名：Cookie 与其它插件隔离 */
const HTTP_SESSION = 'qc';

/** 已换过 Cookie 的「地址|口令」，避免每次刷新都重新登录 */
let authedKey = '';

const ACTION_REFRESH = 'refresh';
const ACTION_SCAN_ADD = 'scan-add';
const ACTION_DELETE_BOOK = 'delete-book';

// ---------- 配置与请求 ----------

function normalizeBase(raw) {
  let value = String(raw || '').trim();
  if (!value) return '';
  if (!/^https?:\/\//i.test(value)) value = 'http://' + value;
  return value.replace(/\/+$/, '');
}

function loadConfig() {
  const base = normalizeBase(ctx.credentials.get(SLOT_BASE));
  const pass = String(ctx.credentials.get(SLOT_PASS) || '').trim();
  if (!base || !pass) return null;
  return { base: base, pass: pass };
}

/**
 * 口令换 Cookie。
 *
 * 后端对「带 `?t=` 口令」的请求回 302 + Set-Cookie，不会直接给 JSON；
 * 这一跳必须关掉自动跟随，否则会被带到前端页面而不是接口。
 *
 * @returns {Promise<void>} 口令无效时抛出可读原因
 */
async function ensureAuth(cfg) {
  const key = cfg.base + '|' + cfg.pass;
  if (authedKey === key) return;
  const res = await ctx.http.request(
    'GET',
    cfg.base + '/api/version?t=' + encodeURIComponent(cfg.pass),
    null,
    { followRedirects: false, timeoutMs: 8000 },
    HTTP_SESSION
  );
  // 302 表示口令正确、Cookie 已下发；200 兼容未开鉴权的部署
  if (!(res.ok || res.status === 302)) {
    authedKey = '';
    throw new Error('口令校验失败（HTTP ' + res.status + '）');
  }
  authedKey = key;
}

/** 发一次请求（假定 Cookie 已就绪），把 JSON 解析好 */
async function send(cfg, path, options) {
  const opts = options || {};
  const method = opts.method || 'GET';
  const url = cfg.base + path;
  const headers = { Accept: 'application/json' };
  const body = opts.body === undefined ? null : JSON.stringify(opts.body);
  if (body !== null) headers['Content-Type'] = 'application/json';

  return ctx.http.request(method, url, body, {
    headers: headers,
    timeoutMs: 8000,
  }, HTTP_SESSION);
}

/**
 * 发一次请求并把 JSON 解析好。
 * 4xx/5xx 不会 reject，所以这里自己按 `ok` 判定并抛出可读原因。
 */
async function api(cfg, path, options) {
  await ensureAuth(cfg);
  let res = await send(cfg, path, options);
  // Cookie 被服务端重置（重启换 token / 用户重置口令）时重新换一次再试
  if (res.status === 401) {
    authedKey = '';
    await ensureAuth(cfg);
    res = await send(cfg, path, options);
  }
  if (!res.ok) {
    const text = String(res.body || '').slice(0, 140);
    throw new Error('HTTP ' + res.status + (text ? '：' + text : ''));
  }
  if (!res.body) return null;
  try {
    return JSON.parse(res.body);
  } catch (e) {
    throw new Error('返回内容不是 JSON');
  }
}

// ---------- 小工具 ----------

function dateStr(offsetDays) {
  const d = new Date();
  d.setDate(d.getDate() + offsetDays);
  const mm = ('0' + (d.getMonth() + 1)).slice(-2);
  const dd = ('0' + d.getDate()).slice(-2);
  return d.getFullYear() + '-' + mm + '-' + dd;
}

function formatMinutes(total) {
  const minutes = Math.round(Number(total) || 0);
  if (minutes <= 0) return '0 分钟';
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return h > 0 ? h + ' 小时 ' + m + ' 分' : m + ' 分钟';
}

function shortDate(value) {
  const text = String(value || '');
  return text.length >= 10 ? text.slice(5, 10) : text;
}

function describe(error) {
  const message = error && error.message ? error.message : String(error);
  return message.length > 120 ? message.slice(0, 120) + '…' : message;
}

function authorOf(book) {
  if (!book) return '';
  const raw = book.author || book.authors;
  if (Array.isArray(raw)) return raw.join(' / ');
  return String(raw || '');
}

// ---------- 详情页 ----------

export async function detailUi() {
  const cfg = loadConfig();
  if (!cfg) {
    return [
      {
        type: 'text',
        title: '先配置后端地址与口令',
        body:
          '回到插件列表页，点「图书管理」的登录，填入电脑端 QCBookLog 的局域网地址' +
          '（例如 http://192.168.1.10:3000）和 8 位访问口令。手机需要与电脑在同一网络内。',
      },
      {
        type: 'row',
        children: [{ type: 'button', label: '重试', actionId: ACTION_REFRESH, primary: true }],
      },
    ];
  }

  try {
    const [countRes, summaryRes, addedRes, recentRes, dailyRes] = await Promise.all([
      api(cfg, '/api/books/count'),
      api(cfg, '/api/reading/stats/summary?readerId=' + READER_ID),
      api(cfg, '/api/books?page=1&pageSize=6&sortBy=timestamp&sortOrder=DESC&readerId=' + READER_ID),
      api(cfg, '/api/books?page=1&pageSize=40&sortBy=last_modified&sortOrder=DESC&readerId=' + READER_ID),
      api(
        cfg,
        '/api/reading/stats/daily?readerId=' + READER_ID +
          '&startDate=' + dateStr(-6) + '&endDate=' + dateStr(0)
      ),
    ]);

    return buildDetailBlocks(countRes, summaryRes, addedRes, recentRes, dailyRes);
  } catch (error) {
    ctx.log.w('qcbooklog: 拉取数据失败 ' + describe(error));
    return [
      {
        type: 'text',
        title: '无法连接 QCBookLog',
        body:
          '请确认电脑端服务已启动、手机与电脑在同一网络，且访问口令正确。\n' +
          '当前地址：' + cfg.base + '\n原因：' + describe(error),
      },
      {
        type: 'row',
        children: [{ type: 'button', label: '重试', actionId: ACTION_REFRESH, primary: true }],
      },
    ];
  }
}

function buildDetailBlocks(countRes, summaryRes, addedRes, recentRes, dailyRes) {
  const totalBooks = Number(countRes && countRes.count) || 0;
  const summary = (summaryRes && summaryRes.data) || {};
  const added = (addedRes && addedRes.list) || [];
  const recent = pickRecentlyRead((recentRes && recentRes.list) || []);
  const daily = (dailyRes && dailyRes.data) || [];

  const blocks = [];
  blocks.push({
    type: 'row',
    children: [
      { type: 'button', label: '扫码添加', actionId: ACTION_SCAN_ADD, primary: true },
      { type: 'button', label: '刷新', actionId: ACTION_REFRESH },
    ],
  });

  // 1) 总览数字
  blocks.push({
    type: 'column',
    title: '阅读总览',
    widget: { id: 'overview', title: '阅读总览', size: 'large' },
    children: [
      {
        type: 'keyValue',
        entries: [
          { key: '在库书籍', value: totalBooks + ' 本' },
          { key: '累计阅读', value: formatMinutes(summary.totalTime), tone: 'OK' },
          { key: '读过的书', value: (Number(summary.totalBooks) || 0) + ' 本' },
          { key: '最近阅读', value: summary.latestReadDate ? String(summary.latestReadDate).slice(0, 10) : '暂无记录' },
        ],
      },
    ],
  });

  // 2) 阅读趋势
  blocks.push({
    type: 'chart',
    title: '近 7 天阅读时长',
    widget: { id: 'reading-trend', title: '阅读趋势', size: 'large' },
    chart: {
      kind: 'bar',
      bars: fillDaily(daily).map(function (item) {
        return { label: shortDate(item.stat_date), value: Math.round(Number(item.total_time) || 0) };
      }),
      unit: ' 分钟',
      highlightIndex: 6,
    },
  });

  // 3) 近期添加
  blocks.push({
    type: 'column',
    title: '近期添加',
    widget: { id: 'recent-added', title: '近期添加', size: 'large' },
    children: [
      listBlock(added, '还没有新书', function (book) {
        const date = String(book.timestamp || book.createTime || '').slice(0, 10);
        return {
          body: '《' + (book.title || '未命名') + '》\n' + (authorOf(book) || '未知作者') + ' · ' + date,
          id: book.id,
        };
      }),
    ],
  });

  // 4) 近期阅读
  blocks.push({
    type: 'column',
    title: '近期阅读',
    widget: { id: 'recent-reading', title: '近期阅读', size: 'large' },
    children: [
      listBlock(recent, '最近还没有阅读记录', function (book) {
        const date = String(book.last_read_date || '').slice(0, 10);
        const progress =
          book.read_pages !== undefined && book.read_pages !== null
            ? '已读 ' + book.read_pages + ' 页'
            : formatMinutes(book.total_reading_time || 0);
        return {
          body: '《' + (book.title || '未命名') + '》\n' + (authorOf(book) || '未知作者') + ' · ' + progress + (date ? ' · ' + date : ''),
          id: book.id,
        };
      }),
    ],
  });

  return blocks;
}

/** 把 7 天窗口补齐成固定 7 根柱子，缺失的日期补 0 */
function fillDaily(daily) {
  const byDate = {};
  daily.forEach(function (item) {
    if (item && item.stat_date) byDate[String(item.stat_date).slice(0, 10)] = item;
  });
  const out = [];
  for (let i = -6; i <= 0; i += 1) {
    const key = dateStr(i);
    out.push(byDate[key] || { stat_date: key, total_time: 0 });
  }
  return out;
}

/** 只保留真正读过的书，按最近阅读时间倒序，取前 6 本 */
function pickRecentlyRead(books) {
  return books
    .filter(function (book) {
      return book && book.last_read_date;
    })
    .sort(function (a, b) {
      return String(b.last_read_date).localeCompare(String(a.last_read_date));
    })
    .slice(0, 6);
}

function listBlock(books, emptyHint, toRow) {
  if (!books || books.length === 0) {
    return { type: 'text', body: emptyHint, tone: 'MUTED' };
  }
  return {
    type: 'list',
    separator: true,
    dense: true,
    items: books.map(function (book) {
      const row = toRow(book);
      return [
        { type: 'text', body: row.body },
        {
          type: 'button',
          label: '删除',
          actionId: ACTION_DELETE_BOOK,
          payload: String(row.id === undefined ? '' : row.id),
        },
      ];
    }),
  };
}

// ---------- 动作 ----------

export async function onAction(actionId, value) {
  const cfg = loadConfig();
  if (!cfg) {
    return { type: 'showMessage', text: '请先在插件列表页填写后端地址与访问口令' };
  }

  try {
    if (actionId === ACTION_REFRESH) {
      return await refreshUi();
    }
    if (actionId === ACTION_SCAN_ADD) {
      return await scanAndAdd(cfg);
    }
    if (actionId === ACTION_DELETE_BOOK) {
      return await deleteBook(cfg, value);
    }
    return { type: 'noop' };
  } catch (error) {
    ctx.log.e('qcbooklog onAction(' + actionId + ') 失败: ' + describe(error));
    return { type: 'showMessage', text: '操作失败：' + describe(error) };
  }
}

/** 重绘：把最新节点树带回，宿主不会先闪一下旧内容 */
async function refreshUi() {
  const root = await detailUi();
  return { type: 'refreshUi', nodes: root };
}

async function scanAndAdd(cfg) {
  if (typeof ctx.barcode === 'undefined' || !ctx.barcode || typeof ctx.barcode.scan !== 'function') {
    return { type: 'showMessage', text: '当前平台不支持扫码，请改用网页端添加书籍' };
  }

  let code = null;
  try {
    // 扫码要等用户对准条码，宿主侧是异步 Promise，必须 await；
    // 直接赋值会拿到挂起标记而不是条码
    code = await ctx.barcode.scan(false);
  } catch (error) {
    return { type: 'showMessage', text: '扫码失败：' + describe(error) };
  }
  if (!code) return { type: 'noop' };

  const isbn = String(code).replace(/[^0-9Xx]/g, '');
  if (!isbn) {
    return { type: 'showMessage', text: '扫到的内容不是 ISBN：' + String(code).slice(0, 40) };
  }

  const info = await lookupIsbn(cfg, isbn);
  await api(cfg, '/api/books', {
    method: 'POST',
    body: {
      isbn: isbn,
      title: info.title || 'ISBN ' + isbn,
      author: info.author || '未知作者',
      publisher: info.publisher || '',
      publishYear: info.publishYear,
    },
  });
  ctx.log.i('qcbooklog: 已添加 ISBN ' + isbn);
  return await refreshUi();
}

/** 尽量补上书名作者；查不到就用 ISBN 兜底，不让入库失败 */
async function lookupIsbn(cfg, isbn) {
  try {
    const payload = await api(cfg, '/api/isbn-work/isbn/' + encodeURIComponent(isbn));
    const data = (payload && payload.data) || payload || {};
    const book = data.book || data;
    const rawAuthors = book.authors || book.author;
    return {
      title: String(book.title || '').trim(),
      author: Array.isArray(rawAuthors) ? rawAuthors.join(' / ') : String(rawAuthors || '').trim(),
      publisher: String(book.publisher || '').trim(),
      publishYear: book.publishYear || book.publish_year || undefined,
    };
  } catch (error) {
    ctx.log.i('qcbooklog: ISBN ' + isbn + ' 查不到书目信息，按 ISBN 入库');
    return { title: '', author: '', publisher: '' };
  }
}

async function deleteBook(cfg, value) {
  const id = parseInt(String(value || ''), 10);
  if (!isFinite(id) || id <= 0) {
    return { type: 'showMessage', text: '这条记录缺少书籍编号，无法删除' };
  }
  await api(cfg, '/api/books/' + id, { method: 'DELETE' });
  return await refreshUi();
}

// ---------- 顶栏 / 通知卡片 ----------

/**
 * 桌面顶栏与 Android 常驻通知共用的小卡片。
 *
 * 只查一次书籍总数；失败或未配置时返回空数组，让宿主显示兜底内容。
 */
export async function headerUi() {
  const cfg = loadConfig();
  if (!cfg) return [];
  try {
    const res = await api(cfg, '/api/books/count');
    const count = Number(res && res.count) || 0;
    return [
      {
        id: 'book-count',
        title: '藏书数量',
        icon: 'book',
        value: String(count),
        caption: '本',
        tone: 'DEFAULT',
      },
    ];
  } catch (error) {
    ctx.log.w('qcbooklog: 读取顶栏卡片失败 ' + describe(error));
    return [];
  }
}

// ---------- 生命周期 ----------

/**
 * 配置状态。QCBookLog 没有账号密码登录流程，这里的「已登录」等价于
 * 「后端地址与口令都填好了」——插件列表页据此决定是否提示去补配置。
 */
export async function authState() {
  const cfg = loadConfig();
  if (cfg) {
    return { state: 'loggedIn', accountName: cfg.base };
  }
  return { state: 'loggedOut', accountName: '', message: '尚未填写后端地址与访问口令' };
}

export async function login(inputs, options) {
  const form = inputs || {};
  const intent = (options && options.intent) || 'submit';
  const base = normalizeBase(form[SLOT_BASE]);
  const pass = String(form[SLOT_PASS] || '').trim();

  // 首次打开、用户点「重新输入」：一律先出空表单
  if (intent === 'restart') return needForm('', '');
  if (!base || !pass) {
    const touched = String(form[SLOT_BASE] || form[SLOT_PASS] || '').trim();
    return needForm(touched ? '地址与口令都不能为空' : '', form[SLOT_BASE]);
  }

  // 先验证再落库：地址写错也要能立刻看到原因，而不是存进去之后每次刷新都失败
  try {
    authedKey = '';
    await ensureAuth({ base: base, pass: pass });
  } catch (error) {
    return needForm('连接失败：' + describe(error), base);
  }

  ctx.credentials.set(SLOT_BASE, base);
  ctx.credentials.set(SLOT_PASS, pass);
  authedKey = base + '|' + pass;
  return { type: 'success' };
}

/** 登录表单：两个字段与 manifest 的 credentialSpec 一一对应 */
function needForm(message, baseValue) {
  return {
    type: 'needInput',
    prompt: message ? '连接 QCBookLog · ' + message : '连接电脑上的 QCBookLog',
    fields: [
      {
        name: SLOT_BASE,
        displayName: '后端地址',
        secret: false,
        hint: '电脑端「手机访问」面板里的地址，如 http://192.168.1.10:3000' + (baseValue ? '（当前：' + baseValue + '）' : ''),
      },
      {
        name: SLOT_PASS,
        displayName: '访问口令',
        secret: true,
        hint: '电脑端显示的大写 8 位口令',
      },
    ],
  };
}

export async function logout() {
  ctx.credentials.clear();
  authedKey = '';
  return { type: 'showMessage', text: '已清除 QCBookLog 配置' };
}

export async function fetch() {
  // 数据全部在详情页按需拉取，不参与宿主的每日指标采集
  return { status: 'empty', reason: '图书数据由 QCBookLog 直连读取' };
}

export async function health() {
  const cfg = loadConfig();
  if (!cfg) return { status: 'unavailable', message: '尚未配置后端地址与口令' };
  try {
    await api(cfg, '/api/version');
    return { status: 'healthy', message: '' };
  } catch (error) {
    return { status: 'unavailable', message: describe(error) };
  }
}
