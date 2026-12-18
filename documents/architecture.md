# LifeBoard 架构总览

> 面向维护者的架构说明：讲清项目由哪些模块组成、各模块职责，以及**哪些能力双端共用、哪些是 Android / Windows 各自实现**。
> 具体协议契约见 [protocol/00-overview.md](./protocol/00-overview.md)、[插件编写指南.md](./插件编写指南.md)，样式契约见 [CSS-API.md](./CSS-API.md)。

## 一、总体架构

LifeBoard 目前运行在两个平台：**Android**（原生壳 + 系统 WebView）和 **Windows 桌面**（Tauri 2 + WebView2）。
整体是「**一份 Web 前端 + 一份跨平台内核 + 两端各自很薄的平台壳**」：

```text
┌──────────────────────────────────────────────────────────────────────┐
│  web/  React + Vite + TypeScript 前端（同一份 dist）                 │
│  页面 / 设置 / 插件 iframe 运行时 / 统一 bridge 调用                │
└───────────────┬──────────────────────────────────┬──────────────────┘
                │ 桥协议（方法名与 DTO 双端对齐）    │
      Android 宿主 │                                 │ Windows 宿主
┌───────────────▼───────────────┐   ┌───────────────▼──────────────────┐
│ app/ + shared/ (Kotlin/Android)│   │ src-tauri/ (Rust + Tauri 2)      │
│ WebShellActivity 资源与桥     │   │ commands.rs 桥分流 / 桌面窗口    │
│ ApplicationBridge / Kotlin 回退│   │ core_host.rs 直接调用 Rust 核心  │
│ PluginManager + Kotlin 插件运行时│  │ plugins/ Rust 插件宿主           │
│ UniFFI → liblifeboard_core.so │   │ 同进程 crate 链接 lifeboard-core │
└───────────────┬───────────────┘   └───────────────┬──────────────────┘
                │ UniFFI / JNI                      │ 同进程 Rust 调用
┌───────────────▼──────────────────────────────────▼──────────────────┐
│  rust/lifeboard-core  Rust 业务核心：DB / 业务服务 / 桥分发 /        │
│                       调度 / 同步合并 / 插件能力契约 / 网络方案      │
│  rust/fluxdo-net      网络底座：DoH / ECH / 浏览器指纹 / 本地 MITM   │
│  js-engine            QuickJS C 桥（Android JNI / 桌面 DLL）         │
└──────────────────────────────────────────────────────────────────────┘
```

核心原则：

1. **UI 只写一份**：`web/` 的构建产物 `web/dist` 同时给 Android（打包进 APK assets，由 `WebShellActivity` 本地回环提供）和 Windows（Tauri `frontendDist`）。
2. **业务与网络核心优先放 Rust**：数据库、业务服务、桥分发、DoH/ECH、证书签发与校验都在 `rust/lifeboard-core` 与 `rust/fluxdo-net`，由 Android 经 UniFFI、Windows 同进程直接链接复用。
3. **平台壳只做系统能力适配**：WebView 容器、代理设置、系统证书库、通知、存储、凭据加密、同步传输等无法跨平台的部分，各自实现薄层。
4. **契约单向收敛**：桥方法清单、插件 `ctx.*` 能力名单、插件 manifest/协议、样式令牌都有明确的单一事实源，避免双端漂移。

## 二、顶层模块清单

