package com.lifeboard.shared.plugin.web

/**
 * Cloudflare 挑战页判定（纯函数，方便单测）。
 *
 * 只回答一个问题：这次响应是不是「被 CF 拦下来、需要先过盾」，
 * 不负责过盾、不负责重试——那些由 [JsHttpBridge] 结合平台 provider 完成。
 */
object CloudflareChallenge {

    /**
     * 判断一次响应是否为 Cloudflare 挑战。
     *
     * 判定条件（按优先级）：
     * 1. `cf-mitigated` 响应头含 "challenge"（忽略大小写）——CF 显式标注，最可信；
     * 2. 响应体前缀含 `Just a moment` / `cf-chl` / `__cf_chl`——**不限状态码**，
     *    因为挑战页既可能返回 403，也可能返回 200 + HTML；
     * 3. 其余情况若 `status == 403` 也按挑战处理——保守兜底，宁可多弹一次过盾，
     *    也不要漏判后把挑战页 HTML 当 JSON 交给插件（调用方会报「返回内容不是 JSON」）。
     *
     * @param status HTTP 状态码
     * @param mitigatedHeader `cf-mitigated` 响应头原文，可为 null
     * @param bodyPrefix 响应体前缀（调用方已截取前 2KB，避免读全量大响应）
     */
    fun isChallenge(status: Int, mitigatedHeader: String?, bodyPrefix: String): Boolean {
        // 响应头是 CF 自己给的明确信号，与状态码无关
        if (mitigatedHeader?.contains("challenge", ignoreCase = true) == true) return true
        // 挑战页特征：不能先按 403 过滤，否则 200 + 挑战页会漏判
        if (bodyPrefix.contains("Just a moment") ||
            bodyPrefix.contains("cf-chl", ignoreCase = true) ||
            bodyPrefix.contains("__cf_chl", ignoreCase = true)
        ) {
            return true
        }
        // 纯 403 无法区分「普通禁止访问」与「挑战页」，保守起见按挑战处理
        return status == 403
    }
}
