package com.lifeboard.shared.bridge

import com.lifeboard.shared.service.ApplicationServices
import com.lifeboard.shared.service.TrendPageDto

/**
 * `trend.*` 的桥方法注册（S4）。
 *
 * 区间参数缺省为本周；未知取值由服务层回落到本周，不在这里抛错——
 * 前端传脏值时用户应看到一份可用的默认报表，而不是错误页。
 */
internal fun BridgeDispatcher.registerTrendMethods(services: ApplicationServices) {
    register(BridgeContract.TREND_PAGE) { params ->
        val dto: TrendPageDto = services.trendPage(params.optionalString("range") ?: "WEEK")
        BridgeJson.encodeToJsonElement(TrendPageDto.serializer(), dto)
    }
}
