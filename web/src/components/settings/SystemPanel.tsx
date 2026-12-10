import { useCallback, useEffect, useState } from 'react'
import { bridge } from '../../bridge'
import type { NativeStatusDto } from '../../bridge/types'
import { Card } from '../Card'
import { HintTip } from './HintTip'
import { SubPage } from './SubPage'

/**
 * 设置子页「系统能力」（M9）。
 *
 * 展示通知、通知使用权、精确闹钟、电池优化、无障碍读屏与 LSPosed 的
 * 当前状态，并给出可点击的跳转。判断全部在宿主侧（与 Compose 的提醒自检页
 * 同一份逻辑），这里只负责展示与转发 `key`，不复制平台知识。
 *
 * 桌面端 `available=false`：整块换成说明，而不是画一排永远开不起来的按钮。
 */
export function SystemPanel({ onBack }: { onBack: () => void }) {
  const [data, setData] = useState<NativeStatusDto | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)

  const load = useCallback(async () => {
    setLoading(true)
    try {
      setData(await bridge.call('app.native.status', undefined))
      setError(null)
    } catch {
      setError('读取系统能力状态失败')
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  // 用户跳去系统设置改完再回来，状态会过期；窗口重新聚焦时重拉一次
  useEffect(() => {
    const onFocus = () => {
      void load()
    }
    window.addEventListener('focus', onFocus)
    return () => window.removeEventListener('focus', onFocus)
  }, [load])

  const open = async (key: string) => {
    try {
      const ok = await bridge.call('app.native.open', { key })
      if (!ok) setError('这个设置项没有可跳转的系统页面')
    } catch {
      setError('打开系统设置失败')
    }
  }

  return (
    <SubPage title="系统能力" onBack={onBack}>
      {data && !data.available && (
        <Card>
          <div className="lb-settings-block-head">
            <div className="lb-section-heading">当前平台没有这些能力</div>
            <HintTip text="通知权限、通知使用权、无障碍读屏与 LSPosed 只存在于 Android 端。桌面端不需要授权，也没有对应开关。" />
          </div>
        </Card>
      )}

      {data?.available && (
        <Card>
          <div className="lb-settings-block-head">
            <div className="lb-section-heading">权限与采集状态</div>
            <HintTip text="这些开关都不在本应用里，点「去开启」会跳到系统对应页面。改动后回到本页会自动重新检测。" />
            <button
              className="lb-btn lb-btn-ghost lb-btn-mini lb-ml-2"
              onClick={() => void load()}
              disabled={loading}
            >
              {loading ? '检测中…' : '重新检测'}
            </button>
          </div>
          {data.items.map((item) => (
            <div className="lb-healthrow" key={item.key}>
              <div className="lb-healthrow-main">
                <div className="lb-healthrow-title">
                  <span>{item.title}</span>
                  <span
                    className={
                      'lb-pill' + (item.granted ? '' : item.required ? ' lb-pill-danger' : ' lb-pill-warn')
                    }
                  >
                    {item.granted ? '已开启' : item.required ? '必需' : '未开启'}
                  </span>
                </div>
                <span className="lb-hint">{item.description}</span>
                {item.detail && <span className="lb-hint">{item.detail}</span>}
              </div>
              {/* LSPosed 状态只有 hook 上报证据，没有可跳转的系统页面 */}
              {!item.granted && item.key !== 'lsposed' && (
                <button className="lb-btn" onClick={() => void open(item.key)}>
                  去开启
                </button>
              )}
            </div>
          ))}
        </Card>
      )}

      {error && (
        <div className="lb-toast">
          <span>{error}</span>
          <button className="lb-btn lb-btn-ghost lb-btn-mini" onClick={() => setError(null)}>
            知道了
          </button>
        </div>
      )}
    </SubPage>
  )
}
