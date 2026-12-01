# I 设计：双端沉浸式 Web 的载体、会话与媒体

## 一、Surface 载体

| | A. 应用内全屏覆盖层 | B. 桌面独立 WebviewWindow | C. 本地 origin + 独立窗口 |
|---|---|---|---|
| 平台 | Android + Windows | 仅 Windows | 仅桌面 |
| 隔离 | 同进程；iframe 仍不透明 | 独立渲染进程 | 独立 origin |
| 内存回收 | 销毁 iframe 释放插件文档 | 关闭窗口回收进程 | 同 B |
| 桥 | 直接复用 M7 | 需窗口授权或主窗转发 | 本地 token |
| 改造量 | 小 | 中 | 中高 |
| 结论 | **双端默认** | 桌面可选（决策门） | 本期不做 |

**推荐**：双端都用 A。前端一份代码两端跑，覆盖层是 Web 层的，壳只补“沉浸模式”：

- Windows：窗口全屏/去边框、Esc。
- Android：隐藏系统栏、返回键退出。
- 独立窗口只在“内存或隔离不可接受”时做，且仅桌面。

## 二、会话与书签

### 状态机

```text
closed ──enter──▶ foreground ──collapse──▶ collapsed ──stop──▶ closed
                        ▲                      │
                        └────── restore ───────┘
```

- `foreground`：全屏页面存在。
- `collapsed`：页面销毁，会话保留，书签可见。
- `closed`：无页面、无会话、无书签。

### 会话保留什么

| 折叠时 | 保留 | 不保留 |
|---|---|---|
| 无媒体任务 | 插件无头运行时（QuickJS）+ 会话状态 | WebView / iframe |
| 有媒体任务 | 上述 + 平台媒体引擎 | WebView / iframe |

**不要保留隐藏 WebView**：那会把内存目标打回去。

### 书签

- 宿主渲染，右侧竖条、圆角、可上下拖动，位置持久化。
- 点击恢复；长按/右键停止；状态用文字/图标（播放中、处理中、空闲），不只靠颜色。
- 应用在前台：应用内书签。
- 应用在后台：Android 用前台服务通知；Windows 用托盘。应用内书签不假装能跨应用常驻。

## 三、媒体能力

### 契约

```text
media.open({ tracks, metadata })
media.play / pause / seek / next / close
event: trackChanged / position / ended / error

插件实现：resolveTrack(trackId) -> { url, headers, expiresAt }
```

- 队列、进度、状态由会话持有；插件只解析曲目地址。
- 地址过期时由会话回调插件续期——所以折叠态必须保留插件运行时。

### 平台实现

| | Android | Windows |
|---|---|---|
| 引擎 | Media3 / ExoPlayer | Rust：symphonia 解码 + cpal 输出 |
| 系统集成 | MediaSessionService、通知、锁屏、蓝牙 | SMTC、媒体键、托盘 |
| 音频焦点 | Media3 自带 | 自行处理（暂停/恢复策略） |
| 后台存活 | 前台服务（mediaPlayback） | 进程存活即可（隐藏到托盘） |

先 Android 后 Windows：Media3 把会话、通知、焦点一次做对；Windows 需要自建音频栈，风险更高。

### 内存预算

| 折叠态 | 目标增量 |
|---|---|
| 仅会话，无播放 | ≤ 5MB |
| 播放中 | 10–30MB，硬上限 50MB |
| 停止后 | 回落到基线附近 |

## 四、权限

```json
{
  "permissions": ["surface.fullscreen", "session.background", "media.background"]
}
```

- 新增可选 `permissions`，老宿主忽略、调用失败给可读原因。
- 首次调用弹确认，按插件记忆；详情页可撤销。
- 未声明一律拒绝，不默认放开。

## 五、安全规则

1. 强制退出：Esc / 返回键 / 固定按钮。
2. 单插件单实例；重复进入返回已有会话。
3. 身份由宿主注入，插件不能自报。
4. 页面资源只来自插件包；外链交给系统浏览器。
5. 桥继续走白名单；独立窗口若启用，只放行 Surface 需要的方法。
6. 后台会话必须可被用户看见并终止。

## 六、决策门

- **M2 后**：折叠态内存是否可接受；不可接受才考虑桌面独立窗口。
- **M3 后**：Android 音频稳定，再开 Windows 音频。
- 任一门槛不过，后续里程碑暂停，不带着问题往下堆。
