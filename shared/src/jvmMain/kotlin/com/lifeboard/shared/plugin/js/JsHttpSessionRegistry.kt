package com.lifeboard.shared.plugin.js

import java.util.concurrent.ConcurrentHashMap

/**
 * 按账号实例隔离 JS HTTP 会话名称。
 *
 * 插件返回的会话名仍保持原样（例如 `gateway`），实例只作为宿主内部作用域，
 * 避免把同一个插件的两个账号误放进同一个 CookieJar、默认会话或请求头配置。
 */
internal class JsHttpSessionRegistry {
    data class Ref(
        val key: String,
        val name: String,
        val session: JsHttpSession,
    )

    private val sessions = ConcurrentHashMap<String, JsHttpSession>()
    private val defaults = ConcurrentHashMap<String, String>()

    fun create(instanceId: String, requestedName: String?, adoptAsDefault: Boolean): Ref {
        val instance = normalizeInstance(instanceId)
        val name = JsHttpSession.resolveName(requestedName, null)
        val key = scopedKey(instance, name)
        val session = sessions.computeIfAbsent(key) { JsHttpSession(name) }
        if (adoptAsDefault) defaults[instance] = name
        return Ref(key, name, session)
    }

    fun resolve(instanceId: String, requestedName: String?): Ref {
        val instance = normalizeInstance(instanceId)
        val defaultName = defaults[instance] ?: JsHttpSession.BUILT_IN_DEFAULT
        val name = JsHttpSession.resolveName(requestedName, defaultName)
        val key = scopedKey(instance, name)
        val session = sessions.computeIfAbsent(key) { JsHttpSession(name) }
        return Ref(key, name, session)
    }

    fun defaultName(instanceId: String): String =
        defaults[normalizeInstance(instanceId)] ?: JsHttpSession.BUILT_IN_DEFAULT

    companion object {
        private fun normalizeInstance(instanceId: String): String = instanceId.trim()

        /** 长度前缀避免实例名/会话名中的分隔符造成内部键碰撞。 */
        fun scopedKey(instanceId: String, sessionName: String): String {
            val instance = normalizeInstance(instanceId)
            return "${instance.length}:$instance|${sessionName.length}:$sessionName"
        }
    }
}
