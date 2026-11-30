import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

/**
 * 前端构建配置。
 *
 * - `base: './'`：产物要能从自定义 scheme（桌面 `lifeboard://`、安卓
 *   `WebViewAssetLoader`）加载，绝对路径 `/assets/...` 在那种 origin 下会 404。
 * - `target: 'es2020'`：安卓系统 WebView 版本碎片大，不追最新语法。
 *   构建产物这一步改用 `esnext` + terser 压缩：tsc 已按 ES2020 输出，
 *   而 esbuild 在 Windows 上对较大 chunk 会改用临时文件回传产物，
 *   收尾删除会被系统拒绝（EPERM）。terser 不经过这段转译，产物仍是压缩后的。
 * - `rollupOptions.output.manualChunks`：把 ECharts 与 React 拆成独立 chunk，
 *   首屏不必等图表库解析完，缓存也更稳定。
 * - 产物固定输出到 `dist`，由两端各自拷入资源目录（M2/M3）。
 */
export default defineConfig({
  base: './',
  plugins: [react()],
  build: {
    outDir: 'dist',
    target: 'esnext',
    minify: 'terser',
    sourcemap: false,
    rollupOptions: {
      output: {
        manualChunks(id: string) {
          if (id.indexOf('node_modules/zrender') >= 0) return 'zrender'
          if (id.indexOf('node_modules/echarts') >= 0) return 'echarts'
          if (id.indexOf('node_modules/react') >= 0 || id.indexOf('node_modules/scheduler') >= 0) {
            return 'react'
          }
          return undefined
        },
      },
    },
  },
  server: {
    port: 5173,
    host: '127.0.0.1',
  },
})
