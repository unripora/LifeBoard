/**
 * QCBookLog 插件入口（M2）。
 *
 * 源码按职责拆在 config / api / selection / ui 四个模块里；
 * `js-plugins/qcbooklog/main.js` 是 esbuild 打包产物，宿主只加载它。
 * 修改后运行：npm run build:qcbooklog（在 js-plugins 目录）。
 */

export {
  detailUi,
  onAction,
  authState,
  login,
  logout,
  fetch,
  health,
  headerUi,
  webPage,
} from './ui.js'
