# 任务：宿主沉浸式 Web 能力（Surface / 会话 / 书签 / 媒体）

> **类型**：feature
> **优先级**：P0（高，直接影响产品形态）
> **负责人**：AreaSongWcc
> **状态**：✅ 已结项（Surface/折叠书签/折叠后音频已完成；M3/M4 系统级后台音频转独立任务 [feature_media_background_audio](../../docs/tasks/feature_media_background_audio/index.md)）
> **开始时间**：2026-12-01
> **关联**：[feature_plugin_capabilities](../../docs/tasks/feature_plugin_capabilities/index.md)、[feature_js_plugin_engine](../../docs/tasks/feature_js_plugin_engine/index.md)

## 🎯 目标

让插件自绘网页获得“沉浸式”能力，并把前后台生命周期说清楚：

1. **Surface**：插件申请全屏呈现，覆盖整个应用界面。
2. **书签**：折叠后销毁页面，保留最小会话，右侧显示可拖动的圆角书签。
3. **媒体**：折叠期间支持后台音频，分平台实现（Android Media3 / Windows Rust）。
4. **停止**：关闭会话后无页面、无书签、无音频。

平台范围：**Android + Windows**。本轮不接 Docker、不接 Folia，用本地夹具验证。

## 📌 范围

| 在范围内 | 不在范围内 |
|---|---|
| Surface 契约、权限、双端覆盖层 | Docker / Folia 集成 |
| 会话状态与边缘书签（双端） | 跨设备同步与进度续接 |
| Android 后台音频（Media3） | 系统级跨应用悬浮窗 |
| Windows 后台音频（Rust） | 车载 / CarPlay / Android Auto |
| 独立窗口（桌面可选，决策门） | iOS / macOS / Linux |

## 🧭 架构分层

```text
Web 前端（双端共用）       全屏页面、歌词/可视化、书签 UI
        │ 现有 iframe 协议
宿主/壳                    Android：WebView + 沉浸模式 + 返回键
                          Windows：Tauri 窗口 + 全屏/置顶
        │
核心会话                  队列、当前项、进度、折叠状态
        │
平台媒体                   Android：Media3/ExoPlayer + MediaSessionService
                          Windows：Rust 音频引擎 + 系统媒体键
```

原则：**Web 负责好看，会话负责记得住，平台负责不停。**

## 📊 进度仪表盘

| 维度 | 状态 | 详情 |
|---|---|---|
| 整体进度 | ✅ 已完成 | Surface、折叠书签、折叠后音频（宿主 Web 播放器）已完成；系统级后台音频已转独立任务 |
| 当前阶段 | ✅ 已结项 | 按用户决定结束；M3/M4 由 [feature_media_background_audio](../../docs/tasks/feature_media_background_audio/index.md) 跟踪 |
| 当前文档 | [P_plan.md](./P_plan.md) | 里程碑、门槛与 DoD |

| 阶段 | 状态 | 文档 |
|---|---|---|
| R1 调研 | ✅ | [R1_research.md](./R1_research.md) |
| I 设计 | ✅ | [I_solutions.md](./I_solutions.md) |
| P 规划 | ✅ | [P_plan.md](./P_plan.md) |
| E 执行 | ✅ | M0–M2 与折叠后音频已完成；M3/M4 已转独立任务 |
| R2 验收 | ✅ | 按决定结项，缺口见关联任务 |

## 📋 子任务概览

| ID | 任务 | 状态 | 优先级 | 说明 |
|----|------|------|--------|------|
| M0 | 契约与权限 | ✅ | P0 | `permissions`、`surface.*`、`session.*`、`media.*`（已由 surface 扩展承接） |
| M1 | 全屏 Surface（双端） | ✅ | P0 | 共享覆盖层 + 平台全屏/沉浸（Android + Windows 均实测） |
| M2 | 会话与书签（双端） | ✅ | P0 | 折叠/恢复/停止、右侧书签、折叠后宿主音频 |
| M3 | Android 后台音频 | 📦 移交 | P1 | 见 [feature_media_background_audio](../../docs/tasks/feature_media_background_audio/index.md) |
| M4 | Windows 后台音频 | 📦 移交 | P1 | 见 [feature_media_background_audio](../../docs/tasks/feature_media_background_audio/index.md) |
| M5 | 回归与验收 | ✅ | P1 | 双端回归已在 surface 扩展完成；系统级音频由新任务验收 |
| M2.5 | 桌面独立窗口（可选） | 🔵 | P2 | 决策门：仅在内存/隔离不可接受时做 |

