package com.lifeboard.plugin.api

/**
 * 一张插件顶栏/通知卡片。
 *
 * 与 JS 插件 `headerUi()` 返回的字段一致。宿主只做展示与校验，
 * 不把这里的内容当作可执行 UI；图标名必须在宿主内置集合内。
 */
data class HeaderCard(
    /** 插件内稳定唯一 */
    val id: String,
    /** 无障碍名称 / tooltip */
    val title: String,
    /** 宿主内置图标名 */
    val icon: String,
    /** 主文本 */
    val value: String,
    /** 次级小字 */
    val caption: String? = null,
    /** DEFAULT / PRIMARY / WARNING / ERROR */
    val tone: String = "DEFAULT",
    /** 可选动作；点击后回传 `onAction` */
    val actionId: String? = null,
    val actionValue: String? = null,
    /**
     * 宿主级入口动作；目前仅 `surface`。
     *
     * 与 [actionId] 正交：`launch` 由宿主直接处理（如进入全屏 Surface），
     * 不回传插件；两者同时存在时宿主优先处理 `launch`。
     */
    val launch: String? = null,
    /** 配合 [launch] 的站内位置，语义同 `ButtonNode.launchRoute` */
    val launchRoute: String? = null,
)
