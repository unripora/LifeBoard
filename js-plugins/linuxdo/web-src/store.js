/**
 * 页面共享状态与重绘入口。
 *
 * 单独抽成模块是为了打破循环依赖：取数层（data.js）和视图层（views-*.js）
 * 都需要「改完状态后重绘」，而重绘本身在 app.js。这里只存一个函数引用，
 * 由 app.js 在启动时注册，避免各模块互相 import。
 */
export const state = {
    route: { name: 'list' },
    // 'latest' | 'top'
    tab: 'latest',
    // categoryId -> 分类名，取不到时为 {}
    categories: null,
    list: { items: [], page: 0, hasMore: true, loading: false, error: null },
    // 收藏 / 浏览历史：结构与 list 相同，按 kind 分别维护分页与加载态
    library: {
        bookmarks: { items: [], page: 0, hasMore: true, loading: false, error: null, loaded: false },
        history: { items: [], page: 0, hasMore: true, loading: false, error: null, loaded: false },
    },
    topic: {
        id: 0, title: '', posts: [], page: 0, hasMore: false, total: 0,
        loading: false, error: null, bookmarked: false,
    },
    user: { username: '', profile: null, topics: [], loading: false, error: null },
}

let renderImpl = null

/** 由 app.js 注册真正的重绘函数（依赖路由与全部视图，只能放在入口） */
export function setRenderer(fn) {
    renderImpl = fn
}

/** 整页重绘；重绘函数尚未注册时静默跳过（首屏加载前不会有调用） */
export function render() {
    if (renderImpl) renderImpl()
}
