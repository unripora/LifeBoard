# LifeBoard CSS API（稳定契约 v1）

> 面向「设置 → 自定义样式」的用户 CSS。
> 本文件是接口契约：**列出的令牌与类名只增不改**；未列出的 `lb-*` 属于内部实现，重构时可能调整。

## 一、稳定性等级

| 等级 | 范围 | 承诺 |
|------|------|------|
| 稳定 v1 | 本文列出的 CSS 变量与类名 | 不重命名、不删除；新增能力用新名字 |
| 内部 | 未列出的 `lb-*` 与所有 `lb-pv-*` 预览类 | 可能随重构调整 |
| 不可覆盖 | 插件 iframe 内部、ECharts canvas 内容 | CSS 无法生效 |
| 动态值 | 进度条宽度、图表高度等内联样式 | 不属于稳定接口 |

## 二、设计令牌（稳定 v1）

用户可直接覆盖 `:root` 上的变量：

| 变量 | 用途 |
|------|------|
| `--primary` / `--on-primary` | 主色、主按钮、选中态 |
| `--primary-container` / `--on-primary-container` | 浅色容器、导航选中 |
| `--secondary` / `--secondary-container` | 次要色 |
| `--tertiary` | 强调点 |
| `--background` / `--on-background` | 页面背景与正文 |
| `--surface` / `--on-surface` | 卡片表面与主文字 |
| `--surface-variant` / `--on-surface-variant` | 次级表面与次要文字 |
| `--outline` / `--outline-variant` | 边框与分割线 |
| `--error` / `--on-error` / `--error-container` | 错误态 |
| `--chart-1` … `--chart-5` | 图表系列色（canvas 由 JS 读取后绘制） |
| `--font-sans` | 全局字体 |
| `--radius-card` / `--radius-pill` | 卡片圆角、胶囊圆角 |
| `--topbar-height` | 桌面自绘顶栏高度（默认 `42px`） |
| `--topbar-card-size` | 桌面顶栏卡片高度（默认 `30px`） |
| `--lb-tab-anim-duration` / `--lb-tab-anim-ease` | 切页签进入动画的时长与曲线（默认 `200ms` / `cubic-bezier(0.22, 0.8, 0.24, 1)`） |
| `--lb-tab-anim-distance` | 切页签滑动距离（默认 `24px`） |
| `--lb-surface-morph-duration` / `--lb-surface-morph-ease` | 沉浸页折叠 / 恢复替身卡动画的时长与曲线（默认 `260ms` / `cubic-bezier(0.22, 0.85, 0.25, 1)`） |
| `--lb-surface-morph-bg` | 沉浸页折叠替身卡的背景（默认主题渐变） |
| `--lb-scrollbar-size` | 主内容区滚动条宽度（默认 `10px`） |
| `--lb-scrollbar-thumb` | 滚动时滑块颜色（默认跟随 `--on-surface` 半透明） |
| `--lb-scrollbar-thumb-hover` | 滚动时滑块悬停颜色 |
| `--lb-scrollbar-track` | 滚动条轨道与角背景（默认透明） |
| `--lb-scrollbar-radius` | 滑块圆角（默认 `999px`） |
| `--lb-scrollbar-fade-duration` | 滑块淡入淡出时长（默认 `180ms`） |

主题切换通过 `<html data-theme>` 与设置页的自定义配色生效；用户覆盖时建议写在 `:root`，必要时配合 `[data-theme="dark"]`。自定义配色只暴露 8 个基础色，其余令牌由宿主派生。

## 三、稳定类名（稳定 v1）

### 布局与导航

`lb-shell`、`lb-body`、`lb-nav`、`lb-brand`、`lb-brand-mark`、`lb-navlist`、`lb-navitem`、`lb-navitem-active`、`lb-nav-icon`、`lb-nav-initial`、`lb-nav-toggle`、`lb-content`、`lb-grid`、`lb-span-1`、`lb-span-2`、`lb-span-3`、`lb-span-4`、`lb-span-5`、`lb-span-6`、`lb-modal`、`lb-modal-card`、`lb-modal-head`、`lb-page-title`

### 桌面顶栏与窗口

`lb-topbar`、`lb-topbar-brand`、`lb-topbar-spacer`、`lb-topbar-cards`、`lb-topbar-cardbar`、`lb-topbar-card`、`lb-topbar-card-icon`、`lb-topbar-card-value`、`lb-topbar-card-caption`、`lb-topbar-card-primary`、`lb-topbar-card-warning`、`lb-topbar-card-error`、`lb-window-controls`、`lb-window-btn`、`lb-window-btn-close`

