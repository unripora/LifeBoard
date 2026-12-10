import { useEffect, useState } from 'react'
import { bridge } from '../../bridge'
import type { AppInfoDto } from '../../bridge/types'
import { Card } from '../Card'
import { HintTip } from './HintTip'
import { SubPage } from './SubPage'

/**
 * 设置子页「关于」（M5d）。
 *
 * 版本号是用户反馈问题时最先被问到的一句；图标取不到时用首字母占位，
 * 与 Compose `AboutSection` 的行为一致，避免加载完成前后尺寸跳动。
 * 桌面版没有构建号（buildNumber 为 0），省略括号而不是显示「（0）」。
 */
export function AboutPanel({ onBack }: { onBack: () => void }) {
  const [info, setInfo] = useState<AppInfoDto | null>(null)
  const [icon, setIcon] = useState<string | null>(null)
  const [iconBroken, setIconBroken] = useState(false)

  useEffect(() => {
    let cancelled = false
    void bridge
      .call('app.info', undefined)
      .then((result) => {
        if (!cancelled) setInfo(result)
      })
      .catch(() => undefined)
    void bridge
      .call('app.icon', undefined)
      .then((result) => {
        if (!cancelled) setIcon(result.dataUri)
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [])

  return (
    <SubPage title="关于" onBack={onBack}>
      <Card>
        <div className="lb-about-head">
          <div className="lb-about-icon">
            {icon && !iconBroken ? (
              <img
                src={icon}
                alt={`${info?.appLabel ?? 'LifeBoard'} 图标`}
                onError={() => setIconBroken(true)}
              />
            ) : (
              <span>{(info?.appLabel ?? 'L').slice(0, 1).toUpperCase()}</span>
            )}
          </div>
          <div className="lb-about-ident">
            <div className="lb-about-name">{info?.appLabel ?? 'LifeBoard'}</div>
            <div className="lb-hint">记录生活数据，自己看得懂</div>
          </div>
          {info && <span className="lb-pill">v{info.versionName}</span>}
        </div>

        <div className="lb-about-rows">
          <AboutRow
            label="版本号"
            hint={
              info && info.buildNumber > 0
                ? '版本号里的括号是构建号，每次构建自动递增，用来区分同一版本名的不同构建。'
                : undefined
            }
            value={
              info
                ? info.buildNumber > 0
                  ? `${info.versionName}（${info.buildNumber}）`
                  : info.versionName
                : '读取中…'
            }
          />
          <AboutRow label="包名" value={info?.packageId ?? '读取中…'} />
          <AboutRow
            label="系统要求"
            value={info ? `${info.minPlatform} 及以上` : '读取中…'}
          />
          <AboutRow label="目标版本" value={info?.targetPlatform ?? '读取中…'} />
          <AboutRow label="更新时间" value={info?.updatedAt || '未知'} />
        </div>
      </Card>
    </SubPage>
  )
}

function AboutRow({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div className="lb-about-row">
      <span>
        {label}
        {hint && <HintTip text={hint} />}
      </span>
      <span>{value}</span>
    </div>
  )
}