| 模块 | 技术栈 | 职责 | 共用/分端 |
|---|---|---|---|
| `web/` | React 18 + Vite + TypeScript | 全部界面、设置页、插件 iframe 运行时、统一 bridge 封装、surface 状态机 | **双端共用**（产物同一份） |
| `rust/lifeboard-core` | Rust + UniFFI | 业务核心：SQLite、服务层、桥分发、调度、同步合并、插件能力/包校验、网络方案编排、平台 trait | **双端共用** |
| `rust/fluxdo-net` | Rust（移植自 FluxDO，GPL-3.0） | 网络底座：DoH、ECH、浏览器指纹、代理、本地 MITM 监听、证书签发/校验 | **双端共用** |
| `js-engine/` | Kotlin Multiplatform + QuickJS C | 内嵌 JS 引擎与宿主函数分发桥；Android 走 JNI，桌面走 DLL/JNA | C 源码**共用**，运行宿主分端 |
| `plugin-api/` | Kotlin Multiplatform（零依赖） | 宿主与插件共享契约：`SourcePlugin`、`PluginContext`、`PluginUi`、错误模型等 | **双端契约共用** |
| `core/` | Kotlin Multiplatform | 领域模型、数据源契约、调度规则、工具函数；被 `shared` 复用 | **双端共用** |
| `shared/` | Kotlin Multiplatform | 共享业务层：SQLDelight、Repository、平台接口、桥实现、JS 插件 Kotlin 运行时、共享插件网页后端 | **主要由 Android 运行**；desktop 目标用于跨端编译/测试 |
| `app/` | Kotlin + Android SDK | Android 壳：`WebShellActivity`、沉浸页 Activity、UniFFI 胶水、Android 平台能力实现、server 侧服务 | **Android 专有** |
| `src-tauri/` | Rust + Tauri 2 | Windows 壳：窗口、桥分流、同进程核心宿主、Rust 插件宿主、桌面平台能力、同步传输、皮肤 | **Windows 专有** |
| `js-plugins/` | TypeScript → `.jsplugin` | JS 插件源码、类型声明与构建产物（linuxdo 等） | 插件自身共用，按端能力运行 |
| `scripts/` | PowerShell | 构建与打包：Rust Android 交叉编译、桌面 Tauri 构建、插件打包、分发目录 | 构建脚本 |
| `external/` | 参考仓库 | 移植/借鉴来源（fluxdo、linuxdo-android 等），不参与构建 | 仅参考 |

Gradle 只包含五个模块：`:app`、`:core`、`:shared`、`:js-engine`、`:plugin-api`（见 `settings.gradle.kts`）。

## 三、分层与各模块架构

### 3.1 Web 前端（`web/`）

- 入口：`web/src/main.tsx` → `App.tsx`；构建命令 `npm run build`（CSS API 校验 → `tsc -b` → `vite build`）。
- 桥接层：`web/src/bridge/index.ts` + `types.ts`，所有宿主调用统一经 `bridge.call(method, params)`；Android 走 `window.lifeboardNative` 注入，Windows 走 Tauri `invoke`。
- 沉浸页/surface 状态机：`web/src/store/surface.ts`、`web/src/surface/*`（`container.ts`、`nativeSite.ts`、`platform.ts`）；前端只决定「打开哪个地址、用什么参数」，实际 WebView 由平台壳创建。
- 插件页面运行时：`web/src/plugin-iframe/*`，Android 经 `http://lbplugin.localhost` 注入，Windows 经 `lbplugin` 自定义协议注入。
- 平台差异通过能力快照显隐入口：Android `AndroidCapabilities`，Windows `shell_capabilities`。

**要点**：前端是双端共用代码，不直接判断操作系统做业务分支；能力差异由宿主快照和 `hasAndroidShell()/hasDesktopShell()` 这类薄判断驱动。

### 3.2 桥协议（双端契约）

一次桥调用在三处保持同构：

| 位置 | 作用 |
|---|---|
| `web/src/bridge/types.ts` | 前端方法名与参数/返回值 DTO |
| `shared/src/jvmMain/kotlin/com/lifeboard/shared/bridge/BridgeContract.kt` | Kotlin 侧方法清单与契约 |
| `rust/lifeboard-core/src/bridge/methods.rs` | Rust 侧 `BRIDGE_METHODS` 与分发器 |

