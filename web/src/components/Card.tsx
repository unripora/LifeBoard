import type { ReactNode } from 'react'

/** 玻璃卡片外壳（M0 占位版）。M5 起按 Compose 版的间距与色调档位细化 */
export function Card({ children }: { children: ReactNode }) {
  return <section className="lb-card">{children}</section>
}

/** 页面标题 */
export function PageTitle({ children }: { children: ReactNode }) {
  return <h1 className="lb-page-title">{children}</h1>
}
