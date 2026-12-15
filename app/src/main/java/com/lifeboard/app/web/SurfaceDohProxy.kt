package com.lifeboard.app.web

import android.content.Context
import android.net.ConnectivityManager
import android.os.Process
import android.system.OsConstants
import android.util.Log
import com.lifeboard.shared.plugin.js.resolveCloudflareDoh
import java.io.ByteArrayOutputStream
import java.io.InputStream
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.net.Socket
import java.util.Collections
import kotlin.concurrent.thread

/**
 * Android `:surface` 进程内的回环 CONNECT 代理，为 Cloudflare DoH 方案提供浏览器解析。
 *
 * 只监听 127.0.0.1 动态端口，只接受 CONNECT 443，只连接通过 DoH 得到的公网地址；
 * 不终止 TLS。解析失败明确返回错误，绝不回退系统 DNS 或直连。调用方 UID 校验失败
 * 直接拒绝，防止本机其他应用借用该代理。
 */
object SurfaceDohProxy {
    private const val TAG = "SurfaceDohProxy"
    private val activeSockets = Collections.synchronizedSet(HashSet<Socket>())
    private var server: ServerSocket? = null
    private var references = 0
    private var dohEndpoint: String? = null
    private var upstreamHost: String? = null
    private var upstreamPort: Int = 0

    @Synchronized
    fun acquire(
        context: Context,
        endpoint: String? = null,
        proxyHost: String? = null,
        proxyPort: Int? = null,
    ): Int? {
        if (references == 0) {
            try {
                val socket = ServerSocket()
                socket.bind(InetSocketAddress(InetAddress.getByName("127.0.0.1"), 0))
                server = socket
                dohEndpoint = endpoint?.trim()?.takeIf { it.isNotEmpty() }
                upstreamHost = proxyHost?.trim()?.takeIf { it.isNotEmpty() }
                upstreamPort = proxyPort ?: 0
                val app = context.applicationContext
                thread(isDaemon = true, name = "surface-doh-accept") {
                    acceptLoop(socket, app)
                }
            } catch (error: Exception) {
                Log.w(TAG, "启动本地 DoH 代理失败：${error.javaClass.simpleName}")
                runCatching { server?.close() }
                server = null
                return null
            }
        }
        references += 1
        return server?.localPort
    }

    @Synchronized
    fun port(): Int = runCatching { server?.localPort ?: 0 }.getOrDefault(0)

    @Synchronized
    fun release() {
        if (references <= 0) return
        references -= 1
        if (references > 0) return
        runCatching { server?.close() }
        server = null
        dohEndpoint = null
        upstreamHost = null
        upstreamPort = 0
        val snapshot = synchronized(activeSockets) {
            activeSockets.toList().also { activeSockets.clear() }
        }
        snapshot.forEach { runCatching { it.close() } }
    }

    private fun acceptLoop(listener: ServerSocket, context: Context) {
        while (!listener.isClosed) {
            val client = try {
                listener.accept()
            } catch (_: Exception) {
                break
            }
            activeSockets.add(client)
            thread(isDaemon = true, name = "surface-doh-client") {
                try {
                    handle(client, context)
                } catch (_: Exception) {
                    runCatching { respond(client, "502 Bad Gateway") }
                } finally {
                    activeSockets.remove(client)
                    runCatching { client.close() }
                }
            }
        }
    }

    private fun handle(client: Socket, context: Context) {
        if (!callerAllowed(context, client)) {
            Log.w(TAG, "拒绝未经识别的本机 DoH 代理连接")
            respond(client, "403 Forbidden")
            return
        }
        client.soTimeout = 15_000
        val header = readHeader(client.getInputStream()) ?: return
        val first = header.substringBefore("\r\n")
        val parts = first.split(" ")
        if (parts.size < 3 || !parts[0].equals("CONNECT", ignoreCase = true)) {
            respond(client, "405 Method Not Allowed")
            return
        }
        val target = parseTarget(parts[1]) ?: run {
            respond(client, "400 Bad Request")
            return
        }
        val (host, port) = target
        if (port != 443) {
            respond(client, "403 Forbidden")
            return
        }
        val addresses = try {
            resolveTarget(host)
        } catch (_: Exception) {
            respond(client, "502 Bad Gateway")
            return
        }.filter(::isPublicAddress)
        if (addresses.isEmpty()) {
            respond(client, "502 Bad Gateway")
            return
        }
        val chainHost = upstreamHost
        val chainPort = upstreamPort
        val upstream = if (!chainHost.isNullOrEmpty() && chainPort in 1..65535) {
            connectViaHttpProxy(chainHost, chainPort, addresses, port)
        } else {
            connectAny(addresses, port)
        }
        if (upstream == null) {
            respond(client, "502 Bad Gateway")
            return
        }
        activeSockets.add(upstream)
        try {
            client.getOutputStream().apply {
                write("HTTP/1.1 200 Connection Established\r\n\r\n".toByteArray(Charsets.ISO_8859_1))
                flush()
            }
            client.soTimeout = 0
            upstream.soTimeout = 0
            val reverse = thread(isDaemon = true, name = "surface-doh-u2c") {
                runCatching {
                    upstream.getInputStream().copyTo(client.getOutputStream(), 16 * 1024)
                }
                runCatching { client.shutdownOutput() }
                runCatching { upstream.close() }
            }
            runCatching {
                client.getInputStream().copyTo(upstream.getOutputStream(), 16 * 1024)
            }
            runCatching { upstream.shutdownOutput() }
            runCatching { client.close() }
            reverse.join(5_000)
        } finally {
            activeSockets.remove(upstream)
            runCatching { upstream.close() }
        }
    }

