//! 仅实验构建启用：`surface.container.*` 的同窗实现。
//!
//! 页面是主窗口里的子视图；控制条不再用独立窗口，而是通过 `initialization_script`
//! 注入页面 DOM（与浏览器扩展的 content script 同思路），天然浮在页面内容之上。
use std::{cell::RefCell, rc::Rc, time::Duration};
use tauri::{webview::WebviewBuilder, window::WindowBuilder, AppHandle, Emitter, Manager, PhysicalPosition, PhysicalSize, Rect, WebviewUrl};
use windows::Win32::UI::Input::KeyboardAndMouse::ReleaseCapture;
use windows::{Win32::{Foundation::*, UI::{Shell::*, WindowsAndMessaging::*}}};
use crate::surface_network::BrowserSetup;

/// 页面子视图的固定 label（同一时刻只有一个沉浸页）。
const SURFACE_LABEL: &str = "surface-view";
const ID: usize = 0x4c42;
/// 小窗顶部留给拖动/控制条的高度（物理/逻辑同值，无边框窗口内偏移）。
const MINI_BAR_H: u32 = 44;

static CURRENT: std::sync::Mutex<Option<(String, String)>> = std::sync::Mutex::new(None);
static APP: std::sync::OnceLock<AppHandle> = std::sync::OnceLock::new();
static SURFACE_OPEN: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
/// 小窗固定态：置顶、不可移动、移出淡出、移入恢复。
static PINNED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
/// 当前嵌入视图实际使用的方案环境；None 表示沿用旧版共享环境。
static BROWSER_SETUP: std::sync::Mutex<Option<BrowserSetup>> = std::sync::Mutex::new(None);

/// 注入到页面的控制条：只创建自己的 DOM 节点，id 唯一，不注册全局事件、不改页面样式。
/// 点击通过 `http://lbchrome.localhost/act?x=<动作>` 交给宿主拦截，不影响页面自身路由。
const CHROME_SCRIPT: &str = r#"(function(){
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

pub fn register_sample(builder: tauri::Builder<tauri::Wry>) -> tauri::Builder<tauri::Wry> {
    builder
}

/// 构造沉浸页子视图；启动时用旧版共享环境，用户启用网络方案后按方案重建。
fn surface_builder(setup: Option<&BrowserSetup>) -> WebviewBuilder<tauri::Wry> {
    let blank = tauri::Url::parse("about:blank").expect("about:blank");
    let mut builder = WebviewBuilder::new(SURFACE_LABEL, WebviewUrl::External(blank))
        .initialization_script(CHROME_SCRIPT)
        .on_navigation(move |url| {
            if url.host_str() == Some("lbchrome.localhost") {
                if let Some(query) = url.query() {
                    for pair in query.split('&') {
                        if let Some(action) = pair.strip_prefix("x=") {
                            if let Some(app) = APP.get() { run_action(app, action); }
                        }
                    }
                }
                return false;
            }
            true
        })
        .on_page_load(|webview, event| {
            crate::log_line(&format!("M0 导航 {:?}", event.event()));
            // 兜底：页面加载完成后再注入一次（幂等，已有节点会直接返回）。
            if matches!(event.event(), tauri::webview::PageLoadEvent::Finished) {
                let _ = webview.eval(CHROME_SCRIPT);
            }
        });
    if let Some(setup) = setup {
        builder = builder.additional_browser_args(&setup.args);
        if let Some(dir) = &setup.data_dir {
            if let Err(error) = std::fs::create_dir_all(dir) {
                crate::log_error(&format!("M0 创建沉浸页数据目录失败：{error}"));
            }
            builder = builder.data_directory(dir.clone());
        }
    }
    builder
}

/// 关闭旧视图后等待 WebView2 环境释放再重建；同一数据目录换代理参数时
/// 立即重建会返回 0x8007139F，按固定短间隔重试直到旧进程退出。
fn recreate_surface(window: &tauri::Window, setup: Option<&BrowserSetup>) -> Result<tauri::Webview, String> {
    let deadline = std::time::Instant::now() + Duration::from_secs(20);
    let mut attempts = 0u32;
    loop {
        attempts += 1;
        if let Some(stale) = APP.get().and_then(|app| app.get_webview(SURFACE_LABEL)) {
            let _ = stale.close();
        }
        let size = window.inner_size().map_err(|error| error.to_string())?;
        match window.add_child(surface_builder(setup), PhysicalPosition::new(0, 0), size) {
            Ok(page) => {
                if attempts > 1 {
                    crate::log_line(&format!("M0 沉浸视图等待旧环境释放后重建，第 {attempts} 次成功"));
                }
                return Ok(page);
            }
            Err(error) => {
                let message = error.to_string();
                if !crate::surface_network::retryable_browser_start_error(&message) {
                    return Err(format!("重建沉浸视图失败：{message}"));
                }
                if std::time::Instant::now() >= deadline {
                    if let Some(stale) = APP.get().and_then(|app| app.get_webview(SURFACE_LABEL)) {
                        let _ = stale.close();
                    }
                    return Err(format!(
                        "重建沉浸视图失败：{message}（旧浏览器环境尚未释放，请稍后重新打开）"
                    ));
                }
                std::thread::sleep(Duration::from_millis(200));
            }
        }
    }
}

