package com.lifeboard.shared.navigation

/**
 * 页面能用到的壳能力（M-pre 从 `PageRoute.kt` 拆出）。
 *
 * 只给「跳转」这一件事。页面需要的数据自己去 `platform` / 依赖容器取——
 * 把数据也塞进来会让这个接口变成第二个依赖容器，而它存在的唯一理由是
 * 「页面要能触发导航，但导航归壳管」。
 *
 * 这个接口是**纯 Kotlin**，不含任何 Compose 类型：Compose 壳与将来的 Web 壳
 * 都可以实现它。Compose 专用的页面注册表见 `PageRegistry.kt`。
 */
interface PageHost {
    /**
     * 当前页签的 id。
     *
     * 页签**不是**路由：同一份面板界面被多个页签共用（内置「面板」+ 用户自建页签），
     * 页面要靠这个 id 去取「本页签有哪些卡片」。只有路由名的话，
     * 用户自建的页签在 `render(route)` 这一步就分辨不出来（它们的 route 都是 null）。
     */
    val tabId: String

    /**
     * 切到另一个内置页签（按路由名）。
     *
     * 用于「数据源状态卡点一下去通知源页」这类跨页跳转。
     * 路由不存在时什么都不做——目标页在这一端可能本来就没注册。
     */
    fun navigateTo(route: String)

    /**
     * 打开任务的编辑界面。
     *
     * 单独一个方法而不是 `navigateTo("task/$id")`：编辑任务是**全屏浮层**
     * 而非页签，两者在壳里的处理完全不同（页签要换选中态，浮层不换）。
     * 硬塞进路由字符串会让壳里出现「这个 route 是页签还是浮层」的判断。
     */
    fun editTask(taskId: Long)

    /** 新建任务，同上 */
    fun createTask()
}
