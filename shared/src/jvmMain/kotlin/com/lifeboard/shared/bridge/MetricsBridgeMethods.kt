package com.lifeboard.shared.bridge

import com.lifeboard.shared.service.ApplicationServices
import com.lifeboard.shared.service.MetricsPageDto
import kotlinx.serialization.json.JsonPrimitive

/**
 * `metrics.*` 的桥方法注册（S5）。
 *
 * 分组、排序与读数口径都在 [com.lifeboard.shared.service.MetricsService]，
 * 这里只解码参数与编码结果。
 */
internal fun BridgeDispatcher.registerMetricsMethods(services: ApplicationServices) {
    register(BridgeContract.METRICS_PAGE) {
        BridgeJson.encodeToJsonElement(MetricsPageDto.serializer(), services.metricsPage())
    }

    register(BridgeContract.METRICS_CREATE) { params ->
        JsonPrimitive(
            services.metricsCreate(
                name = params.requireString("name"),
                bucket = params.optionalString("bucket") ?: "COUNT",
            ),
        )
    }
}
