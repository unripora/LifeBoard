import type { ReactNode } from 'react'

/** 玻璃卡片外壳（M0 占位版）。M5 起按 Compose 版的间距与色调档位细化 */
export function Card({ children }: { children: ReactNode }) {
  return (
    <section
      style={{
        background: 'var(--surface)',
        border: '1px solid var(--outline-variant)',
        borderRadius: 'var(--radius-card)',
        padding: 16,
        boxShadow: '0 8px 24px rgba(0,0,0,0.04)',
      }}
    >
      {children}
    </section>
  )
}

/** 页面标题 */
export function PageTitle({ children }: { children: ReactNode }) {
  return <h1 style={{ fontSize: 20, margin: '0 0 8px', fontWeight: 650 }}>{children}</h1>
}
