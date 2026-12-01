/**
 * 注入到 iframe 里的引导脚本（M7）。
 *
 * ## 为什么由宿主注入而不是插件自带
 *
 * 插件作者只该关心业务；桥的细节（channelId、requestId、白名单、错误信封）
 * 一旦让每个插件自己实现，就会出现各种「前端能跑、壳里不行」的偏差。
 * 宿主在页面最前面注入这一段，插件只用 `window.lifeboard.*`。
 *
 * ## 就绪时序
 *
 * 页面脚本可能在宿主发 `hello` 之前就调用 `lifeboard.call`。所以这里先缓存
 * 调用，等 `hello` 带上 channelId 后再统一发出，避免作者遇到「偶发挂起」。
 */
import { FRAME_CALL_TIMEOUT_MS } from './protocol'

export const FRAME_RUNTIME = `
(function () {
  var channel = null;
  var seq = 0;
  var pending = new Map();
  var queued = [];
  var handlers = new Map();

  function post(message) {
    if (!channel) return false;
    message.lbf = 1;
    message.ch = channel;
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

  window.addEventListener('message', function (event) {
    var data = event.data;
    if (!data || data.lbf !== 1) return;
    if (event.source !== parent) return;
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
      try {
        window.dispatchEvent(new CustomEvent('lifeboard:init', { detail: payload }));
      } catch (error) { /* 老 WebView 没有 CustomEvent 时忽略 */ }
    }
  });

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
          reject(new Error('调用超时（' + Math.round(${FRAME_CALL_TIMEOUT_MS} / 1000) + 's 未返回）：' + method));
        }, ${FRAME_CALL_TIMEOUT_MS});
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
    pluginId: '',
    /** 本地代理端点（M7b），init 消息到达前为 null */
    proxy: null,
  };

  window.addEventListener('load', function () {
    reportHeight();
    if (typeof ResizeObserver === 'function' && document.body) {
      new ResizeObserver(reportHeight).observe(document.body);
    }
  });
})();
`

/**
 * 把引导脚本插到页面最前面。
 *
 * 必须在插件自己的脚本之前执行，否则页面顶层的 `window.lifeboard.call`
 * 会先撞上 undefined。优先插在 `<head>` 开标签之后；没有 `<head>` 就插在
 * `<html>` 之后；都没有就直接前置。
 */
export function injectFrameRuntime(html: string, runtime: string = FRAME_RUNTIME): string {
  const tag = `<script>${runtime}</script>`
  const head = /<head[^>]*>/i.exec(html)
  if (head) {
    const index = head.index + head[0].length
    return `${html.slice(0, index)}${tag}${html.slice(index)}`
  }
  const root = /<html[^>]*>/i.exec(html)
  if (root) {
    const index = root.index + root[0].length
    return `${html.slice(0, index)}${tag}${html.slice(index)}`
  }
  return `${tag}${html}`
}