- **Android**：`WebShellActivity` 的 `@JavascriptInterface` `JsBridge` 先处理壳内方法（`system.*`、`surface.container.*`、`surface.cert.*` 等），`plugin.proxy.*` 与 `KOTLIN_FALLBACK_METHODS` 交 Kotlin `ApplicationBridge`，其余经 `RustCoreRuntime.call()` → UniFFI `CoreHandle::bridge_call`。
- **Windows**：`src-tauri/src/commands.rs` 的 `bridge_call` 先分流 `surface.container.*`、`surface.cert.*`、`shell.*`、`network.diagnose` 等壳方法，其余交 `core_host.rs::CoreHost::call` 进入同一套 `lifeboard_core::bridge::Dispatcher`。

### 3.3 `rust/lifeboard-core` 与 `rust/fluxdo-net`

**`lifeboard-core`** 是真正跨端的业务核心：

- `db/`：SQLite 建表/迁移与单写者约束；
- `services/`：业务域服务（metric、dashboard、task、rule、remind、trend、settings、plugin、workflow、sync 等）；
- `bridge/`：方法注册、统一 `{ok, result | error}` 信封、跨端方法分发；
- `platform/`：平台能力 trait（`SettingsStore`、`SecretCodec`、`FilePicker`、`PluginHost`/`PluginInvoker` 等），由各端注入；
- `plugins/`：插件能力名单（`capabilities.rs`，两份加载器共用）、Rust 侧插件运行时与包校验、ECH 方案编排（`ech.rs`）；
- `proxy/`、`scheduler/` 等基础设施。

**`fluxdo-net`** 是网络底座：

- `core.rs` 启动网络核心并持有配置（DoH、ECH 策略、`webview_mitm`、CA）；
- `dns.rs` / `egress.rs` / `client.rs`：DoH 解析、ECH 注入、按浏览器指纹出站；
- `listener.rs` + `mirror.rs`：本地 MITM 回环代理，按上游证书镜像动态签发叶子证书；
- `cert.rs`：每设备 CA 生成与校验、`verify_webview_leaf`（只信任当前核心 CA，校验收据链、用途、有效期、SAN 主机名）。

**双端接入差异**：

| | Android | Windows |
|---|---|---|
| 链接方式 | 交叉编译 `liblifeboard_core.so`，Gradle 打包，Kotlin 经 UniFFI 调用 | `src-tauri/Cargo.toml` 同进程 path 依赖，直接调用 |
| 平台实现 | Kotlin 实现 `Host*` 回调（设置、文件选择、插件调用、采集等）再注入 | Rust 实现 `SettingsStore`（注册表）、`SecretCodec`（DPAPI）、文件选择框、插件宿主等 |
| 产物 | `build/rust-jni/<abi>/liblifeboard_core.so` + `libc++_shared.so`（16KB page size 对齐） | 链接进 `lifeboard-shell.exe` |

### 3.4 `shared/`、`core/`、`plugin-api/`、`js-engine/`

- **`plugin-api/`**：只有 `commonMain` 且零依赖，定义 `SourcePlugin`、`PluginContext`、`PluginUi`、`PluginNode`、`PluginError` 等对外契约；插件包与宿主都按这份契约编写。
- **`core/`**：KMP 双目标（`androidTarget` + `jvm("desktop")`），`commonMain` 放模型、数据源引用、调度规则、日期工具；`shared` 通过 `api(project(":core"))` 复用。
- **`shared/`**：多源集结构（`commonMain` / `jvmMain` / `androidMain` / `desktopMain`）：
  - `commonMain`：SQLDelight `.sq`、Repository/Service、平台接口（`SettingsStore`、`Notifier`、`PluginHost` 等）、Dashboard/Panel 模型；
  - `jvmMain`（Android 与 desktop 的中间层）：`ApplicationBridge`/`BridgeContract`、JS 插件 Kotlin 运行时（`JsPluginRuntime`、`JsHostFunctions`、`JsHttpBridge`、`JsWebSocketBridge`、`JsCryptoBridge`、`PluginEch.kt`）、插件网页后端 `SharedPluginWebBackend`、本地代理 `PluginProxyServer`、会话同步；
  - `androidMain` / `desktopMain`：数据库驱动、插件文件系统、JSON 实现差异。
  - 目前 **Android 运行 `shared` 的 Kotlin 业务/桥/插件运行时**；Windows 桌面运行路径以 Rust 核心为主，`shared` 的 desktop 目标主要承担跨端编译与单测基准（`desktopTest`）。
