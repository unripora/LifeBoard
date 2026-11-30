package com.lifeboard.shared.platform

import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.staticCompositionLocalOf

/**
 * [PlatformDependencies] 的 Compose 适配层（M-pre）。
 *
 * ## 为什么单独一个文件
 *
 * 容器本身是纯数据，Web 壳直接持有它；只有旧的 Compose 壳需要
 * 「沿组件树下发」。把这层留下，M-pre 之后 [PlatformDependencies] 所在的
 * 文件就不再依赖 Compose，将来删 Compose 壳时也只需删掉本文件。
 *
 * ## 为什么是 static 而不是 dynamic
 *
 * `staticCompositionLocalOf` 在值变化时**整棵子树重组**，`compositionLocalOf` 只重组
 * 读到它的地方。这里的值在进程生命周期内不会变（装配一次，之后一直是同一个对象），
 * 用 static 版本更省：不需要为它维护订阅记录。
 *
 * 反过来说，**将来若要支持「运行时热替换实现」（比如测试里想中途换掉 FilePicker），
 * 必须改成 `compositionLocalOf`**，否则改了也不生效。
 *
 * ## 没有默认值，是故意的
 *
 * 给一个「看起来能用」的默认实现，会让「桌面端忘了装配」表现成
 * 「通知永远发不出去但不报错」这种极难排查的故障。
 * 这里直接抛异常，问题在第一次调用时就暴露，且堆栈直接指向缺装配的页面。
 */
val LocalPlatform = staticCompositionLocalOf<PlatformDependencies> {
    error(
        "PlatformDependencies 未注入：请在入口用 PlatformProvider { ... } 包裹整棵界面树。" +
            "Android 端见 MainActivity，桌面端见 desktop 的 Main。",
    )
}

/**
 * 把 [deps] 下发到子树。
 *
 * 入口只该有一处调用（Android 是 `setContent` 里的第一层，
 * 桌面是 `application { Window { ... } }` 里的第一层）。
 */
@Composable
fun PlatformProvider(
    deps: PlatformDependencies,
    content: @Composable () -> Unit,
) {
    CompositionLocalProvider(LocalPlatform provides deps, content = content)
}

/** 取当前依赖。等价于 `LocalPlatform.current`，提供这个别名是为了让调用处读起来更短 */
val platform: PlatformDependencies
    @Composable get() = LocalPlatform.current
