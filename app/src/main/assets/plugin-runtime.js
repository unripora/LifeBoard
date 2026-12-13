/**
 * Android 端插件网页的引导脚本（`http://lbplugin.localhost/__lb/runtime.js`）。
 *
 * ⚠️ 与桌面 `src-tauri/src/plugins/protocol.rs` 的 `RUNTIME_SOURCE` 保持同步：
 * 桌面的常量用 `include_str!` 读 `web/src/plugin-iframe/runtime-source.js`，
 * 本文件是它在 Android assets 里的拷贝。改动任何一侧都必须同步另一侧，
 * 否则会出现「桌面能跑、Android 桥方法缺失」的偏差。
 *
 * `__LB_TIMEOUT__` 占位符由两端各自替换成毫秒数（桌面 30_000），本文件保留原样，
 * 替换发生在 `PluginRuntime.prepare`。
 *
 * 说明：Rust 侧用的是 `include_str!`，不存在字符串转义，因此这里可以直接原样拷贝，
 * 语义与桌面完全等价。
 */

(function () {
  var channel = null;
  var seq = 0;
  var pending = new Map();
  var queued = [];
  var handlers = new Map();
  // 原生容器通道：接口由容器通过 addJavascriptInterface 注入（阶段 3）
  var nativeHost = (typeof window !== 'undefined' && window.__lbNativeHost) || null;

  function post(message) {
    if (!channel) return false;
    message.lbf = 1;
    message.ch = channel;
    if (nativeHost) {
      try {
        nativeHost.post(JSON.stringify(message));
        return true;
      } catch (error) {
        return false;
      }
    }
    parent.postMessage(message, '*');
    return true;
  }

  function settle(requestId, ok, result, error) {
    var entry = pending.get(requestId);
    if (!entry) return;
    pending.delete(requestId);
    if (ok) entry.resolve(result);
    else entry.reject(new Error(error || '调用失败'));
  }

  function reportHeight() {
    var height = Math.max(
      120,
      document.documentElement.scrollHeight || 0,
      document.body ? document.body.scrollHeight : 0
    );
    post({ type: 'resize', height: height });
  }

  function handleHostMessage(data) {
    if (data.type === 'hello') {
      channel = data.ch;
      post({ type: 'ready' });
      var flush = queued.slice();
      queued.length = 0;
      flush.forEach(function (send) { send(); });
      return;
    }
    if (!channel || data.ch !== channel) return;
    if (data.type === 'result') settle(data.requestId, data.ok, data.result, data.error);
    if (data.type === 'event') {
      var list = handlers.get(data.event) || [];
      list.forEach(function (handler) {
        try { handler(data.payload); } catch (error) { /* 插件自己的异常不拖垮桥 */ }
      });
    }
    if (data.type === 'init') {
      var payload = data.payload || {};
      // M7b：代理端口运行时把 {url, token} 交给插件；未启用时为 null
      window.lifeboard.proxy = payload.proxy || null;
      // 插件自己的运行期配置（宿主调用 webConfig 得到）；未实现/超时/超限都是 null
      window.lifeboard.config = payload.config == null ? null : payload.config;
      try {
        window.dispatchEvent(new CustomEvent('lifeboard:init', { detail: payload }));
      } catch (error) { /* 老 WebView 没有 CustomEvent 时忽略 */ }
    }
  }

  window.addEventListener('message', function (event) {
    var data = event.data;
    if (!data || data.lbf !== 1) return;
    // 原生容器由 __lbLifeboardDeliver 直接进入 handleHostMessage，不走这里
    if (event.source !== parent) return;
    handleHostMessage(data);
  });

  // 原生容器通道：宿主用 evaluateJavascript 投递 result / event / init
  window.__lbLifeboardDeliver = function (json) {
    try {
      handleHostMessage(JSON.parse(json));
    } catch (error) {
      /* 坏消息直接忽略，不能让插件页面崩 */
    }
  };

  // 协议模式下宿主用 `<script data-p="pluginId">` 外链本文件，插件 id 从这里取；
  // srcdoc 内联注入时没有这个属性，退回空串（与旧行为一致）。
  var self = document.currentScript;
  var pluginId = (self && self.dataset && self.dataset.p) || '';
  // 原生容器没有 hello 握手：接口存在即视为已连接
  if (nativeHost) channel = 'native';

  window.lifeboard = {
    call: function (method, params) {
      return new Promise(function (resolve, reject) {
        var requestId = null;
        // 超时从调用时起算（含等待 hello 的排队时间）：宿主漏回、iframe 被换掉时
        // 插件拿到明确错误，pending 表也不会只增不减
        var timer = setTimeout(function () {
          var index = queued.indexOf(send);
          if (index >= 0) queued.splice(index, 1);
          if (requestId !== null) pending.delete(requestId);
          reject(new Error('调用超时（' + Math.round(__LB_TIMEOUT__ / 1000) + 's 未返回）：' + method));
        }, __LB_TIMEOUT__);
        function send() {
          requestId = String(++seq);
          pending.set(requestId, {
            resolve: function (value) { clearTimeout(timer); resolve(value); },
            reject: function (error) { clearTimeout(timer); reject(error); },
          });
          post({ type: 'call', requestId: requestId, method: method, params: params == null ? null : params });
        }
        if (channel) send();
        else queued.push(send);
      });
    },
    on: function (event, handler) {
      var list = handlers.get(event) || [];
      list.push(handler);
      handlers.set(event, list);
      return function () {
        var current = handlers.get(event) || [];
        handlers.set(event, current.filter(function (item) { return item !== handler; }));
      };
    },
    resize: function (height) {
      var value = Number(height);
      if (!isFinite(value)) return;
      post({ type: 'resize', height: Math.max(120, Math.round(value)) });
    },
    pluginId: pluginId,
    /** 本地代理端点（M7b），init 消息到达前为 null */
    proxy: null,
    /** 宿主下发的运行期配置，init 消息到达前为 null */
    config: null,
  };

  window.addEventListener('load', function () {
    reportHeight();
    if (typeof ResizeObserver === 'function' && document.body) {
      new ResizeObserver(reportHeight).observe(document.body);
    }
  });
})();
