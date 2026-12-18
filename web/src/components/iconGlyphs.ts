/**
 * 内置图标字形（稳定图标集）。
 *
 * 只存路径数据，不存 JSX：`Icon` 负责统一渲染与颜色继承。
 * 插件顶栏卡片的 `icon` 字段只能从这里列出的名字里选；
 * 未知名字由 `Icon` 回退到 `dot`。
 */
export const ICON_NAMES = [
  'panel',
  'rules',
  'trend',
  'metrics',
  'remind',
  'notice',
  'devtools',
  'plugin',
  'display',
  'debug',
  'settings',
  'book',
  'weather',
  'steps',
  'heart',
  'sleep',
  'calendar',
  'chart',
  'bell',
  'star',
  'clock',
  'check',
  'plus',
  'dot',
  'broom',
  'logo',
  'win-minimize',
  'win-maximize',
  'win-restore',
  'win-close',
] as const

export type IconName = (typeof ICON_NAMES)[number]

export interface IconGlyph {
  /** SVG path 的 d 属性；一条字符串可包含多段子路径 */
  d: string
  /** 填充模式时不描边 */
  filled?: boolean
  /** 覆盖默认描边宽度 */
  strokeWidth?: number
}

export const ICON_GLYPHS: Record<IconName, IconGlyph> = {
  panel: { d: 'M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h6v6h-6z' },
  rules: { d: 'M5 6h14M5 12h14M5 18h9' },
  trend: { d: 'M4 18l5-6 4 3 7-9M15 6h5v5' },
  metrics: { d: 'M5 19V9M10 19V5M15 19v-7M20 19V3' },
  remind: { d: 'M6 16h12l-1.5-2V9a4.5 4.5 0 0 0-9 0v5L6 16zM10 19a2 2 0 0 0 4 0' },
  notice: { d: 'M4 10v4h3l7 4V6l-7 4H4zM18 9a4 4 0 0 1 0 6' },
  devtools: { d: 'M4 5h16v14H4zM8 9l3 3-3 3M13 15h3' },
  plugin: { d: 'M9 3v4M15 3v4M7 7h10v5a5 5 0 0 1-5 5v4M12 17v4' },
  display: { d: 'M3 5h18v11H3zM8 20h8M12 16v4' },
  debug: { d: 'M9 4l-2 2M15 4l2 2M5 11h14M6 15a6 6 0 0 0 12 0V9a6 6 0 0 0-12 0v6z' },
  settings: {
    d:
      'M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8zM12 2v3M12 19v3M2 12h3M19 12h3' +
      'M4.9 4.9l2.1 2.1M17 17l2.1 2.1M19.1 4.9L17 7M7 17l-2.1 2.1',
  },
  book: { d: 'M12 6c-2-2-5-2-8-1v13c3-1 6-1 8 1 2-2 5-2 8-1V5c-3-1-6-1-8 1zM12 6v14' },
  weather: {
    d:
      'M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8zM12 2v2M12 20v2M2 12h2M20 12h2' +
      'M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M19.1 4.9l-1.4 1.4M6.3 17.7l-1.4 1.4',
  },
  steps: { d: 'M4 17l4-1 4-5 3 2 5 1v3H4zM7 13V8a3 3 0 0 1 6 0' },
  heart: { d: 'M12 20s-7-4.5-7-9a4 4 0 0 1 7-2 4 4 0 0 1 7 2c0 4.5-7 9-7 9z' },
  sleep: { d: 'M20 14A8 8 0 0 1 10 4a8 8 0 1 0 10 10z' },
  calendar: { d: 'M4 6h16v14H4zM8 3v4M16 3v4M4 10h16' },
  chart: { d: 'M4 19V5M4 19h16M7 15l3-4 3 2 4-6' },
  bell: { d: 'M6 16h12l-1.5-2V9a4.5 4.5 0 0 0-9 0v5L6 16zM10 19a2 2 0 0 0 4 0' },
  star: { d: 'M12 3l2.6 5.3 5.9.9-4.3 4.1 1 5.8L12 16.9 6.8 19.1l1-5.8L3.5 9.2l5.9-.9L12 3z' },
  clock: { d: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM12 7v5l3 2' },
  check: { d: 'M5 13l4 4L19 7' },
  plus: { d: 'M12 5v14M5 12h14' },
  dot: { d: 'M12 12h.01', strokeWidth: 4 },
  broom: { d: 'M19 5l-6 6M13 11l2 2-4 4-2-2 4-4zM9 15l-5 5M8 18l-1 1M11 16l-1 1' },
  logo: { d: 'M5 3h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2zM7 15V9M12 17V7M17 13v-4' },
  'win-minimize': { d: 'M5 12h14' },
  'win-maximize': { d: 'M5 5h14v14H5z' },
  'win-restore': { d: 'M8 8V5h11v11h-3M5 8h11v11H5z' },
  'win-close': { d: 'M6 6l12 12M18 6L6 18' },
}
