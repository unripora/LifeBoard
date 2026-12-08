// QCBookLog 示例皮肤：只调整外部页面的布局与文案，不读取或替代任何业务数据。
//
// 皮肤运行在 QCBookLog 自己的 Web 页面里（具体 origin 由宿主解析并授权），
// 因此不能依赖 LifeBoard 的桥方法；这里仅做纯展示层的微调。
(function () {
  'use strict';

  // 侧栏文案：把站点的通用称呼改成更贴近本宿主语境的叫法。
  var LABELS = {
    '/reading': '总览',
    '/book': '书架',
    '/bookmark': '书签',
    '/profile': '我的',
  };

  function renameNav() {
    var links = document.querySelectorAll('.sidebar-nav .nav-item');
    for (var i = 0; i < links.length; i += 1) {
      var link = links[i];
      var text = link.querySelector('.nav-text');
      if (!text) continue;
      var path = '';
      try {
        path = new URL(link.href, window.location.href).pathname;
      } catch (error) {
        continue;
      }
      if (LABELS[path]) text.textContent = LABELS[path];
    }
    // 便于用户/宿主确认皮肤已生效；不承载业务语义。
    document.documentElement.setAttribute('data-lb-skin', 'qcbooklog');
  }

  function start() {
    renameNav();
    // 路由切换后侧栏节点可能重建，轻量观察一次即可（不抓取页面数据）。
    if (typeof MutationObserver === 'function') {
      var scheduled = false;
      var observer = new MutationObserver(function () {
        if (scheduled) return;
        scheduled = true;
        window.setTimeout(function () {
          scheduled = false;
          renameNav();
        }, 60);
      });
      observer.observe(document.body, { childList: true, subtree: true });
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start, { once: true });
  } else {
    start();
  }
})();