- **`js-engine/`**：同一套 QuickJS C 源码（`src/main/cpp/quickjs`）与 `JsRuntime`/`HostFunctionDispatcher` 抽象；Android 经 JNI（`jni_bridge.cpp`），Windows 经 `lifeboard-js.dll` / JNA。双端加载同一份 JS 引擎，但宿主能力的具体注入由各自平台的插件宿主完成。

### 3.5 插件体系

插件是 `.jsplugin` 包（根目录 `manifest.json` + 入口脚本等），关键约定：

- 包格式、`requires` 能力协商、`ctx.*` 能力清单集中在 `documents/protocol/*`、`rust/lifeboard-core/src/plugins/capabilities.rs`、`plugin-api`、`js-plugins/types/*.d.ts`。
- **Android 插件运行时**：Kotlin `PluginManager` + `JsPluginRuntime`（单线程持有 QuickJS）+ `JsHostFunctions` 实现 `ctx.*`；通过 `HostPluginHost`/`HostPluginInvoker` 回调接入 Rust 核心。
- **Windows 插件宿主**：`src-tauri/src/plugins/`（`worker.rs` 每插件一线程持有运行时，`context.rs` 实现 `CtxBackend`，`http.rs`/`ws.rs`、`repository.rs`、`invoker.rs`、`web.rs`、`widgets.rs`、`protocol.rs`）加载同一份 `lifeboard-js.dll`。
- **插件网页**：双端共用 `web/src/plugin-iframe/*`；Android 由 `PluginWebAssets.kt` 在本地回环域名下提供，Windows 注册 `lbplugin` 协议（`plugins/protocol.rs`）。
- **插件网络方案（DoH / ECH）**：
  - 共用的协议与证书逻辑在 `fluxdo-net` 与 `lifeboard-core/src/plugins/ech.rs`；
  - Android 普通插件 HTTP 走 `SharedPluginWebBackend`（OkHttp/Cookie/白名单），ECH 经 `PluginEch.kt` → `AndroidEchTransport` → UniFFI `ech_http_send/ech_resolve_host/ech_proxy_*`；
  - Windows 普通插件 HTTP 走 `src-tauri/src/plugins/http.rs` + `http_doh.rs` + `http_profile.rs`，ECH 走 `plugins/ech_net.rs` → `fluxdo-net`。

### 3.6 沉浸页 / 外站页面（surface）

前端共用 `web/src/store/surface.ts` + `web/src/surface/*`，通过桥方法 `surface.container.*` 请求宿主打开页面；两端容器各自实现：

| | Android | Windows |
|---|---|---|
| 包内页 | `SiteSurfaceActivity`（主进程） | Tauri `surface` 窗口 / `surface_window.rs` |
| 外站页 | `RemoteSiteSurfaceActivity`（独立 `:surface` 进程，支持 WebView Profile + 代理） | 独立 `surface_window.rs` 窗口 |
| 代理设置 | `androidx.webkit.ProxyController`（`RemoteSiteSurfaceActivity`） | WebView2 启动参数 `--proxy-server`（`surface_network.rs`） |
| 最小化 / 关闭 | 最小化保留 Activity 与 WebView、返回主任务（同 URL `onNewIntent` 不重载）；关闭才销毁并停代理 | 最小化隐藏窗口并复用；关闭时销毁窗口并释放代理 |
| ECH 本地 MITM | `AndroidSurfaceEch` 调 UniFFI `ech_proxy_start/stop`，每设备 CA 存放在应用私有目录 | `surface_ech_proxy.rs` 复用 `fluxdo_net::listener`，每设备 CA 私钥用 DPAPI 加密（`surface_ca.rs`） |
| WebView 信任本地 CA | **WebView 证书错误回调校验**：`SiteSurfaceActivity.WebViewClient.onReceivedSslError` → `RemoteSiteSurfaceActivity.allowLocalEchCertificate` → UniFFI `ech_proxy_verify_webview_leaf`，仅当 ECH 代理运行且叶子证书由本机 CA 签发、主机名匹配才 `proceed()`，**无需安装系统 CA** | **安装到当前用户根证书存储**：`certutil -user -addstore Root`（系统安全警告由用户确认），WebView2 依赖系统信任库 |
| 皮肤 | `AndroidSkinInjector` / `SurfaceSkinRuntime` | `src-tauri/src/plugins/skin/*` |

