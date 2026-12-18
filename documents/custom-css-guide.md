# LifeBoard 自定义 CSS 教程

这份教程面向想让界面更合自己口味的用户：改颜色、改圆角、改按钮、调布局，全部通过一份 CSS 完成。

> 接口稳定性见 [CSS-API.md](./CSS-API.md)。本教程里的类名与变量都属于稳定接口，不会随意改名。

---

## 一、能做什么

| 可以 | 不可以 |
|------|--------|
| 改颜色、字体、圆角、间距、阴影 | 改 DOM 结构（增删按钮、改路由） |
| 改按钮、导航、卡片、表单、弹窗外观 | 改插件 iframe 内部的页面 |
| 用媒体查询调桌面/手机布局 | 直接用 CSS 改 ECharts 画布内部（需改 `--chart-*` 变量） |
| 按明暗或配色写不同规则 | 执行脚本、加载外部逻辑 |

---

## 二、快速开始

1. 打开 **设置 → 自定义主题**
2. 点 **打开预览**，会进入全屏预览：上方是分类示例，底部是编辑区
3. 在底部粘贴 CSS，编辑区实时生效；预览区域只能看，不能点
4. 点 **应用** 保存；点 **取消** 或返回则不保存

如果样式写坏导致界面无法操作，按 `Ctrl+Alt+Shift+R` 清空自定义样式并立即恢复。

---

## 三、工作原理

你的 CSS 会被放进一个 `<style id="lb-user-css">` 标签，追加在应用自带样式之后。

- 同一个选择器、同样特异度时，**后写的生效**，所以你通常不需要 `!important`
- 主题切换不改样式表，只改 `<html>` 上的 `data-theme="light" | "dark"`
- 设置页的「配色」编辑器会额外注入一组令牌覆盖默认值
- 需要针对深色时，用属性选择器限定：

```css
:root[data-theme="dark"] .lb-card {
  background: rgba(255, 255, 255, 0.04);
}

:root[data-theme="dark"] .lb-btn-primary {
  box-shadow: none;
}
```

---

## 四、四种定制方式

### 1. 改设计令牌（推荐，一处改全局变）

```css
:root {
  --primary: #4f8cff;
  --radius-card: 10px;
  --radius-pill: 12px;
  --font-sans: "Microsoft YaHei", system-ui, sans-serif;
}
```

常用令牌：

| 变量 | 作用 |
|------|------|
| `--primary` / `--on-primary` | 主色、主按钮 |
| `--primary-container` | 浅色容器、导航选中 |
| `--secondary` / `--tertiary` | 次要色、强调色 |
| `--background` / `--surface` | 页面背景、卡片表面 |
| `--on-surface` / `--on-surface-variant` | 主文字、次要文字 |
| `--outline` / `--outline-variant` | 边框、分割线 |
| `--error` | 错误态 |
| `--chart-1` … `--chart-5` | 图表系列色 |
| `--radius-card` / `--radius-pill` | 卡片圆角、胶囊圆角 |
| `--font-sans` | 全局字体 |

### 2. 改组件类名

| 区域 | 类名 |
|------|------|
| 页面外壳 | `lb-shell`、`lb-content`、`lb-grid` |
| 导航 | `lb-nav`、`lb-navitem`、`lb-navitem-active` |
| 桌面顶栏 | `lb-topbar`、`lb-topbar-brand`、`lb-topbar-spacer`、`lb-topbar-cards`、`lb-topbar-cardbar`、`lb-topbar-card`、`lb-topbar-card-icon`、`lb-topbar-card-value`、`lb-topbar-card-caption`、`lb-topbar-card-primary`、`lb-topbar-card-warning`、`lb-topbar-card-error`、`lb-window-controls`、`lb-window-btn`、`lb-window-btn-close` |
| 手机顶部卡片抽屉 | `lb-topdeck`、`lb-topdeck-head`、`lb-topdeck-grip`、`lb-topdeck-close`、`lb-topdeck-body`、`lb-topdeck-backdrop`、`lb-topdeck-dragging`、`lb-topdeck-open` |
| 页面标题 | `lb-page-title` |
| 卡片 | `lb-card`、`lb-node-card`、`lb-card-title`、`lb-card-muted` |
| 按钮 | `lb-btn`、`lb-btn-primary`、`lb-btn-danger`、`lb-btn-ghost`、`lb-btn-mini` |
| 胶囊/开关 | `lb-chip`、`lb-chip-active`、`lb-switch` |
| 输入 | `lb-input`、`lb-field`、`lb-node-input` |
| 弹窗/菜单 | `lb-modal`、`lb-modal-card`、`lb-menu`、`lb-menu-item` |
| 进度/徽标 | `lb-progress`、`lb-progress-fill`、`lb-badge-ok`、`lb-badge-error` |