pub fn create_main_window(app: &tauri::App) -> tauri::Result<()> {
    let window = WindowBuilder::new(app, "main").title("LifeBoard · M0")
        .decorations(false).inner_size(1280.,800.).min_inner_size(960.,640.).build()?;
    let main = window.add_child(WebviewBuilder::new("main", WebviewUrl::App("index.html".into()))
        .data_directory(crate::main_data_dir()).additional_browser_args(crate::MAIN_BROWSER_ARGS),
        PhysicalPosition::new(0,0), window.inner_size()?)?;
    crate::disable_default_context_menu(&main);
    let surface = window.add_child(
        surface_builder(None),
        PhysicalPosition::new(0,0), window.inner_size()?)?;
    let _ = surface.hide();
    let hwnd = window.hwnd()?;
    let _ = APP.set(app.handle().clone());
    let mut probe = Probe { main, scale: 0., bounds: RECT::default() };
    unsafe {
        probe.layout(hwnd);
        let state = Rc::new(RefCell::new(probe));
        if !SetWindowSubclass(hwnd,Some(dispatch),ID,Rc::as_ptr(&state) as usize).as_bool() {
            return Err(tauri::Error::Anyhow(windows::core::Error::from_thread().into()));
        }
        let _ = Rc::into_raw(state);
    }
    Ok(())
}

struct Probe {
    main: tauri::Webview,
    scale: f64,
    bounds: RECT,
}

impl Probe {
    unsafe fn layout(&mut self, hwnd: HWND) {
        let mut area = RECT::default();
        if GetClientRect(hwnd,&mut area).is_err() || area.right < 1 || area.bottom < 1 { return; }
        self.scale = self.main.window().scale_factor().unwrap_or(1.);
        self.bounds = RECT{left:0,top:0,right:area.right,bottom:area.bottom};
        let full = Rect { position: PhysicalPosition::new(0,0).into(),
            size: PhysicalSize::new(area.right as u32,area.bottom as u32).into() };
        if let Err(e) = self.main.set_bounds(full) { crate::log_error(&format!("M0 主视图布局失败 {e}")); }
        if let Some(surface) = APP.get().and_then(|app| app.get_webview(SURFACE_LABEL)) {
            if let Err(e) = surface.set_bounds(full) { crate::log_error(&format!("M0 页面布局失败 {e}")); }
        }
    }
}

unsafe extern "system" fn dispatch(hwnd: HWND,msg:u32,wp:WPARAM,lp:LPARAM,id:usize,data:usize) -> LRESULT {
    let raw = data as *const RefCell<Probe>;
    if msg==WM_NCDESTROY {
        let _ = RemoveWindowSubclass(hwnd,Some(dispatch),id);
        drop(Rc::from_raw(raw));
        return DefSubclassProc(hwnd,msg,wp,lp);
    }
    if !matches!(msg,WM_SIZE|WM_DPICHANGED) {return DefSubclassProc(hwnd,msg,wp,lp);}
    Rc::increment_strong_count(raw);
    let state = Rc::from_raw(raw);
    let Ok(mut probe) = state.try_borrow_mut() else { return DefSubclassProc(hwnd,msg,wp,lp); };
    probe.layout(hwnd);
    drop(probe);
    DefSubclassProc(hwnd,msg,wp,lp)
}

// ---------------- `surface.container.*` 的同窗实现 ----------------

fn run_action(app: &AppHandle, action: &str) {
    let runner = app.clone();
    let action = action.to_string();
    let _ = runner.clone().run_on_main_thread(move || match action.as_str() {
        "refresh" => { if let Some(page) = runner.get_webview(SURFACE_LABEL) { let _ = page.reload(); } }
        "min" => { minimize(&runner); }
        "close" => { close(&runner); }
        "mini" => open_mini(&runner),
        "back" => back_to_main(&runner),
        "pin" => {
            let next = !PINNED.load(std::sync::atomic::Ordering::Relaxed);
            PINNED.store(next, std::sync::atomic::Ordering::Relaxed);
            crate::log_line(&format!("M0 固定={next}"));
        }
        "drag" => start_mini_drag(&runner),
        _ => {}
    });
}

