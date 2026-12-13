package com.lifeboard.shared.plugin.session

import com.lifeboard.shared.plugin.web.CloudflareChallenge
import kotlin.test.Test
import kotlin.test.assertFalse
import kotlin.test.assertTrue

/**
 * 守住 [CloudflareChallenge] 的挑战判定：四类典型输入。
 *
 * 误判成挑战会导致对正常 403 也弹过盾；漏判则永远卡在 403 上。两条都糟，
 * 所以这里把「是 / 不是」四类边界各钉一个断言。
 */
class CloudflareChallengeTest {

    @Test
    fun forbiddenWithMitigatedHeader_isChallenge() {
        assertTrue(
            CloudflareChallenge.isChallenge(
                status = 403,
                mitigatedHeader = "challenge",
                bodyPrefix = "",
            )
        )
    }

    @Test
    fun forbiddenWithBodySignature_isChallenge() {
        assertTrue(
            CloudflareChallenge.isChallenge(403, null, "<html>Just a moment...</html>")
        )
        assertTrue(
            CloudflareChallenge.isChallenge(403, null, "<script src=\"/cdn-cgi/challenge-platform/cf-chl\"></script>")
        )
        assertTrue(
            CloudflareChallenge.isChallenge(403, null, "window.__cf_chl_opt={}")
        )
    }

    @Test
    fun successStatusWithSignature_isChallenge() {
        // CF 的挑战页可能返回 200 + HTML，此时必须按挑战处理，否则调用方会把 HTML 当 JSON
        assertTrue(
            CloudflareChallenge.isChallenge(
                status = 200,
                mitigatedHeader = "challenge",
                bodyPrefix = "Just a moment",
            )
        )
        assertTrue(
            CloudflareChallenge.isChallenge(200, null, "<html>Just a moment...</html>")
        )
    }

    @Test
    fun successStatusWithoutSignature_isNotChallenge() {
        assertFalse(
            CloudflareChallenge.isChallenge(
                status = 200,
                mitigatedHeader = null,
                bodyPrefix = "{\"topic_list\":{\"topics\":[]}}",
            )
        )
    }

    @Test
    fun forbiddenWithoutSignature_isChallenge() {
        // 纯 403 无法区分普通禁止与挑战页，保守按挑战处理
        assertTrue(
            CloudflareChallenge.isChallenge(
                status = 403,
                mitigatedHeader = null,
                bodyPrefix = "{\"error\":\"forbidden\"}",
            )
        )
    }
}