沉浸页生命周期事件：Android 容器在页面加载/刷新完成、最小化、用户请求关闭时分别向主进程转发 `surface.container.loaded` / `minimized` / `closeRequested`（主进程静态监听 → `BridgeEventBus` → 前端 `SurfaceHost`）。前端通过保留动作 `surface-lifecycle`（value 为 `loaded` / `minimized` / `closing`）回调当前插件，让插件在用户进入/刷新页面、最小化、退出前同步数据；插件未处理时返回 noop，不影响页面行为。

### 3.7 平台能力、存储与同步

- **设置**：语义接口在 Rust/Kotlin 两侧对齐；Android 用 SharedPreferences（`AndroidSettingsStore.kt`，经 `HostSettings` 注入 Rust），Windows 用注册表（`src-tauri/src/platform/prefs.rs`，`HKCU\Software\JavaSoft\Prefs\com.lifeboard\desktop`）。
- **凭据**：编排在 `shared/repository/CredentialVault.kt` 与 Rust `SecretCodec` trait；Android 用 Android Keystore（`AndroidKeystoreCodec.kt`），Windows 用 DPAPI（`platform/secret.rs`），桌面 CA 私钥也走 DPAPI。
- **数据库**：Rust `lifeboard-core/db` 是实际运行库（Android 与 Windows 共用）；`shared` 中保留的 SQLDelight 编译产物与 `DatabaseDriverFactory.*` 服务共享逻辑与测试。
- **同步**：合并/快照/同步包核心在 `lifeboard-core/src/services/sync/*`；传输层分端——Android `app/sync/AndroidSyncService.kt` + OkHttp，Windows `src-tauri/src/sync/*`（WebDAV/Cloudflare）。
- **系统能力**：Android 侧 `app/src/main/java/com/lifeboard/server/platform/Android*`（通知、Media3 前台服务、无障碍/读屏/采集、应用目录等）；Windows 侧以 Rust trait + `src-tauri/src/platform` / `src-tauri/src/media` 实现（SMTC 等），部分移动端能力在桌面明确不支持。
- **采集/规则/工作流等**：业务契约在 `shared`/`core` 的 commonMain，实际 Android 能力实现位于 `app/`；Windows 端按需提供子集，并由能力快照告知前端。

## 四、「共用 / 分平台」速查表