补充说明：

- 这一段**只在 Windows 桌面（Tauri）渲染**。Android 不用这套顶栏，而是用下方的顶部卡片抽屉；浏览器 / Docker 等 Web 宿主不渲染，header 由宿主自己绘制。
- 最小化 / 最大化 / 关闭就是普通按钮：`.lb-window-btn` 控制尺寸与配色，`.lb-window-btn-close` 单独控制关闭键的悬停色。
- `--topbar-height` 改高度会同时影响拖拽区与内容区起始位置；拖拽区（`data-tauri-drag-region`）只是属性，不提供可覆盖类名。
- `.lb-topbar-card` 由插件 `headerUi()` 驱动，尺寸走 `--topbar-card-size`；改宽度请用 `.lb-topbar-card`，不要依赖卡片内部结构（内部节点属于实现细节）。
- `.lb-topbar-cards` 是横向滚动容器，`.lb-topbar-cardbar` 把它与「编辑顶栏卡片」按钮包在同一层；`lb-topbar-spacer` 撑开空白区。

### 手机顶部卡片抽屉（Android）

`lb-topdeck`、`lb-topdeck-head`、`lb-topdeck-grip`、`lb-topdeck-close`、`lb-topdeck-body`、`lb-topdeck-backdrop`、`lb-topdeck-dragging`、`lb-topdeck-open`

补充说明：

- 这一段**只在 Android 壳渲染**：内容区在顶部继续下拉时，抽屉实时跟手展开并露出顶栏卡片；在抽屉上向上划则实时收起；松手按位移阈值吸附。
- `.lb-topdeck` 高度由内联样式实时控制（拖动时跟随手指），拖动期间带 `.lb-topdeck-dragging` 关闭高度过渡；展开时层级高于 `.lb-topdeck-backdrop` 遮罩，卡片可直接点击。
- `.lb-topdeck-body` 内部复用 `.lb-topbar-cards` / `.lb-topbar-card` 卡片样式，卡片在抽屉内换行排列、不横向滚动。
- 展开时 `.lb-topdeck-open` 会加在 `<html>` 上，用于锁住内容区滚动；点 `.lb-topdeck-backdrop` 遮罩或在抽屉上向上划可关闭。
- 手机端已不再渲染小白条（`.lb-topdeck-grip`）与「收起」按钮（`.lb-topdeck-close`），这两个类名仅作为兼容占位保留在 `theme.css` 中（`display: none`），自定义样式无需再针对它们调整。
- 抽屉只在页签页（首页）响应下拉；进入插件详情等子页面时不渲染也不响应手势。
- 收起状态下抽屉高度为 0 且不参与交互，不再像旧版那样把整个 `.lb-shell` 向下平移。

### 切页签与沉浸页过渡动画

切页签进入动画：`lb-page`、`lb-page--from-right`、`lb-page--from-left`、`lb-page--fade`

沉浸页折叠 / 恢复的替身卡：`lb-surface-morph`、`lb-surface-morph--collapse`、`lb-surface-morph--resume`、`lb-surface-morph-shot`、`lb-surface-morph-inner`、`lb-surface-morph-mark`、`lb-surface-morph-name`、`lb-surface-badge--morphing`

补充说明：

- 两套动画都是**纯 CSS 动画**（只动 `transform` / `opacity`），由浏览器合成器执行，不引入 JS 逐帧循环，也没有额外常驻内存。
- `.lb-page` 包在页面内容外层，切页签时按方向带 `lb-page--from-right`（下一 tab 从右侧滑入）或 `lb-page--from-left`（上一 tab 从左侧滑入）；子页面切换走 `lb-page--fade`。每次切换会重建该层以重播动画。
- `.lb-surface-morph` 是沉浸页最小化 / 恢复时覆盖全屏的过渡层：折叠时缩向浮标位置（`--collapse`），恢复时从浮标位置反向展开（`--resume`）；目标位置与缩放通过内联 CSS 变量 `--lb-morph-x/y/sx/sy/radius-x/radius-y` 提供（只读，不建议覆盖）。原生容器最小化前会抓一张真实页面缩略图显示为 `.lb-surface-morph-shot`（`<img>`，铺满过渡层）；没有缩略图时用渐变 + 插件图标的替身卡（`.lb-surface-morph-inner`）。浮标在过渡动画期间带 `lb-surface-badge--morphing`（透明且不可点）。`--lb-surface-morph-bg` 是替身卡的背景（有缩略图时不可见）。
- 动画完成时机由 JS 读取元素**计算后的 `animation-duration`** 驱动；因此：
  - 调时长只需覆盖 `--lb-tab-anim-duration` / `--lb-surface-morph-duration`，收尾时机自动跟着变；
  - 直接写 `animation: none` 关闭动画时也会立即完成收尾，不会卡住状态；
  - 系统开启 `prefers-reduced-motion: reduce` 时两套动画自动停用。
