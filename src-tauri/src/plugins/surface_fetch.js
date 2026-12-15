(function (id, url, timeout) {
  const requests = window.__lbSurfaceJsonRequests ??= new Map()
  if (url === undefined) {
    const item = requests.get(id)
    if (!item) return { state: 'expired' }
    if (item.result.state !== 'pending') {
      clearTimeout(item.timer)
      requests.delete(id)
    }
    return item.result
  }
  const controller = new AbortController()
  const item = { result: { state: 'pending' } }
  requests.set(id, item)
  // 宿主等待中断时也要释放结果。迟到的回调只写已脱离 Map 的对象。
  item.timer = setTimeout(() => {
    requests.delete(id)
    controller.abort()
  }, timeout)
  fetch(url, { credentials: 'include', headers: { Accept: 'application/json' }, signal: controller.signal })
    .then(response => response.text())
    .then(text => {
      try { item.result = { state: 'ok', data: JSON.parse(text) } }
      catch { item.result = { state: 'error', error: '响应不是 JSON' } }
    })
    .catch(() => { item.result = { state: 'error', error: '页面取数失败' } })
  return 'started'
})