完整清单见 [CSS-API.md](./CSS-API.md)。

### 3. 用布局工具类微调

页面里已经用了一组稳定的布局类，覆盖它们最省事：

```css
.lb-stack { gap: 8px; }      /* 纵向堆叠间距 */
.lb-row { gap: 6px; }        /* 横向行间距 */
.lb-card { padding: 12px; }  /* 全站卡片内边距 */
```

### 4. 用配色编辑器改基础色

自定义主题 → 配色 → 开启「使用自定义配色」：

- 核心 5 色：主色、辅助色、强调色、页面背景、卡片表面
- 高级 3 色（折叠）：文字色、边框色、错误色
- 浅色 / 深色分别设置，可用「浅色复制到深色」少调一遍

其余令牌（对比文字、容器色、边框、图表系列色）由系统自动派生。自定义 CSS 的优先级仍然高于配色编辑器。

---

## 五、常用配方

### 紧凑风格

```css
:root {
  --radius-card: 10px;
  --radius-pill: 12px;
}

.lb-card { padding: 12px; box-shadow: none; }
.lb-btn { padding: 4px 10px; border-radius: 8px; }
.lb-grid { gap: 8px; }
.lb-content { padding: 12px; }
```

### 大字号 / 更易读

组件大多写死了字号，直接改 `body` 作用有限，建议按类名逐个放大：

```css
:root {
  --font-sans: "Segoe UI", "Microsoft YaHei", system-ui, sans-serif;
}

.lb-card-muted,
.lb-hint { font-size: 13px; }

.lb-btn { font-size: 13px; }
.lb-node-body,
.lb-task-title { font-size: 15px; }
.lb-page-title { font-size: 22px; }
```

### 卡片毛玻璃

```css
.lb-card,
.lb-node-card {
  background: color-mix(in srgb, var(--surface) 78%, transparent);
  backdrop-filter: blur(10px);
  border-color: color-mix(in srgb, var(--outline) 60%, transparent);
}
```

### 导航改成竖条选中

```css
.lb-navitem-active {
  background: transparent;
  color: var(--primary);
  box-shadow: inset 3px 0 0 var(--primary);
  border-radius: 0 8px 8px 0;
}
```

### 按钮去掉圆角、加边框

```css
.lb-btn {
  border-radius: 6px;
  border: 1px solid var(--outline);
}

.lb-btn-primary {
  border-color: transparent;
  box-shadow: 0 2px 6px color-mix(in srgb, var(--primary) 35%, transparent);
}
```

### 桌面窄侧栏

侧栏宽度由应用通过内联变量控制，需要 `!important` 才能压过去：

```css
@media (min-width: 840px) {
  .lb-nav {
    width: 120px !important;
  }
}
```

### 内容区最大宽度：不要只写 `margin: 0 auto`

给内容区限制宽度时，很容易写成：

```css
.lb-content {
  max-width: 1080px;
  margin: 0 auto;
}
```

桌面看起来正常，但 `.lb-content` 是纵向 flex 容器的子项。`margin: 0 auto` 会取消 flex 的 `stretch`，让它**收缩到内容宽度并居中**。手机上会缩到约 170px，面板卡片被压成细条、文字一字一行；桌面也可能比预期窄。

正确写法是同时显式声明宽度：

```css
.lb-content.lb-content {
  width: 100%;
  max-width: 1080px;
  margin: 0 auto; /* 桌面居中并封顶 1080px，手机占满屏宽 */
}
```

