/**
 * 注入 / 外链给插件网页的引导脚本（M7）。
 *
 * 这个文件有两个消费者，必须保持单一来源：
 * - 前端 `runtime.ts`：srcdoc 时代的内联注入（保留给降级路径）；
 * - Rust `plugins/protocol.rs`：协议模式下作为 `/__lb/runtime.js` 外链返回，
 *   用 `include_str!` 读同一个文件。
 *
 * `__LB_TIMEOUT__` 由两边各自替换成毫秒数，避免把常量写两份。
 *
 * ## 为什么由宿主提供而不是插件自带
 *
 * 插件作者只该关心业务；桥的细节（channelId、requestId、白名单、错误信封）
 * 一旦让每个插件自己实现，就会出现各种「前端能跑、壳里不行」的偏差。
 *
 * ## 就绪时序
 *
 * 页面脚本可能在宿主发 `hello` 之前就调用 `lifeboard.call`。所以这里先缓存
 * 调用，等 `hello` 带上 channelId 后再统一发出，避免作者遇到「偶发挂起」。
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