- 替换动画：可覆盖 `.lb-page--from-right` 等类的 `animation-name` 并自己定义 `@keyframes`，或改写 `.lb-surface-morph` 的 `background` / `animation`。

### 面板瀑布流

面板页签的卡片网格使用 `react-grid-layout`，下列类名属于稳定 v1：

`lb-rgl-wrap`、`lb-rgl`、`lb-rglitem`、`lb-rgl-editing`

- `lb-rgl-wrap`：网格外层容器，负责测量宽度。
- `lb-rgl`：网格本体，行高 80px、间距 12px。
- `lb-rglitem`：单张卡片的槽位，卡片内容在槽位内滚动。
- `lb-rgl-editing`：编辑模式标记，用于只在该状态下改样式（如缩放把手）。

网格断点列数：`xxs 2` / `xs 3`（≥600px）/ `sm 4`（≥900px）/ `md 5`（≥1200px）/ `lg 6`（≥1600px）。`react-grid-item`、`react-resizable-handle` 等是库内部类，**不属于稳定契约**，可临时覆盖但可能随库升级变化。

旧版 `.lb-grid` / `.lb-span-1`…`.lb-span-6` 仍保留（组件预览与用户旧样式兼容），面板页本身已不再使用。

### 资源占用卡

`lb-resource-head`、`lb-resource-bars`、`lb-resource-bar`、`lb-resource-legend`、`lb-resource-pop`、`lb-resource-pop-head`、`lb-resource-broom`、`lb-resource-broom-busy`、`lb-resource-result`、`lb-resource-result-muted`、`lb-resource-group`、`lb-resource-group-title`、`lb-resource-row`、`lb-resource-hint`

- `lb-resource-bars` / `lb-resource-bar`：卡片总览的三段比例条。
- `lb-resource-pop`：无遮罩详情浮层，固定在视口，层级高于网格。
- `lb-resource-broom`：右上角扫帚按钮，`lb-resource-broom-busy` 为清理中状态。

### 顶栏卡片编辑

`lb-topbar-cards-editing`、`lb-topbar-slot`、`lb-topbar-slot-dragging`、`lb-topbar-slot-hidden`、`lb-topbar-grip`、`lb-topbar-tool`、`lb-topbar-tool-active`、`lb-topbar-edit`、`lb-topbar-edit-active`、`lb-topbar-card-memory`、`lb-topbar-card-delta`

- `lb-topbar-slot`：编辑态下每张卡的外层容器，包含拖拽把手与固定/隐藏按钮。
- `lb-topbar-slot-hidden`：已隐藏但仍在编辑态显示的卡片，半透明。
- `lb-topbar-card-memory`：顶栏内存卡，点击回收工作集。

### 图标

`lb-icon`、`lb-icon-mask`、`lb-icon-picker`、`lb-icon-picker-search`、`lb-icon-picker-grid`、`lb-icon-picker-item`、`lb-icon-picker-item-active`

### 任务浮层

`lb-taskpanel`、`lb-taskpanel-card`

### 按钮与控件

`lb-btn`、`lb-btn-primary`、`lb-btn-danger`、`lb-btn-ghost`、`lb-btn-mini`、`lb-btn-pill`、`lb-chip`、`lb-chip-active`、`lb-chiprow`、`lb-switch`、`lb-switch-on`、`lb-taskring`

### 卡片与状态

`lb-card`、`lb-node-card`、`lb-card-head`、`lb-card-title`、`lb-card-aside`、`lb-card-muted`、`lb-progress`、`lb-progress-fill`、`lb-progress-sm`、`lb-score-row`、`lb-score-value`、`lb-score-total`、`lb-badge-ok`、`lb-badge-error`、`lb-pill`、`lb-pill-warn`、`lb-pill-danger`、`lb-empty`

### 表单与输入

`lb-input`、`lb-field`、`lb-taskform`、`lb-taskform-field`、`lb-taskform-label`、`lb-taskform-pair`、`lb-taskform-actions`、`lb-node-input`、`lb-node-select`、`lb-node-slider`、`lb-node-toggle`、`lb-node-trigger`

