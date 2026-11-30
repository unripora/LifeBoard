package com.lifeboard.shared.bridge

import com.lifeboard.shared.service.ApplicationServices
import com.lifeboard.shared.service.RuleAppDto
import com.lifeboard.shared.service.RuleEditDto
import com.lifeboard.shared.service.RulePermissionsDto
import com.lifeboard.shared.service.RuleSaveRequestDto
import com.lifeboard.shared.service.RuleSaveResultDto
import com.lifeboard.shared.service.RuleSourceCreateResultDto
import com.lifeboard.shared.service.RulesPageDto
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.json.JsonPrimitive

/**
 * `rules.*` 的桥方法注册（S3）。
 *
 * 与其它域一样只做「解码参数 → 调服务 → 编码结果」：
 * 校验规则、字段默认值、数据源解析都在 [com.lifeboard.shared.service.RulesService]，
 * 前端不重复维护一份口径。
 */
internal fun BridgeDispatcher.registerRulesMethods(services: ApplicationServices) {
    register(BridgeContract.RULES_PAGE) {
        BridgeJson.encodeToJsonElement(RulesPageDto.serializer(), services.rulesPage())
    }

    register(BridgeContract.RULES_APPS) {
        BridgeJson.encodeToJsonElement(
            ListSerializer(RuleAppDto.serializer()),
            services.ruleApps(),
        )
    }

    register(BridgeContract.RULES_TOGGLE) { params ->
        JsonPrimitive(
            services.ruleSetEnabled(
                id = params.requireLong("id"),
                enabled = params.requireBoolean("enabled"),
            ),
        )
    }

    register(BridgeContract.RULES_DELETE) { params ->
        JsonPrimitive(services.ruleDelete(params.requireLong("id")))
    }

    register(BridgeContract.RULES_CLEAR_TODAY) {
        JsonPrimitive(services.ruleClearToday())
    }

    register(BridgeContract.RULES_PERMISSIONS_REFRESH) {
        BridgeJson.encodeToJsonElement(
            RulePermissionsDto.serializer(),
            services.rulePermissions(),
        )
    }

    register(BridgeContract.RULES_EDIT) { params ->
        val dto: RuleEditDto = services.ruleEdit(
            ruleId = params.requireLong("ruleId"),
            packageName = params.optionalString("packageName") ?: "",
        )
        BridgeJson.encodeToJsonElement(RuleEditDto.serializer(), dto)
    }

    register(BridgeContract.RULES_SAVE) { params ->
        val request = runCatching {
            BridgeJson.decodeFromJsonElement(
                RuleSaveRequestDto.serializer(),
                params.requireObject("rule"),
            )
        }.getOrElse {
            throw BridgeParamException("规则参数不合法：${it.message ?: "无法解析"}")
        }
        val result: RuleSaveResultDto = services.ruleSave(request)
        BridgeJson.encodeToJsonElement(RuleSaveResultDto.serializer(), result)
    }

    register(BridgeContract.RULES_SOURCE_CREATE) { params ->
        val result: RuleSourceCreateResultDto = services.ruleCreateSource(
            name = params.requireString("name"),
            bucket = params.optionalString("bucket") ?: "COUNT",
        )
        BridgeJson.encodeToJsonElement(RuleSourceCreateResultDto.serializer(), result)
    }
}
