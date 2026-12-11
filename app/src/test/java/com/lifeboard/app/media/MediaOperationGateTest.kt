package com.lifeboard.app.media

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class MediaOperationGateTest {
    @Test
    fun `等待白名单的播放必须被后续暂停停止或新播放取代`() {
        for (method in listOf("play", "pause", "resume", "stop")) {
            val gate = MediaOperationGate()
            val waitingPlay = gate.begin("media.native.play")
            gate.begin("media.native.$method")
            assertFalse(method, gate.isCurrent(waitingPlay))
        }
    }

    @Test
    fun `新播放先校验完成时旧播放不能晚到覆盖它`() {
        val gate = MediaOperationGate()
        val old = gate.begin("media.native.play")
        val latest = gate.begin("media.native.play")
        assertTrue(gate.isCurrent(latest))
        assertFalse(gate.isCurrent(old))
    }

    @Test
    fun `能力探测和位置查询不能意外取消播放`() {
        val gate = MediaOperationGate()
        val play = gate.begin("media.native.play")
        gate.begin("media.native.available")
        gate.begin("media.native.seek")
        assertTrue(gate.isCurrent(play))
    }

    @Test
    fun `控制器销毁必须作废在途播放`() {
        val gate = MediaOperationGate()
        val play = gate.begin("media.native.play")
        gate.invalidate()
        assertFalse(gate.isCurrent(play))
    }
}