## 📝 关键决策

- **音频要做，但设门槛**：M2 验收后再启动 M3；Android 通过后再做 M4。Surface/书签不被音频拖住。
- **双端共用覆盖层**：Web 前端本来就是一端代码两端跑，全屏容器在 Web 层实现，壳只补沉浸模式与返回键。
- **书签由宿主渲染**：插件只报状态（播放中/处理中/空闲），不自己画。
- **折叠保留的是无头会话，不是隐藏 WebView**：页面销毁，插件运行时/媒体引擎保留。
- **独立窗口仅桌面**：Android 没有“应用内独立进程窗口”，用覆盖层；桌面窗口作为可选项。
- **权限显式声明**：`surface.fullscreen`、`session.background`、`media.background`，首次调用弹确认，可撤销。

## 🌐 外部网页入口（12-06，桌面端）

插件在 manifest 里写 `web.external`，沉浸页就直接铺那个网址。这一支**不挂 sandbox**：
页面是那个站点自己的 origin，登录态 / localStorage / Cookie 全归它，代价是宿主注入不进
引导脚本、也接不上桥（`window.lifeboard` 在外部页面里不存在）。

- **校验**（`package.rs::parse_web_external`）：只接受 http/https；主机限
  `localhost` / `127.0.0.1` / `10.*` / `172.16-31.*` / `192.168.*`；带用户名密码、
  `169.254.*`（云元数据端点）一律拒载。
- **优先级**：声明了就压过包内 `web/index.html`（显式声明优先），此时 `page.entry` 为空。
- **落点**：`DesktopWeb::page` 返回 `external` → `PluginFrame` 换成不沙箱 iframe
  （`allow="autoplay; fullscreen; encrypted-media; …"`）→ CSP `frame-src` / `child-src`
  放行 `http:` / `https:`。
- **卡片与详情页不内嵌**：只显示「在沉浸页打开」，避免把整站塞进一张卡。
- **尚未做**：外部页面的桥、公网域名、每插件独立存储目录。

## 🚨 风险与问题

| 风险 | 影响 | 预案 |
|---|---|---|
| 音频工作量最大 | 拖慢 Surface 交付 | 设门槛，M2 后才启动；先 Android 后 Windows |
| 两端音频引擎完全不同 | 契约漂移 | 先定 `media.*` 契约，再做实现 |
| 播放地址有时效 | 折叠后无法续播 | 会话保留插件解析器，按需续期 |
| Android 前台服务权限/ROM 限制 | 后台被系统杀 | 前台服务 + 通知；如实说明不保证 |
| 书签在应用后台不可见 | 用户找不到入口 | 应用内书签 + 通知/托盘双入口 |
| 独立窗口拿不到桥 | 页面不可用 | 决策门；按窗口白名单或主窗转发 |
| 全屏滥用 | 用户被困 | Esc/返回键/固定退出按钮，单实例 |

## 📈 变更日志（最近 15 条）

| 时间 | 操作 | 说明 |
|------|------|------|
| 12-06 | 🔄 范围变更 | 新增「插件提供外部网址 → 沉浸页不沙箱渲染」；原「不接 Folia」仍指不引入 Docker/不内置 Folia，改由插件侧自备地址。OBS 浏览器源无音频（`ObsWebSourceApp.tsx:24`、`zh-CN.ts:3447`），不可作为沉浸页来源 |
| 12-01 | 🔄 扩大范围 | 纳入 Android、折叠书签、后台音频；音频设门槛并分平台 |
| 12-01 | ✅ P 完成 | WBS、DoD、决策门与回滚 |
| 12-01 | ✅ I 完成 | 覆盖层/独立窗口对比，会话与媒体分层 |
| 12-01 | ✅ R1 完成 | 核实 M7、桥白名单、窗口授权、Android Web 壳 |
| 12-01 | 📝 创建任务 | 从全屏 Web/折叠会话讨论中拆出 |
