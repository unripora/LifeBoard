package com.lifeboard.shared.bridge

import com.lifeboard.shared.platform.NativeStatusDto
import com.lifeboard.shared.service.ActionResultDto
import com.lifeboard.shared.service.AppInfoDto
import com.lifeboard.shared.service.ApplicationServices
import com.lifeboard.shared.service.LogPageDto
import com.lifeboard.shared.settings.CaptureSettingsDto
import com.lifeboard.shared.settings.CollectionSettingsDto
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/**
 * `app.*`、`settings.*`、`panel.sourceHealth.open` 与 `log.*` 的桥方法注册
 * （从 `ApplicationBridge` 拆出）。
 *
 * 都是「无装配时给安全默认值」的查询/写入类方法，不含跨模块副作用。
 */
internal fun BridgeDispatcher.registerAppSettingsMethods(services: ApplicationServices) {
    register(BridgeContract.APP_INFO) {
        BridgeJson.encodeToJsonElement(AppInfoDto.serializer(), services.appInfo())
    }

    register(BridgeContract.SETTINGS_GET) { params ->
        val value = services.getSetting(params.requireString("key"))
        if (value == null) JsonNull else JsonPrimitive(value)
    }

    register(BridgeContract.SETTINGS_SET) { params ->
        services.setSetting(
            key = params.requireString("key"),
            value = params.requireString("value"),
        )
        JsonNull
    }

    register(BridgeContract.SETTINGS_COLLECTION) {
        BridgeJson.encodeToJsonElement(
            CollectionSettingsDto.serializer(),
            services.collectionSettings(),
        )
    }

    register(BridgeContract.SETTINGS_COLLECTION_SET) { params ->
        JsonPrimitive(services.setCollectionInterval(params.requireString("interval")))
    }

    register(BridgeContract.SETTINGS_CAPTURE) {
        BridgeJson.encodeToJsonElement(
            CaptureSettingsDto.serializer(),
            services.captureSettings(),
        )
    }

    register(BridgeContract.SETTINGS_CAPTURE_SET) { params ->
        JsonPrimitive(services.setPauseOnScreenOff(params.requireBoolean("pauseOnScreenOff")))
    }

    register(BridgeContract.APP_ICON) {
        buildJsonObject {
            put(
                "dataUri",
                services.appIconDataUri()?.let { JsonPrimitive(it) } ?: JsonNull,
            )
        }
    }

    register(BridgeContract.APP_NATIVE_STATUS) {
        BridgeJson.encodeToJsonElement(
            NativeStatusDto.serializer(),
            services.nativeStatus(),
        )
    }

    register(BridgeContract.APP_NATIVE_OPEN) { params ->
        JsonPrimitive(services.openNativeSetting(params.requireString("key")))
    }

    register(BridgeContract.PANEL_SOURCE_HEALTH_OPEN) { params ->
        JsonPrimitive(
            services.openSourceHealthSettings(params.requireString("actionKey")),
        )
    }

    // ───────── 运行日志（M5d） ─────────

    register(BridgeContract.LOG_PAGE) { params ->
        BridgeJson.encodeToJsonElement(
            LogPageDto.serializer(),
            services.logPage(
                level = params.optionalString("level"),
                query = params.optionalString("query"),
                limit = params.requireInt("limit"),
                offset = params.requireInt("offset"),
            ),
        )
    }

    register(BridgeContract.LOG_EXPORT) { params ->
        BridgeJson.encodeToJsonElement(
            ActionResultDto.serializer(),
            services.logExport(
                level = params.optionalString("level"),
                query = params.optionalString("query"),
            ),
        )
    }

    register(BridgeContract.LOG_CLEAR) {
        BridgeJson.encodeToJsonElement(ActionResultDto.serializer(), services.logClear())
    }
}