判断方法：开发者工具里看 `.lb-content` 的计算宽度是否明显小于窗口宽度；如果是，检查有没有只写 `margin: 0 auto` 而漏了 `width: 100%`。

### 桌面顶栏（head 栏）

桌面顶栏只在 Windows 桌面壳渲染，高度与卡片大小由两个令牌控制：

```css
:root {
  --topbar-height: 42px;     /* 顶栏高度，同时影响下方内容起始位置 */
  --topbar-card-size: 30px;  /* 顶栏卡片高度 */
}

/* 顶栏整体：改底色、去掉毛玻璃、加底边 */
.lb-topbar {
  background: var(--surface);
  backdrop-filter: none;
  border-bottom: 1px solid var(--outline);
}

/* 顶栏里的插件卡片 / 今日得分卡 */
.lb-topbar-card {
  border-radius: 8px;
  padding: 0 12px;
  font-size: 13px;
}

.lb-topbar-card:hover {
  border-color: var(--primary);
}

/* 卡片区可以横向滚动；空白区负责拖窗口，不要把它隐藏 */
.lb-topbar-cards {
  gap: 8px;
}
```

- `.lb-topbar-card-primary` / `.lb-topbar-card-warning` / `.lb-topbar-card-error` 是卡片语气态，可单独改色。
- 卡片内部图标、数值、说明分别是 `.lb-topbar-card-icon` / `.lb-topbar-card-value` / `.lb-topbar-card-caption`。
- 右侧窗口按钮：`.lb-window-controls` 容器，`.lb-window-btn` 单个按钮，`.lb-window-btn-close` 关闭键。
- 顶栏空白区是 `data-tauri-drag-region` 属性，不是类名，不能直接写 CSS。

### 手机顶部卡片抽屉（head 栏）

Android 没有桌面顶栏：在内容区顶部继续下拉，会跟手拉出顶部卡片抽屉；在抽屉上向上划则跟手收起。抽屉内部复用同一套 `.lb-topbar-card*` 卡片类名。

```css
/* 抽屉外壳：展开时它把下方页签条与内容一起推下去 */
.lb-topdeck {
  background: var(--surface);
  border-bottom: 1px solid var(--outline-variant);
}

/* 顶部把手条（仅作间距，手机端已不显示小白条与收起按钮） */
.lb-topdeck-head {
  height: 6px;
}

/* 卡片区：内部卡片默认换行排列，不横向滚动 */
.lb-topdeck-body .lb-topbar-card {
  border-radius: 8px;
}
```

- 拖动过程中抽屉高度跟随手指，并临时带上 `.lb-topdeck-dragging`（此时关闭过渡）；松手后按位移吸附到展开或收起。
- 展开时 `<html>` 会带 `.lb-topdeck-open`，可用于给展开态加额外样式，例如：

  ```css
  html.lb-topdeck-open .lb-content {
    opacity: 0.6;
  }
  ```

- 点击抽屉外的 `.lb-topdeck-backdrop` 遮罩或在抽屉上向上划都会收起。
- 小白条 `.lb-topdeck-grip` 与「收起」按钮 `.lb-topdeck-close` 在手机端已不再渲染，类名仅作为兼容占位保留。
- 抽屉展开时层级高于遮罩，卡片可以直接点击，不要给 `.lb-topdeck` 设更低的 `z-index`。

### 切页签 / 沉浸页折叠动画

切页签时新页面会按方向滑入、选中页签胶囊轻弹；沉浸页最小化时用一张替身卡缩进浮标，点浮标反向展开。两套都是纯 CSS 动画，可以直接用变量调参：

```css
:root {
  --lb-tab-anim-duration: 160ms;
  --lb-tab-anim-distance: 16px;
  --lb-surface-morph-duration: 320ms;
  --lb-surface-morph-bg: linear-gradient(160deg, #1c2a3a, #0e1116);
}
```

想完全替换动画，改对应类的 `animation-name` 并自己写 `@keyframes`：