/// 小窗返回主窗口：同一视图移回主窗，关闭小窗。
fn back_to_main(app: &AppHandle) {
    let Some(main) = app.get_window("main") else { return; };
    if let Some(page) = app.get_webview(SURFACE_LABEL) {
        match page.reparent(&main) {
            Ok(()) => crate::log_line("M0 小窗返回主窗"),
            Err(error) => crate::log_error(&format!("M0 小窗返回失败 {error}")),
        }
        let _ = page.set_bounds(full_bounds(app));
        let _ = page.show();
    }
    SURFACE_OPEN.store(true, std::sync::atomic::Ordering::Relaxed);
    if let Some(mini) = app.get_window("m0-mini") { let _ = mini.close(); }
}

fn full_bounds(app: &AppHandle) -> Rect {
    let size = app.get_window("main")
        .and_then(|window| window.inner_size().ok())
        .unwrap_or(PhysicalSize::new(1280, 672));
    Rect { position: PhysicalPosition::new(0,0).into(), size: size.into() }
}

fn remember(plugin_id: &str, session_id: &str) {
    if let Ok(mut current) = CURRENT.lock() {
        *current = Some((plugin_id.to_string(), session_id.to_string()));
    }
}

fn notify(app: &AppHandle, minimized: bool, snapshot: Option<String>) {
    let (plugin, session) = CURRENT.lock().ok()
        .and_then(|value| value.clone())
        .unwrap_or_default();
    let mut payload = serde_json::json!({
        "pluginId": plugin, "sessionId": session, "minimized": minimized,
    });
    if minimized {
        if let Some(image) = snapshot.filter(|value| !value.is_empty()) {
            payload["snapshot"] = serde_json::Value::String(image);
        }
    }
    let message = serde_json::json!({
        "event": if minimized { "surface.container.minimized" } else { "surface.container.closed" },
        "payload": payload,
    });
    if let Err(error) = app.emit_to(tauri::EventTarget::webview("main"), crate::commands::BRIDGE_EVENT, message) {
        crate::log_error(&format!("M0 容器事件发送失败：{error}"));
    }
}

/// 抓取沉浸页当前画面（需在后台线程调用，内部等待 WebView2 回调）。
fn capture_surface_snapshot(app: &AppHandle) -> Option<String> {
    let page = app.get_webview(SURFACE_LABEL)?;
    crate::surface_snapshot::capture_preview(
        |body| {
            page.with_webview(move |webview| {
                let core = unsafe { webview.controller().CoreWebView2() };
                if let Ok(core) = core {
                    body(&core);
                }
            })
        },
        Duration::from_millis(400),
    )
}

fn sanitize_url(raw: &str) -> Result<tauri::Url, String> {
    let url: tauri::Url = raw.trim().parse().map_err(|_| "沉浸页地址不合法".to_string())?;
    match url.scheme() {
        "http" | "https" => {}
        _ => return Err("沉浸页只支持 http/https".into()),
    }
    Ok(url)
}

/// 皮肤必须在首次导航前注册：WebView2 只对之后创建的文档执行注入脚本。
fn prepare_skin(app: &AppHandle, resolution_id: Option<&str>) {
    let Some(id) = resolution_id.map(str::trim).filter(|value| !value.is_empty()) else {
        return;
    };
    let registry = app
        .state::<crate::core_host::HostState>()
        .wait_ready(Duration::from_millis(500))
        .ok()
        .and_then(|core| core.plugin_registry());
    let value = crate::plugins::skin::prepare_for_window(app, SURFACE_LABEL, registry.as_deref(), id);
    let state = value
        .get("result")
        .and_then(|result| result.get("state"))
        .and_then(serde_json::Value::as_str)
        .unwrap_or("unknown");
    crate::log_line(&format!("M0 皮肤注入 state={state}"));
}

/// 让小窗里的页面跟随窗口尺寸：WebView2 子窗口铺满除顶部拖动条外的客户区。
fn sync_mini_page_bounds(app: &AppHandle) {
    let Some(window) = app.get_window("m0-mini") else { return; };
    let Some(page) = app.get_webview(SURFACE_LABEL) else { return; };
    let Ok(size) = window.inner_size() else { return; };
    let height = size.height.saturating_sub(MINI_BAR_H).max(1);
    if let Err(error) = page.set_bounds(Rect {
        position: PhysicalPosition::new(0, MINI_BAR_H as i32).into(),
        size: PhysicalSize::new(size.width, height).into(),
    }) {
        crate::log_error(&format!("M0 小窗同步页面 bounds 失败：{error}"));
    }
}

