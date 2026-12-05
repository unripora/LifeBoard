/**
 * LifeBoard 多设备同步 Worker：R2 对象存储 + Bearer token。
 *
 * 远端布局与 WebDAV 通道完全一致：
 *   /s/{space}/devices.json
 *   /s/{space}/devices/{deviceId}.json.gz
 *   /s/{space}/backups/{deviceId}.json.gz
 *
 * 对象存储没有目录，`MKCOL` 不需要；客户端 `ensure_dir` 直接视为成功。
 * 条件写用 If-Match / If-None-Match，不满足返回 412。
 */

const encoder = new TextEncoder()
const MAX_BODY_BYTES = 32 * 1024 * 1024

function timingSafeEqual(left, right) {
  const a = encoder.encode(left || '')
  const b = encoder.encode(right || '')
  let diff = a.length ^ b.length
  const length = Math.max(a.length, b.length)
  for (let index = 0; index < length; index += 1) {
    diff |= (a[index] || 0) ^ (b[index] || 0)
  }
  return diff === 0
}

function normalizeEtag(value) {
  if (!value) return null
  const trimmed = value.trim()
  if (trimmed === '*') return '*'
  return trimmed.replace(/^W\//, '').replace(/^"|"$/g, '')
}

function textResponse(status, message) {
  return new Response(message, {
    status,
    headers: {
      'content-type': 'text/plain; charset=utf-8',
      'access-control-allow-origin': '*',
    },
  })
}

/** 204/304 等状态不允许带响应体。 */
function emptyResponse(status) {
  return new Response(null, {
    status,
    headers: { 'access-control-allow-origin': '*' },
  })
}

/**
 * 解析 `/s/{space}/{key...}`。返回 null 表示路径不合法。
 * 拒绝 `.` / `..` 与反斜杠，避免越界；space 只允许常见文件名字符。
 */
function parsePath(pathname) {
  const segments = pathname.split('/').filter(Boolean)
  if (segments[0] !== 's' || segments.length < 2) return null
  const space = segments[1]
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(space) || space === '.' || space === '..') return null

  const rest = segments.slice(2)
  if (rest.some((part) => part === '.' || part === '..' || part.includes('\\'))) return null

  return { space, rest, key: rest.length ? `${space}/${rest.join('/')}` : null }
}

async function handleGet(request, env, parsed) {
  if (!parsed.key) return emptyResponse(204)
  const object = await env.BUCKET.get(parsed.key)
  if (!object) return textResponse(404, 'not found')

  const headers = new Headers()
  object.writeHttpMetadata(headers)
  headers.set('etag', object.httpEtag)
  headers.set('access-control-allow-origin', '*')
  headers.set('access-control-expose-headers', 'ETag')
  if (!headers.has('content-type')) {
    headers.set('content-type', 'application/octet-stream')
  }
  return new Response(object.body, { status: 200, headers })
}

async function handleHead(env, parsed) {
  if (!parsed.key) return emptyResponse(204)
  const head = await env.BUCKET.head(parsed.key)
  if (!head) return textResponse(404, 'not found')
  return new Response(null, {
    status: 200,
    headers: {
      etag: head.httpEtag,
      'content-length': String(head.size),
      'access-control-allow-origin': '*',
      'access-control-expose-headers': 'ETag',
    },
  })
}

async function handlePut(request, env, parsed) {
  if (!parsed.key) return textResponse(405, 'cannot write to space root')

  const declared = Number(request.headers.get('content-length') || 0)
  if (declared > MAX_BODY_BYTES) return textResponse(413, 'payload too large')

  const ifMatch = normalizeEtag(request.headers.get('if-match'))
  const ifNoneMatch = normalizeEtag(request.headers.get('if-none-match'))

  let existing = null
  if (ifMatch || ifNoneMatch) {
    existing = await env.BUCKET.head(parsed.key)
  }

  if (ifMatch) {
    const current = existing ? normalizeEtag(existing.etag) : null
    if (ifMatch === '*') {
      if (!existing) return textResponse(412, 'precondition failed')
    } else if (!existing || current !== ifMatch) {
      return textResponse(412, 'precondition failed')
    }
  }

  if (ifNoneMatch === '*' && existing) {
    return textResponse(412, 'precondition failed')
  }

  const body = await request.arrayBuffer()
  if (body.byteLength > MAX_BODY_BYTES) return textResponse(413, 'payload too large')

  const object = await env.BUCKET.put(parsed.key, body, {
    httpMetadata: { contentType: 'application/octet-stream' },
  })

  return new Response(null, {
    status: existing ? 200 : 201,
    headers: {
      etag: object.httpEtag,
      'access-control-allow-origin': '*',
      'access-control-expose-headers': 'ETag',
    },
  })
}

export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') {
      return new Response(null, {
        status: 204,
        headers: {
          'access-control-allow-origin': '*',
          'access-control-allow-methods': 'GET, HEAD, PUT, OPTIONS',
          'access-control-allow-headers': 'Authorization, If-Match, If-None-Match, Content-Type',
          'access-control-expose-headers': 'ETag',
          'access-control-max-age': '86400',
        },
      })
    }

    if (!env.SYNC_TOKEN) {
      return textResponse(500, 'SYNC_TOKEN is not configured')
    }

    const authorization = request.headers.get('authorization') || ''
    const prefix = 'Bearer '
    if (!authorization.startsWith(prefix) || !timingSafeEqual(authorization.slice(prefix.length), env.SYNC_TOKEN)) {
      return textResponse(401, 'unauthorized')
    }

    const parsed = parsePath(new URL(request.url).pathname)
    if (!parsed) return textResponse(404, 'not found')

    try {
      switch (request.method) {
        case 'GET':
          return await handleGet(request, env, parsed)
        case 'HEAD':
          return await handleHead(env, parsed)
        case 'PUT':
          return await handlePut(request, env, parsed)
        default:
          return textResponse(405, 'method not allowed')
      }
    } catch (error) {
      // 不打日志到响应里，避免泄露内部细节；wrangler tail 可看堆栈
      console.error('sync worker error', error)
      return textResponse(500, 'internal error')
    }
  },
}

// 便于在 wrangler 之外做纯函数单测
export { normalizeEtag, parsePath, timingSafeEqual }