```css
.lb-page--from-right {
  animation-name: my-page-in-right;
}
@keyframes my-page-in-right {
  from {
    opacity: 0;
    transform: translate3d(40px, 0, 0) rotate(1.5deg) scale(0.96);
  }
  to {
    opacity: 1;
    transform: none;
  }
}
```

不需要动画时直接关闭即可（折叠/恢复的状态收尾会自动跟上，不会卡住）：

```css
.lb-page,
.lb-navitem-active,
.lb-surface-morph,
.lb-surface-morph-inner {
  animation: none !important;
}
```

- 替身卡的位移/缩放由宿主通过 CSS 变量 `--lb-morph-x/y/sx/sy/radius-x/radius-y` 提供，不建议覆盖这些变量。
- 动画时长建议保持 160–300ms；改 `animation-duration` 时不需要改 JS，收尾时机按计算后的时长自动同步。
- 系统开启「减弱动效」时两套动画会自动停用。

### 滚动条

主内容区（`.lb-content`）的滚动条默认只在滚动时淡入，颜色跟随主题；可以通过变量改外观：

```css
:root {
  --lb-scrollbar-size: 8px;
  --lb-scrollbar-thumb: rgba(255, 255, 255, 0.32);
  --lb-scrollbar-thumb-hover: rgba(255, 255, 255, 0.55);
  --lb-scrollbar-radius: 4px;
  --lb-scrollbar-fade-duration: 220ms;
}
```

也可以直接重写伪元素，例如让滚动条常显：

```css
.lb-content::-webkit-scrollbar-thumb {
  background-color: var(--lb-scrollbar-thumb);
}
```

### 深色模式单独调

```css
:root[data-theme="dark"] .lb-card {
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.35);
}

:root[data-theme="dark"] .lb-btn-primary {
  box-shadow: none;
}
```

### 图表配色

```css
:root {
  --chart-1: #4f8cff;
  --chart-2: #ff8a3d;
  --chart-3: #35b98a;
  --chart-4: #e05c6e;
  --chart-5: #8b6bd6;
}
```

图表是 canvas 绘制的，直接写 `.lb-chart-box { color: ... }` 不会生效，必须通过 `--chart-*`。

### 细滚动条

```css
* {
  scrollbar-width: thin;
  scrollbar-color: var(--outline) transparent;
}
```

### 完整主题示例（可直接当模板）

```css
/* 暖色护眼 */
:root {
  --primary: #c2703f;
  --primary-container: #f6e3d5;
  --on-primary-container: #4a2a17;
  --secondary: #7a8b6f;
  --background: #f6f1ea;
  --surface: #fffaf4;
  --surface-variant: #efe7dd;
  --outline: #e2d8ca;
  --chart-1: #c2703f;
  --chart-2: #7a8b6f;
  --chart-3: #9a6b7e;
  --chart-4: #b3261e;
  --chart-5: #6f8f8a;
  --radius-card: 14px;
}

.lb-card { padding: 14px; }
.lb-btn { border-radius: 8px; }
```

---

## 六、预览与恢复

| 操作 | 结果 |
|------|------|
| 打开预览 → 编辑 | 实时生效，但**不保存** |
| 点「应用」 | 写入设置，长期生效 |
| 点「取消」/ 返回 | 放弃改动，恢复已保存样式 |
| 点「恢复默认」 | 清空自定义样式 |
| `Ctrl+Alt+Shift+R` | 任意页面强制清空，样式写坏时的逃生通道 |

长度上限 500,000 字符。

---

## 七、我的主题

调好一套 CSS 与配色后，可以存成命名主题，之后像默认配色一样切换。

- **保存**：设置 → 自定义主题 → **保存当前外观为主题**，输入名称；会同时记录当前 CSS 与配色（含「使用自定义配色」开关）
- **切换**：在「我的主题」列表里点 **应用**，CSS 与配色一起恢复
- **覆盖更新**：用相同名称再保存一次
- **重命名 / 删除**：每条主题右侧的操作按钮；删除不会改变当前界面样式

只保存配色也可以：开启「使用自定义配色」、CSS 留空，直接保存即可。

当前 CSS 与配色都与某条主题一致时，那条会显示「使用中」。手动改过 CSS 或色盘后不再高亮，并提示「当前外观还没保存」。