/// 长按小窗图钉后进入系统级拖窗循环（等价于拖标题栏）。
fn start_mini_drag(app: &AppHandle) {
    if PINNED.load(std::sync::atomic::Ordering::Relaxed) { return; }
    let Some(window) = app.get_window("m0-mini") else { return; };
    let Ok(hwnd) = window.hwnd() else { return; };
    unsafe {
        let _ = ReleaseCapture();
        SendMessageW(
            hwnd,
            WM_NCLBUTTONDOWN,
            Some(WPARAM(HTCAPTION as usize)),
            Some(LPARAM(0)),
        );
    }
}

/// 把页面子视图移到独立小窗（同一 WebView，页面状态不丢）。
fn open_mini(app: &AppHandle) {
    let app = app.clone();
    std::thread::spawn(move || {
        let snapshot = capture_surface_snapshot(&app);
        let runner = app.clone();
        let _ = runner.run_on_main_thread(move || open_mini_now(&app, snapshot));
    });
}

fn open_mini_now(app: &AppHandle, snapshot: Option<String>) {
    if app.get_window("m0-mini").is_some() { return; }
    let Some(page) = app.get_webview(SURFACE_LABEL) else { return; };
    let mini = WindowBuilder::new(app, "m0-mini").title("小窗").decorations(false)
        .always_on_top(true).focused(true).inner_size(360., 260.).position(820., 360.).build();
    let Ok(mini) = mini else { crate::log_error("M0 小窗创建失败"); return; };
    // 小窗尺寸变化时同步页面 bounds；Tauri 的 Resized 事件与下面的轮询互为兜底，
    // 避免用户拖拽调整小窗时 WebView2 停留旧宽度导致内容被裁剪。
    let resize_app = app.clone();
    mini.on_window_event(move |event| {
        if matches!(event, tauri::WindowEvent::Resized(_)) {
            sync_mini_page_bounds(&resize_app);
        }
    });
    // 固定态：小窗分层，移出淡出、移入恢复（仅在固定后生效）。
    let mini_hwnd = mini.hwnd().ok();
    if let Some(hwnd) = mini_hwnd {
        unsafe {
            let style = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
            SetWindowLongPtrW(hwnd, GWL_EXSTYLE, style | WS_EX_LAYERED.0 as isize);
            let _ = SetLayeredWindowAttributes(hwnd, COLORREF(0), 255, LWA_ALPHA);
        }
    }
    match page.reparent(&mini) {
        Ok(()) => crate::log_line("M0 reparent 到独立小窗"),
        Err(error) => crate::log_error(&format!("M0 reparent 到小窗失败 {error}")),
    }
    sync_mini_page_bounds(app);
    let Some(hwnd) = mini_hwnd else {
        let _ = mini.set_focus();
        notify(app, true, snapshot);
        return;
    };
    // 指针轮询同时负责固定态淡入淡出与窗口尺寸变化兜底（Resized 丢失也能重排页面）。
    let watch = app.clone();
    let raw = hwnd.0 as isize;
    std::thread::spawn(move || {
        let mut last_size = (0i32, 0i32);
        while watch.get_window("m0-mini").is_some() {
            let (mut point, mut rect, mut client) =
                (POINT::default(), RECT::default(), RECT::default());
            let target = HWND(raw as *mut _);
            unsafe {
                if GetCursorPos(&mut point).is_err() || GetWindowRect(target, &mut rect).is_err() { break; }
                let inside = point.x >= rect.left && point.x < rect.right
                    && point.y >= rect.top && point.y < rect.bottom;
                let alpha = if !PINNED.load(std::sync::atomic::Ordering::Relaxed) || inside { 255 } else { 0 };
                let _ = SetLayeredWindowAttributes(target, COLORREF(0), alpha, LWA_ALPHA);
                if GetClientRect(target, &mut client).is_ok() {
                    let size = (client.right - client.left, client.bottom - client.top);
                    if size != last_size {
                        last_size = size;
                        sync_mini_page_bounds(&watch);
                    }
                }
            }
            std::thread::sleep(Duration::from_millis(50));
        }
    });
    let _ = mini.set_focus();
    // 主窗口折叠成浮标：前端据此渲染 SurfaceBadge。
    notify(app, true, snapshot);
}

