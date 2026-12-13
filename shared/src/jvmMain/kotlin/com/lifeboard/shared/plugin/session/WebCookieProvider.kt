package com.lifeboard.shared.plugin.session

/**
 * 平台侧「读取沉浸页 WebView 当前 Cookie」的能力。
 *
 * ## 为什么需要它
 *
 * 沉浸页里用户已经登录，但这份登录态存在 **WebView 的 CookieManager** 里；
 * 插件 `ctx.http` 用的是宿主按插件派生出来的 OkHttp CookieJar。两套存储
 * 互不相通，于是插件明明「用户已登录」，`/session/current.json` 仍返回匿名。
 *
 * 把这个 provider 交给宿主后，`ctx.auth.ensureSession` 就能把**该插件自己
 * 打开过的那份站点 Cookie** 原样搬进它的 CookieJar，插件随后用自己的
 * `ctx.http` 取「我的」数据即可，不必要求用户再登录一次。
 *
 * ## 边界（实现方必须遵守）
 *
 * - 只返回 `origin` 这一站点自身的 Cookie，不得拼接别的站点或宿主凭据；
 * - 没有登录态（含未登录）时返回空串，**不要**返回 null 让调用方去猜；
 * - 用户撤销/清空 WebView 数据后应随之消失，不额外备份；
 * - 平台不支持时返回空串，宿主的 `ctx.auth.ensureSession` 会如实告诉插件
 *   「需要用户登录」。
 *
 * ## 线程
 *
 * Android 的 `CookieManager.getCookie` 只能在主线程调用，由实现方负责切线程；
 * 本接口按 `suspend` 暴露，调用方不必关心平台约束。
 */
fun interface WebCookieProvider {

    /**
     * 读取 `origin` 在 WebView 中当前的 Cookie 头原文（`a=1; b=2`）。
     *
     * @param origin 归一化后的 `scheme://host[:port]`，与
     *   [OriginSessionStore.originOf] 的输出一致
     * @return Cookie 头原文；没有则返回空串
     */
    suspend fun cookieOf(origin: String): String
}