限制：

- 最多 30 套主题
- 主题库所有 CSS 总长度不超过 2,000,000 字符

主题 CSS 的优先级高于配色编辑器：如果主题里写了 `--primary`，配色编辑器里的主色也会被主题覆盖。

---

## 八、主题文件导入 / 导出

主题就是一份可直接编辑的 `.css` 文件：顶部注释块记录名称、作者、版本和简介，其余部分就是自定义 CSS。可以用任意编辑器修改、放进版本管理做对比，也能直接发给别人。

### 文件格式

```css
/*!
 * LifeBoard 主题
 * 名称: 暖色护眼
 * 作者: someone
 * 版本: 1
 * 简介: 低饱和暖色，适合夜间
 */

:root {
  --primary: #c2703f;
  --background: #f6f1ea;
}
```

- 顶部 `/*! ... */` 是可选的元信息注释块，支持 `名称` / `作者` / `版本` / `简介`（也识别 `name` / `author` / `version` / `description`）
- 没有元信息注释块也可以导入，主题名称取文件名
- 注释块之外的内容全部作为自定义 CSS
- 旧版 `.json` 主题包仍可导入，新导出一律为 `.css`

### 导出

1. 设置 → 自定义主题 → 主题文件 → **导出当前样式**
2. 填写主题名称、作者、简介（可选）
3. 点 **导出文件**，生成 `lifeboard-theme-时间.css`，由系统保存或分享面板处理

### 导入

1. 点 **导入**，选择对方的 `.css` 主题文件（兼容旧版 `.json`）
2. 点 **预览并导入**，先在全屏预览里确认效果
3. 确认后点 **应用**，当前自定义样式会被替换

导入**不会直接覆盖**，必须经过一次预览；点取消不会写入任何设置。应用后如果想反悔，在同一页点 **撤销导入** 即可恢复导入前的样式。

### 组织较大的主题

主题只用一个 `.css` 文件，不需要拆成多个文件或压缩包。内容多时按界面区域分段，并用注释标注；编辑器里可以折叠、跳转，全文差异也一眼能看清：

```css
/* ===== 顶栏 ===== */
.lb-topbar { ... }

/* ===== 卡片 ===== */
.lb-card { ... }

/* ===== 页签导航 ===== */
.lb-navitem { ... }
```

`@import` 被禁用，一个主题文件不能引入另一个 CSS 文件；需要复用规则时，在外部编辑器里合并成一份再导入。

### 限制

- 单个主题 CSS 不超过 500,000 字符；主题库合计不超过 2,000,000 字符
- 不允许 `@import`
- `url()` 只允许 `data:` 或 `#`，防止主题文件让客户端请求外部地址

---

## 九、排错

**样式没生效**

1. 检查类名拼写，类名都以 `lb-` 开头
2. 用开发者工具确认选择器命中了目标元素
3. 目标元素如果是组件内联样式，需要 `!important`
4. 选择器是否被同特异度的应用样式覆盖？提高特异度，例如 `.lb-card.lb-card`

**手机上面板被压窄、文字逐字换行**

`.lb-content` 只写了 `max-width` 和 `margin: 0 auto`，导致它收缩到内容宽度。补上 `width: 100%`，见「内容区最大宽度：不要只写 `margin: 0 auto`」。

**改坏了界面**

按 `Ctrl+Alt+Shift+R`，或在预览里点「取消」/「恢复默认」。

**插件页面没变化**

插件 iframe 是独立文档，宿主 CSS 进不去。只有插件用宿主节点渲染的部分（`lb-node-*`）可改。

**图表颜色没变**

只能用 `--chart-*`，不能直接写 `.lb-chart-box` 的颜色。

---

## 十、稳定承诺

- [CSS-API.md](./CSS-API.md) 列出的令牌和类名属于稳定 v1：只增不改名、不删除
- 未列出的 `lb-*` 属于内部实现，重构时可能调整
- `lb-pv-*` 是预览遮罩自己的类名，不属于用户接口
- 提交前可通过 `cd web && npm run check:css-api` 校验契约是否被破坏