/// 打开或复用同窗页面子视图。
pub fn open(
    app: &AppHandle,
    raw_url: &str,
    plugin_id: &str,
    instance_id: &str,
    resolution_id: Option<&str>,
    _title: Option<&str>,
    session_id: &str,
) -> Result<serde_json::Value, String> {
    let url = sanitize_url(raw_url)?;
    remember(plugin_id, session_id);
    let setup = match crate::surface_network::browser_setup(app, plugin_id, instance_id) {
        Ok(setup) => setup,
        Err(error) => {
            if let Some(page) = app.get_webview(SURFACE_LABEL) {
                let _ = page.hide();
            }
            SURFACE_OPEN.store(false, std::sync::atomic::Ordering::Relaxed);
            return Err(error);
        }
    };
    // 所有沉浸页都按插件实例使用独立数据目录；未启用新方案时网络路线保持旧行为。
    let desired = Some(setup);
    let previous = BROWSER_SETUP
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .clone();
    let page_exists = app.get_webview(SURFACE_LABEL).is_some();
    let needs_rebuild = !page_exists
        || match &desired {
            Some(setup) => previous.as_ref() != Some(setup),
            None => previous.is_some(),
        };
    if needs_rebuild {
        if let Some(previous) = previous.as_ref() {
            let keep_proxy = desired
                .as_ref()
                .is_some_and(|next| previous.keeps_browser_proxy(next));
            if !keep_proxy {
                if let Some(next) = desired.as_ref() {
                    crate::surface_network::release_replaced_proxy(previous, next);
                } else {
                    crate::surface_network::release_browser_proxy(previous);
                }
            }
        }
        if let Some(old) = app.get_webview(SURFACE_LABEL) {
            crate::plugins::skin::retire_window(app, SURFACE_LABEL);
            if let Err(error) = old.close() {
                return Err(format!("关闭旧沉浸视图失败：{error}"));
            }
        }
        let window = app.get_window("main").ok_or("主窗口未就绪")?;
        let page = recreate_surface(&window, desired.as_ref())?;
        let _ = page.hide();
    }
    *BROWSER_SETUP
            .lock()
            .unwrap_or_else(|error| error.into_inner()) = desired;
    // 皮肤门：在导航前确定是否放行，失败也不能阻塞页面本身。
    prepare_skin(app, resolution_id);
    let Some(page) = app.get_webview(SURFACE_LABEL) else {
        return Err("沉浸视图未就绪".into());
    };
    // 从小窗回来：同一视图移回主窗口并销毁小窗。
    if page.window().label() != "main" {
        if let Some(main) = app.get_window("main") { let _ = page.reparent(&main); }
        if let Some(mini) = app.get_window("m0-mini") { let _ = mini.close(); }
        crate::log_line("M0 小窗返回主窗");
    }
    let _ = page.set_bounds(full_bounds(app));
    let _ = page.show();
    SURFACE_OPEN.store(true, std::sync::atomic::Ordering::Relaxed);
    if page.url().map(|current| current.as_str() != url.as_str()).unwrap_or(true) {
        page.navigate(url).map_err(|error| format!("沉浸页导航失败：{error}"))?;
    }
    Ok(serde_json::json!({ "accepted": true, "reused": true, "embedded": true, "sessionId": session_id }))
}

/// 折叠：先抓当前画面，再隐藏子视图并保留页面状态；前端据此渲染浮标。
pub fn minimize(app: &AppHandle) -> serde_json::Value {
    let app = app.clone();
    std::thread::spawn(move || {
        let snapshot = capture_surface_snapshot(&app);
        let runner = app.clone();
        let _ = runner.run_on_main_thread(move || {
            if let Some(page) = app.get_webview(SURFACE_LABEL) { let _ = page.hide(); }
            SURFACE_OPEN.store(false, std::sync::atomic::Ordering::Relaxed);
            notify(&app, true, snapshot);
            crate::log_line("M0 折叠沉浸视图");
        });
    });
    serde_json::json!({ "minimized": true })
}

/// 关闭：隐藏并回发关闭事件；同时释放本地代理与浏览器环境，避免端口与上游连接常驻。
/// 下次打开会按当前方案重建 WebView 与代理。
pub fn close(app: &AppHandle) -> serde_json::Value {
    if let Some(page) = app.get_webview(SURFACE_LABEL) { let _ = page.hide(); }
    SURFACE_OPEN.store(false, std::sync::atomic::Ordering::Relaxed);
    if let Some(mini) = app.get_window("m0-mini") { let _ = mini.close(); }
    notify(app, false, None);
    let previous = BROWSER_SETUP
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .take();
    if let Some(setup) = previous {
        crate::surface_network::release_browser_proxy(&setup);
    }
    crate::log_line("M0 关闭沉浸视图");
    serde_json::json!({ "closed": true })
}
