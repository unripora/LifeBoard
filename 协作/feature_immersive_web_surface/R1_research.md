# R1 调研：宿主沉浸式 Web 能力

## 结论

现有 M7 已经具备“插件自绘网页 + 白名单桥 + 沙箱隔离”，缺的是**全屏呈现、折叠会话、书签指示、后台媒体**四件事。前端是一份代码两端跑，所以 Surface/书签可以双端共用；音频必须分平台实现。

## 现有能力

### 网页与桥

| 事实 | 位置 |
|---|---|
| 插件网页接口：返回整页 HTML 与受控 `fetch` | [PluginWebBackend.kt](file:///d:/anz/project/LifeBoard/shared/src/commonMain/kotlin/com/lifeboard/shared/platform/PluginWebBackend.kt#L18-L50) |
| 桌面从插件包读 `web/index.html` 或 `index.html` | [web.rs](file:///d:/anz/project/LifeBoard/src-tauri/src/plugins/web.rs#L28-L40) |
| iframe 容器：`sandbox="allow-scripts"`、`srcDoc`、高度收放 | [PluginFrame.tsx](file:///d:/anz/project/LifeBoard/web/src/plugin-iframe/PluginFrame.tsx#L28-L150) |
| iframe 只能调 3 个白名单方法 | [protocol.ts](file:///d:/anz/project/LifeBoard/web/src/plugin-iframe/protocol.ts#L17-L27) |
| 注入 `window.lifeboard.call/on/resize/proxy` | [runtime.ts](file:///d:/anz/project/LifeBoard/web/src/plugin-iframe/runtime.ts#L15-L115) |

### 桌面壳

| 事实 | 位置 |
|---|---|
| `bridge_call` 只允许主窗口，拒绝 `shell.*` / `core.*` | [commands.rs](file:///d:/anz/project/LifeBoard/src-tauri/src/commands.rs#L18-L54) |
| 主窗口独立 WebView2 数据目录与内存参数 | [main.rs](file:///d:/anz/project/LifeBoard/src-tauri/src/main.rs#L206-L238) |
| 窗口隐藏可把 WebView2 内存档位降到 LOW | [main.rs](file:///d:/anz/project/LifeBoard/src-tauri/src/main.rs#L172-L201) |
| 前端单入口、`base: './'`、端口 5173 | [vite.config.ts](file:///d:/anz/project/LifeBoard/web/vite.config.ts#L17-L41) |

### Android 壳

| 事实 | 位置 |
|---|---|
| 单个 `WebView` 承载全部界面，资源走 `https://appassets.lifeboard.local`（安全上下文） | [WebShellActivity.kt](file:///d:/anz/project/LifeBoard/app/src/main/java/com/lifeboard/app/WebShellActivity.kt#L49-L68) |
| 主页面令牌 + `BridgeAccessGuard`，插件 iframe 拿不到桥 | [WebShellActivity.kt](file:///d:/anz/project/LifeBoard/app/src/main/java/com/lifeboard/app/WebShellActivity.kt#L110-L121) |
| 已有 `OnBackPressedCallback` 挂点 | [WebShellActivity.kt](file:///d:/anz/project/LifeBoard/app/src/main/java/com/lifeboard/app/WebShellActivity.kt#L19-L24) |
| 通知权限、插件通知点击直达已接入 | [WebShellActivity.kt](file:///d:/anz/project/LifeBoard/app/src/main/java/com/lifeboard/app/WebShellActivity.kt#L130-L172) |

### 插件契约

| 事实 | 位置 |
|---|---|
| manifest 支持 `requires`（宿主能力校验）与 `httpAllowlist` | [JsPluginManifest.kt](file:///d:/anz/project/LifeBoard/shared/src/jvmMain/kotlin/com/lifeboard/shared/plugin/js/JsPluginManifest.kt#L70-L84) |
| manifest 支持 `lifecycle`（onDemand / sessionScoped / resident） | [JsPluginManifest.kt](file:///d:/anz/project/LifeBoard/shared/src/jvmMain/kotlin/com/lifeboard/shared/plugin/js/JsPluginManifest.kt#L49-L69) |

### 媒体现状

| 事实 | 位置 |
|---|---|
| `AudioNode` 存在，但渲染是占位 | [PluginNodeRenderer.kt](file:///d:/anz/project/LifeBoard/shared/src/jvmMain/kotlin/com/lifeboard/shared/ui/plugin/detail/PluginNodeRenderer.kt#L148) |
| 插件 API 明确写“audio / video 本期降级为占位” | [JsPluginApi.kt](file:///d:/anz/project/LifeBoard/shared/src/jvmMain/kotlin/com/lifeboard/shared/plugin/js/JsPluginApi.kt#L142) |
| Android 只有强提醒用 `MediaPlayer` + `AudioFocus` | [StrongRemindService.kt](file:///d:/anz/project/LifeBoard/app/src/main/java/com/lifeboard/server/remind/StrongRemindService.kt) |
| 没有 Media3/ExoPlayer，也没有 Rust 音频栈 | 依赖表已核对 |

## 关键约束

1. **iframe 不透明 origin**：不能读宿主 DOM/localStorage/cookie；页面资源由宿主内联。
2. **桥只有一个出口**：`window.lifeboard.call`，白名单在 `protocol.ts`。
3. **桌面独立窗口拿不到桥**：`ensure_main` 写死 `main`；要开窗口必须新增授权策略。
4. **前端单入口**：独立窗口需要 `surface.html`，否则会启动整套 App。
5. **Android 只有单 WebView**：没有应用内“独立进程窗口”，折叠态只能销毁 iframe/页面，不能靠第二个窗口。
6. **音频零基础**：两端都要从零接；Android 有成熟 Media3，Windows 需要自建 Rust 音频栈或找替代。
7. **安全边界**：Android 的 `BridgeAccessGuard` 与桌面 `ensure_main` 都是刻意收紧的，折叠/恢复不能绕过。

## 可复用能力

- 插件生命周期：`onDemand` / `sessionScoped` / `resident`，可直接作为会话准入依据。
- `plugin.web.page`：已能拿到整页 HTML。
- `PluginFrame`：已处理消息通道、超时、事件转发。
- WebView2 内存档位 API：可用于“折叠后降档”。
- Android 前台服务与通知链路：强提醒已跑通，可参考。

## 未决问题

| # | 问题 | 选项 |
|---|---|---|
| 1 | 权限字段 | 新增 `permissions`：`surface.fullscreen` / `session.background` / `media.background` |
| 2 | 桌面独立窗口 | 按窗口白名单 / 主窗转发 / 不做（覆盖层优先） |
| 3 | 折叠保留什么 | 插件运行时（QuickJS）或媒体引擎；销毁 WebView |
| 4 | 音频存放 | Android 放 Kotlin/Media3；Windows 放 Rust Core |
| 5 | 内存口径 | Android PSS；Windows 私有工作集；关闭后回落基线 ±30MB |