    private fun resolveTarget(host: String): List<InetAddress> {
        val normalized = host.trim().trimEnd('.').lowercase()
        require(normalized.isNotEmpty() && normalized.length <= 253)
        require(normalized.all { it.code in 33..126 && it != '/' && it != '@' && it != '\\' })
        val literal = normalized.contains(':') || normalized.all { it.isDigit() || it == '.' }
        if (literal) {
            val address = InetAddress.getByName(normalized)
            return listOf(address)
        }
        return resolveCloudflareDoh(normalized, 10_000, dohEndpoint)
    }

    private fun connectAny(addresses: List<InetAddress>, port: Int): Socket? {
        for (address in addresses) {
            val socket = Socket()
            try {
                socket.connect(InetSocketAddress(address, port), 6_000)
                return socket
            } catch (_: Exception) {
                runCatching { socket.close() }
            }
        }
        return null
    }

    private fun connectViaHttpProxy(
        proxyHost: String,
        proxyPort: Int,
        targets: List<InetAddress>,
        targetPort: Int,
    ): Socket? {
        val proxyAddresses = runCatching { InetAddress.getAllByName(proxyHost).toList() }.getOrNull()
            ?: return null
        for (target in targets) {
            val host = target.hostAddress?.substringBefore('%') ?: continue
            val authority = if (target.address.size == 16) "[$host]:$targetPort" else "$host:$targetPort"
            for (proxyAddress in proxyAddresses) {
                val socket = Socket()
                try {
                    socket.connect(InetSocketAddress(proxyAddress, proxyPort), 6_000)
                    socket.soTimeout = 15_000
                    val request = "CONNECT $authority HTTP/1.1\r\nHost: $authority\r\nProxy-Connection: Keep-Alive\r\n\r\n"
                    socket.getOutputStream().apply {
                        write(request.toByteArray(Charsets.ISO_8859_1))
                        flush()
                    }
                    val response = readHeader(socket.getInputStream()) ?: continue
                    val status = response.substringBefore("\r\n").split(" ")
                    if (status.size >= 2 && status[0].startsWith("HTTP/") && status[1] == "200") {
                        socket.soTimeout = 0
                        return socket
                    }
                } catch (_: Exception) {
                    // 尝试下一个目标地址或代理地址
                }
                runCatching { socket.close() }
            }
        }
        return null
    }

    private fun isPublicAddress(address: InetAddress): Boolean {
        if (address.isAnyLocalAddress || address.isLoopbackAddress || address.isSiteLocalAddress ||
            address.isLinkLocalAddress || address.isMulticastAddress
        ) return false
        val bytes = address.address
        return !(bytes.size == 16 && (bytes[0].toInt() and 0xfe) == 0xfc)
    }

    private fun callerAllowed(context: Context, client: Socket): Boolean {
        val manager = context.getSystemService(ConnectivityManager::class.java) ?: return false
        val server = client.localSocketAddress as? InetSocketAddress ?: return false
        val peer = client.inetAddress?.let { InetSocketAddress(it, client.port) } ?: return false
        val candidates = listOf(
            runCatching {
                manager.getConnectionOwnerUid(OsConstants.IPPROTO_TCP, peer, server)
            }.getOrDefault(-1),
            runCatching {
                manager.getConnectionOwnerUid(OsConstants.IPPROTO_TCP, server, peer)
            }.getOrDefault(-1),
        )
        val own = Process.myUid()
        return candidates.any { it == own }
    }

    private fun readHeader(input: InputStream): String? {
        val out = ByteArrayOutputStream()
        var state = 0
        while (out.size() < 16 * 1024) {
            val byte = input.read()
            if (byte < 0) return null
            out.write(byte)
            state = when {
                byte == '\r'.code && (state == 0 || state == 2) -> state + 1
                byte == '\n'.code && (state == 1 || state == 3) -> state + 1
                byte == '\r'.code -> 1
                else -> 0
            }
            if (state == 4) return out.toString(Charsets.ISO_8859_1.name())
        }
        return null
    }

    private fun parseTarget(raw: String): Pair<String, Int>? {
        if (raw.isEmpty() || raw.length > 300) return null
        if (raw.startsWith("[")) {
            val end = raw.indexOf(']')
            if (end <= 1 || end + 2 >= raw.length || raw[end + 1] != ':') return null
            val port = raw.substring(end + 2).toIntOrNull() ?: return null
            return raw.substring(1, end) to port
        }
        val colon = raw.lastIndexOf(':')
        if (colon <= 0) return null
        val host = raw.substring(0, colon)
        if (host.contains(':')) return null
        val port = raw.substring(colon + 1).toIntOrNull() ?: return null
        return host to port
    }

    private fun respond(client: Socket, status: String) {
        runCatching {
            client.getOutputStream().apply {
                write("HTTP/1.1 $status\r\nConnection: close\r\nContent-Length: 0\r\n\r\n".toByteArray(Charsets.ISO_8859_1))
                flush()
            }
        }
    }
}
