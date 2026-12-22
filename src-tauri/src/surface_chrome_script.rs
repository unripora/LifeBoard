/// 注入到页面的控制条：只创建自己的 DOM 节点，id 唯一，不注册全局事件、不改页面样式。
/// 点击通过 `http://lbchrome.localhost/act?x=<动作>` 交给宿主拦截，不影响页面自身路由。
pub(crate) const CHROME_SCRIPT: &str = r#"(function(){
 function inject(){
  if (document.getElementById('__lb_chrome__')) return;
  if (!document.documentElement) { setTimeout(inject, 50); return; }
  var host = document.createElement('div');
  host.id = '__lb_chrome__';
  var hs = host.style;
  hs.position='fixed'; hs.right='0'; hs.top='calc(50% - 22px)'; hs.width='56px'; hs.height='44px';
  hs.zIndex='2147483647'; hs.pointerEvents='none';
  try {
    var savedTop = localStorage.getItem('__lb_chrome_top__');
    if (savedTop) hs.top = savedTop;
  } catch (e) {}
  var rail = document.createElement('div');
  var rs = rail.style;
  rs.position='absolute'; rs.right='2px'; rs.top='0';
  rs.width='4px'; rs.height='44px'; rs.borderRadius='2px';
  rs.background='rgba(120,135,145,.65)'; rs.pointerEvents='auto'; rs.cursor='grab';
  host.appendChild(rail);
  var menu = document.createElement('div');
  var ms = menu.style;
  ms.position='absolute'; ms.right='16px'; ms.top='22px'; ms.transform='translateY(-50%)';
  ms.display='none'; ms.flexDirection='column'; ms.gap='10px'; ms.pointerEvents='auto';
  host.appendChild(menu);
  // 固定按钮三态：未固定＝手掌 + 斜图钉（长按拖窗、点击固定），
  // 已固定＝竖图钉高亮（保持原样）。
  var pinned = false;
  var pinBtn = null;
  var dragTimer = null;
  var pinPress = false;
  function pinMarkup(angle, size){
    return '<svg viewBox="0 0 24 24" width="' + size + '" height="' + size + '" fill="none" stroke="currentColor"'
      + ' stroke-width="2" stroke-linecap="round" stroke-linejoin="round"'
      + ' style="transform:rotate(' + angle + 'deg);transition:transform .15s ease">'
      + '<path d="M10 4h4v5l3 3v2H7v-2l3-3z"/><line x1="12" y1="14" x2="12" y2="20"/>'
      + '<line x1="9" y1="4" x2="15" y2="4"/></svg>';
  }
  function handMarkup(size){
    return '<svg viewBox="0 0 24 24" width="' + size + '" height="' + size + '" fill="none" stroke="currentColor"'
      + ' stroke-width="2" stroke-linecap="round" stroke-linejoin="round">'
      + '<path d="M8 12V6.5a1.2 1.2 0 0 1 2.4 0V11"/>'
      + '<path d="M10.4 11V5.3a1.2 1.2 0 0 1 2.4 0V11"/>'
      + '<path d="M12.8 11V5.8a1.2 1.2 0 0 1 2.4 0V12"/>'
      + '<path d="M15.2 12V8.2a1.2 1.2 0 0 1 2.4 0v6.2c0 3.6-2.2 5.6-5.6 5.6h-.7c-2.2 0-3.5-1.1-4.5-3.1l-2.1-4a1.2 1.2 0 0 1 2.2-1l1.3 2.6"/>'
      + '</svg>';
  }
  function pinSvg(){
    if (pinned) return pinMarkup(0, 16);
    return '<span style="display:inline-flex;align-items:center;line-height:0">'
      + handMarkup(13) + pinMarkup(45, 12) + '</span>';
  }
  function applyPin(){
    if (!pinBtn) return;
    pinBtn.innerHTML = pinSvg();
    pinBtn.style.background = pinned ? '#124859' : 'rgba(230,238,242,.94)';
    pinBtn.style.color = pinned ? '#fff' : '#124859';
    pinBtn.style.cursor = pinned ? 'pointer' : 'grab';
    pinBtn.title = pinned ? '取消固定' : '长按拖动小窗，点击固定';
    pinBtn.setAttribute('aria-pressed', pinned ? 'true' : 'false');
  }
  function render(){
    menu.innerHTML = '';
    pinBtn = null;
    if (dragTimer) { clearTimeout(dragTimer); dragTimer = null; }
    pinPress = false;
    // 小窗（宽度 < 600）只给“固定 / 返回”，大窗给四个动作。
    var acts = window.innerWidth < 600 ? [['pin',''],['back','←']]
      : [['refresh','⟳'],['mini','▣'],['min','—'],['close','✕']];
    acts.forEach(function(pair){
      var b = document.createElement('button');
      b.textContent = pair[1];
      var bs = b.style;
      bs.width='34px'; bs.height='34px'; bs.border='0'; bs.borderRadius='17px';
      bs.background='rgba(230,238,242,.94)'; bs.color='#124859'; bs.fontSize='15px';
      bs.lineHeight='1'; bs.cursor='pointer'; bs.padding='0';
      bs.boxShadow='0 1px 2px rgba(0,0,0,.2)';
      bs.display='flex'; bs.alignItems='center'; bs.justifyContent='center';
      if (pair[0] === 'pin') {
        b.onclick = function(ev){ if (ev) ev.preventDefault(); };
        b.addEventListener('pointerdown', function(ev){
          if (ev.button !== 0) return;
          ev.preventDefault();
          if (pinned) { pinPress = true; return; }
          pinPress = false;
          try { b.setPointerCapture(ev.pointerId); } catch (e) {}
          if (dragTimer) clearTimeout(dragTimer);
          dragTimer = setTimeout(function(){
            dragTimer = null;
            pinPress = false;
            location.href = 'http://lbchrome.localhost/act?x=drag';
          }, 320);
        });
        b.addEventListener('pointerup', function(ev){
          try { b.releasePointerCapture(ev.pointerId); } catch (e) {}
          var wasDrag = dragTimer == null && !pinPress;
          if (dragTimer) {
            clearTimeout(dragTimer);
            dragTimer = null;
          } else if (wasDrag) {
            return;
          }
          pinned = !pinned;
          applyPin();
          location.href = 'http://lbchrome.localhost/act?x=pin';
        });
        b.addEventListener('pointercancel', function(){
          if (dragTimer) { clearTimeout(dragTimer); dragTimer = null; }
          pinPress = false;
        });
        pinBtn = b;
        applyPin();
      } else {
        b.onclick = function(){
          location.href = 'http://lbchrome.localhost/act?x=' + pair[0];
        };
      }
      menu.appendChild(b);
    });
  }
  render();
  window.addEventListener('resize', render);
  // 靠近右边缘就展开；离开后延时收起，避免从竖线移向按钮的半途被收起。
  var hideTimer = null;
  function expand(){
    if (hideTimer) { clearTimeout(hideTimer); hideTimer = null; }
    menu.style.display = 'flex';
  }
  function collapse(){
    if (hideTimer) return;
    hideTimer = setTimeout(function () { menu.style.display = 'none'; hideTimer = null; }, 700);
  }
  document.addEventListener('mousemove', function (event) {
    if (event.clientX > window.innerWidth - 72) expand(); else collapse();
  }, true);
  // 拖动竖线上下移动控制条；位置记在本站 localStorage。
  rail.addEventListener('mousedown', function (event) {
    event.preventDefault();
    event.stopPropagation();
    var startY = event.clientY;
    var startTop = host.getBoundingClientRect().top;
    function onMove(ev) {
      var top = Math.max(8, Math.min(window.innerHeight - 52, startTop + (ev.clientY - startY)));
      host.style.top = top + 'px';
    }
    function onUp() {
      document.removeEventListener('mousemove', onMove, true);
      document.removeEventListener('mouseup', onUp, true);
      try { localStorage.setItem('__lb_chrome_top__', host.style.top); } catch (e) {}
    }
    document.addEventListener('mousemove', onMove, true);
    document.addEventListener('mouseup', onUp, true);
  });
  document.documentElement.appendChild(host);
 }
 if (document.readyState === 'loading') {
   document.addEventListener('DOMContentLoaded', inject);
   setTimeout(inject, 400);
 } else {
   inject();
 }
})();"#;
