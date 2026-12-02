package com.lifeboard.shared.bridge

import com.lifeboard.shared.platform.BarcodeScanException
import com.lifeboard.shared.service.ApplicationServices
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/**
 * `barcode.scan` 的桥方法注册（QCBookLog M1）。
 *
 * ## 为什么单独一个文件
 *
 * 扫码是唯一「会离开界面、拉起另一个 Activity，再带着结果回来」的桥方法，
 * 失败语义也比普通查询多一层（权限 / 相机不可用 / 用户取消）。
 * 把它从 appSettings 里分出来，三端（Android / 桌面）替换实现时只需看一处。
 */
internal fun BridgeDispatcher.registerBarcodeMethods(services: ApplicationServices) {

    register(BridgeContract.BARCODE_SCAN) { params ->
        val scanner = services.barcodeScanner
            ?: throw BridgeParamException("当前平台不支持扫码")
        val code = try {
            scanner.scan(continuous = params.optionalBoolean("continuous"))
        } catch (e: BarcodeScanException) {
            // 带上 code 让前端能区分「去授权」与「重试」；值本身不展示给用户
            throw BridgeParamException("${e.code}:${e.message ?: "扫码失败"}")
        }
        buildJsonObject {
            put("code", code?.let(::JsonPrimitive) ?: JsonNull)
        }
    }
}

/** 可选布尔参数：缺省、类型不对都按 false，避免一个可选项把整个方法打回 400 */
private fun JsonElement?.optionalBoolean(name: String): Boolean {
    val value = (this as? JsonObject)?.get(name) as? JsonPrimitive ?: return false
    return value.booleanOrNull ?: false
}
