// 双端共用 HTTP 样本。frame-ancestors 必须由响应头提供。
import { createServer } from 'node:http'
import { readFileSync } from 'node:fs'

const page = readFileSync(new URL('./viewport.html', import.meta.url))
const server = createServer((request, response) => {
  if (request.url !== '/' || request.method !== 'GET') {
    response.writeHead(404).end()
    return
  }
  response.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Security-Policy': "frame-ancestors 'none'",
    'X-Frame-Options': 'DENY',
    'Cache-Control': 'no-store',
  }).end(page)
})
server.listen(17863, '127.0.0.1', () => console.log('禁止嵌套样本 http://127.0.0.1:17863/'))