| 能力 | 共用（一份代码） | Android 专有 | Windows 专有 |
|---|---|---|---|
| UI 与交互 | `web/` 全部页面与 `web/dist`、`web/src/surface/*`、`plugin-iframe` | `WebShellActivity` 资源拦截、`AndroidCapabilities`、下拉顶栏 | Tauri 壳、窗口/CSP 配置、`shell_capabilities` |
| 桥协议 | 方法名/DTO 三处契约（`types.ts`、`BridgeContract.kt`、`bridge/methods.rs`） | `JsBridge` + `ApplicationBridge` + Kotlin 回退 | `commands.rs` 分流 + `core_host.rs` |
| 核心业务/DB | `rust/lifeboard-core`（DB、服务、调度、同步合并） | UniFFI 调用 `.so`，Kotlin `Host*` 注入 | 同进程链接，Rust 实现平台 trait |
| 网络/DoH/ECH 协议 | `rust/fluxdo-net`、`plugins/ech.rs` | `SharedPluginWebBackend`、`PluginEch`、`AndroidSurfaceEch` | `plugins/http*.rs`、`ech_net.rs`、`surface_ech_proxy.rs` |
| WebView 信任每设备 CA | `fluxdo-net::cert::verify_webview_leaf` | `onReceivedSslError` + UniFFI 校验（无需系统 CA） | `certutil -user -addstore Root`（当前方案） |
| 沉浸页容器 | 前端 `surface` 状态机、`surface.container.*` 协议 | `SiteSurfaceActivity`、`RemoteSiteSurfaceActivity`、`AndroidSkinInjector` | `surface_window.rs`、`surface_network.rs`、`plugins/skin/*` |
| 插件模型/契约 | `.jsplugin` 格式、`capabilities.rs`、`plugin-api`、`js-plugins/types`、`web/src/plugin-iframe` | Kotlin `PluginManager` + `JsPluginRuntime` 装配 | `src-tauri/src/plugins/*` Rust 宿主 |
| JS 引擎 | `js-engine` QuickJS C 源码、`JsRuntime` 抽象 | JNI `jni_bridge.cpp` | `lifeboard-js.dll` / JNA |
| 设置存储 | 接口语义、`SettingsStore` | `AndroidSettingsStore`（SharedPreferences） | `platform/prefs.rs`（注册表） |
| 凭据加密 | `CredentialVault` 编排、`SecretCodec` 接口 | `AndroidKeystoreCodec` | `platform/secret.rs`（DPAPI） |
| 同步传输 | `services/sync/*` 合并核心、UniFFI `sync_*` | `app/sync/AndroidSyncService` + OkHttp | `src-tauri/src/sync/*` |
| 通知/媒体/系统 | `Notifier` 等接口 | Media3 前台服务、通知监听、无障碍、采集等 | SMTC `media/mod.rs`、系统能力子集 |

## 五、构建与产物路径

| 目标 | 命令/脚本 | 关键产物 |
|---|---|---|
| Android 核心 | `scripts/build-rust-android.ps1 -Abis arm64-v8a`（交叉编译 Rust + 生成 UniFFI Kotlin 绑定） | `build/rust-jni/<abi>/liblifeboard_core.so`、`libc++_shared.so`；`app/src/uniffi/java/`（生成物入库） |
| Web 前端 | `cd web && npm run build` | `web/dist/`，由 `app/build.gradle.kts` 的 `copyWebDistToAssets` 拷入 APK，或由 Tauri `frontendDist` 使用 |
| Android APK | `.\gradlew.bat :app:assembleDebug` | `app/build/outputs/apk/debug/app-debug.apk` |
| Windows 桌面 | `run.bat` / `scripts\build-desktop-tauri.ps1` | `build/tauri-target/`、Tauri 桌面程序 |
| 分发打包 | `scripts/package-dist.ps1`、`scripts/pack-plugin.ps1` | `dist/` 下 APK + 插件包 |

> 约束：构建产物集中到固定目录并忽略；`external/` 仅作参考不参与构建；改插件适配时优先改插件而非宿主（见 `AGENTS.md`）。

## 六、关键单一事实源（改代码前先找这里）

| 主题 | 事实源 |
|---|---|
| 桥方法清单与 DTO | `web/src/bridge/types.ts`、`shared/src/jvmMain/kotlin/com/lifeboard/shared/bridge/BridgeContract.kt`、`rust/lifeboard-core/src/bridge/methods.rs` |
| 插件能力名与校验 | `rust/lifeboard-core/src/plugins/capabilities.rs`、`plugin-api`、`js-plugins/types/*.d.ts` |
| 插件协议规范 | `documents/protocol/*`、`documents/插件编写指南.md` |
| CSS 稳定契约 | `documents/CSS-API.md` |
| 网络方案/证书 | `rust/lifeboard-core/src/plugins/ech.rs`、`rust/fluxdo-net/src/cert.rs`、`rust/fluxdo-net/src/listener.rs` |
| 平台启动与测试约定 | `AGENTS.md`、`.trae/rules/编码规范.md` |