### 弹窗与菜单

`lb-menu`、`lb-menu-item`、`lb-menu-danger`

### 列表与表格

`lb-node-list`、`lb-node-list-row`、`lb-node-list-separated`、`lb-node-table`、`lb-node-table-wrap`、`lb-kv`、`lb-windowrow`

### 插件列表与容器

`lb-plugin-list`、`lb-plugin-row`、`lb-plugin-main`、`lb-plugin-title`、`lb-plugin-actions`、`lb-frame`

### 插件节点（宿主渲染）

`lb-node-column`、`lb-node-text`、`lb-node-text-title`、`lb-node-body`、`lb-node-status`、`lb-node-status-label`、`lb-node-status-value`、`lb-node-progress`、`lb-node-progress-track`、`lb-node-progress-fill`、`lb-node-code`、`lb-node-image`

### 对话

`lb-node-chat`、`lb-chat-user`、`lb-chat-assistant`、`lb-chat-bubble`、`lb-chat-bubble-text`

### 设置页

`lb-subpage`、`lb-subpage-title`、`lb-settings-entry`、`lb-settings-entry-main`、`lb-settings-entry-title`、`lb-settings-entry-arrow`、`lb-settings-options`、`lb-settings-option`、`lb-settings-option-active`

### 任务

`lb-taskrow`、`lb-task-title`、`lb-task-done`、`lb-task-todo`、`lb-task-rule`

### 文本与布局工具

`lb-hint`、`lb-form-error`、`lb-muted-md`、`lb-error-md`、`lb-text-md`、`lb-text-sm`、`lb-text-strong`、`lb-text-primary`、`lb-text-error`、`lb-section-heading`、`lb-section-heading-lg`、`lb-link`

`lb-stack`、`lb-stack-2`、`lb-stack-sm`、`lb-stack-xs`、`lb-row`、`lb-row-wrap`、`lb-items-baseline`、`lb-grow`

`lb-mt-2`、`lb-mt-3`、`lb-mt-4`、`lb-mb-2`、`lb-mb-3`、`lb-my-2`、`lb-pt-2`、`lb-ml-2`

`lb-list-toggle`、`lb-metric-row`、`lb-metric-dot`、`lb-metric-dot-on`、`lb-rule-row`、`lb-rule-title`、`lb-textarea`、`lb-clamp-2`、`lb-divider-top`

`lb-stats-grid`、`lb-stat-cell`、`lb-stat-value`、`lb-chart-summary`、`lb-trend-bars`、`lb-trend-bar`

### 滚动条自定义

`.lb-content` 的主内容区滚动条默认隐藏，滚动时通过 `data-scrolling` 淡入，颜色跟随主题令牌。
可以直接覆盖 `--lb-scrollbar-*` 变量，也可以重写 `.lb-content::-webkit-scrollbar*` 伪元素：

```css
:root {
  --lb-scrollbar-size: 8px;
  --lb-scrollbar-thumb: rgba(255, 255, 255, 0.32);
  --lb-scrollbar-thumb-hover: rgba(255, 255, 255, 0.55);
  --lb-scrollbar-radius: 4px;
  --lb-scrollbar-fade-duration: 240ms;
}
```

想让滚动条常显，可直接覆盖滑块背景：

```css
.lb-content::-webkit-scrollbar-thumb {
  background-color: var(--lb-scrollbar-thumb);
}
```

## 四、不能覆盖的部分

| 项 | 原因 |
|----|------|
| 插件 iframe 内部 | `sandbox` 隔离，独立文档，宿主 CSS 与变量都进不去 |
| ECharts 画布内容 | canvas 绘制，只有主色等通过变量读取，其余系列色写在 JS 里 |
| 组件内联动态值 | 进度宽度、拖拽位移、图表高度等由数据决定 |

## 五、变更规则

1. 本文件列出的令牌与类名**只增不改名、不删除**。
2. 需要改名时，先保留旧类名一个版本周期，并在本文档标注废弃。
3. 页面新增视觉样式优先复用上面的工具类；新增内联样式仅允许动态值。
4. 提交前运行 `npm run check:css-api`，校验本文档中的类名在 `theme.css` 中仍然存在。

## 六、校验

```powershell
cd web
npm run check:css-api
```

脚本读取本文件中的反引号类名，与 `web/src/theme/theme.css` 的定义比对，缺失即失败。
