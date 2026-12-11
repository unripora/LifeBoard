import { useEffect, useState } from 'react'
import { bridge } from '../bridge'
import type { PluginNodeDto } from '../bridge/types'
import { hostAllowed, httpsHost, isInlineMedia, safePoster } from './mediaSource'

type SourceState = 'checking' | 'allowed' | 'denied'

/**
 * `audio` / `video` 节点：在宿主主文档里直接播放。
 *
 * 地址先按 `mediaSource` 的规则判定：内联 `data:audio|video` 直接放行，
 * `https:` 必须命中插件生效白名单；拿不到插件身份或白名单时一律拒绝，
 * 不给插件开一条绕过 `ctx.http` 的出网口。
 *
 * 播放器挂在主文档而不是 iframe 里，所以沉浸页折叠后声音不会随文档销毁。
 */
export function NodeMedia({ node, pluginId }: { node: PluginNodeDto; pluginId: string | null }) {
  const kind = node.type === 'video' ? 'video' : 'audio'
  const source = (node.source ?? '').trim()
  const requestKey = JSON.stringify([source, kind, pluginId])
  const [verdict, setVerdict] = useState<{ key: string; state: SourceState }>({
    key: '', state: 'checking',
  })
  // 地址或身份变更的首帧就撤销旧结果，不能等被动 effect 才隐藏新 src。
  const state = verdict.key === requestKey ? verdict.state : 'checking'

  useEffect(() => {
    let cancelled = false
    const setState = (state: SourceState) => setVerdict({ key: requestKey, state })
    if (!source) {
      setState('denied')
      return
    }
    if (isInlineMedia(source, kind)) {
      setState('allowed')
      return
    }
    const host = httpsHost(source)
    if (!host || !pluginId) {
      setState('denied')
      return
    }
    setState('checking')
    void bridge
      .call('plugin.proxy.allowlist', { pluginId })
      .then((result) => {
        if (!cancelled) setState(hostAllowed(host, result.effective) ? 'allowed' : 'denied')
      })
      .catch(() => {
        if (!cancelled) setState('denied')
      })
    return () => {
      cancelled = true
    }
  }, [source, kind, pluginId, requestKey])

  return (
    <div className="lb-node-card lb-node-media">
      {node.title && <div className="lb-node-media-title">{node.title}</div>}
      {state === 'allowed' ? (
        kind === 'video' ? (
          <video
            className="lb-node-media-video"
            src={source}
            poster={safePoster(node.posterDataUri) ?? undefined}
            controls
            playsInline
            autoPlay={node.autoplay === true}
            style={node.aspectRatio ? { aspectRatio: String(node.aspectRatio) } : undefined}
          />
        ) : (
          <audio className="lb-node-media-audio" src={source} controls />
        )
      ) : (
        <div className="lb-node-hint">
          {state === 'checking'
            ? '正在检查媒体地址…'
            : !source
              ? '媒体地址为空'
              : '媒体地址未通过白名单校验，已阻止播放'}
        </div>
      )}
      {node.subtitle && <div className="lb-node-media-subtitle">{node.subtitle}</div>}
    </div>
  )
}
