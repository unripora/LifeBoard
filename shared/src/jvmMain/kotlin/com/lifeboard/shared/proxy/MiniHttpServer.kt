package com.lifeboard.shared.proxy

import java.io.BufferedInputStream
import java.io.InputStream
import java.io.OutputStream
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.net.Socket
import java.net.SocketException
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Semaphore
import java.util.concurrent.atomic.AtomicBoolean

/** 代理服务收到的一次请求；只覆盖本项目需要的 HTTP/1.1 子集 */
internal data class MiniHttpRequest(
    val method: String,
    val path: String,
    val headers: Map<String, String>,
    val body: ByteArray,
    val remoteAddress: String,
)

internal data class MiniHttpResponse(
    val status: Int,
    val headers: Map<String, String> = emptyMap(),
    val body: ByteArray = ByteArray(0),
)

/**
 * 最小 HTTP/1.1 服务（M7b）。
 *
 * ## 为什么不用 `com.sun.net.httpserver`
 *
 * 那个包是 JDK 专有的，`android-36/android.jar` 里没有。而 `shared` 的
 * `androidMain` 依赖 `jvmMain`，用它会直接编译失败。这里只需要
 * 「请求行 + 头 + Content-Length 体」与「定长响应」，手写一份反而更可控。
 *
 * ## 边界
 *
 * 只支持 `Content-Length`（不解析 chunked）：本服务的客户端是宿主前端与
 * 脚本，请求体都是我们自己序列化的 JSON。请求体、行宽、头数量都有上限，
 * 避免被一个坏连接拖住整个端口。
 */
internal class MiniHttpServer(
    private val host: String,
    private val port: Int,
    private val handler: (MiniHttpRequest) -> MiniHttpResponse,
) {

    private val running = AtomicBoolean(false)
    private var serverSocket: ServerSocket? = null
    private var acceptThread: Thread? = null

    /**
     * 并发连接上限。每连接一个线程且不设上限时，一批慢连接（每条最多挂 15 秒）
     * 就能把线程数拖到失控；超出名额的连接直接关闭，不排队。
     */
    private val permits = Semaphore(MAX_CONNECTIONS)

    /** 在途连接；stop 时逐个关闭，避免停服后还有线程在读写旧连接 */
    private val active: MutableSet<Socket> = ConcurrentHashMap.newKeySet()

    /** @return 实际监听端口（传 0 时由系统分配） */
    @Synchronized
    fun start(): Int {
        stopInternal()
        val socket = ServerSocket()
        socket.reuseAddress = true
        socket.bind(InetSocketAddress(host, port))
        serverSocket = socket
        running.set(true)
        val thread = Thread({
            while (running.get()) {
                val client = try {
                    socket.accept()
                } catch (_: SocketException) {
                    break
                } catch (_: Exception) {
                    if (!running.get()) break else continue
                }
                if (!permits.tryAcquire()) {
                    runCatching { client.close() }
                    continue
                }
                active += client
                try {
                    Thread({
                        try {
                            serve(client)
                        } finally {
                            active -= client
                            permits.release()
                        }
                    }, "lifeboard-proxy-conn").apply { isDaemon = true }.start()
                } catch (_: Throwable) {
                    // 线程起不来（资源耗尽）：归还名额并关闭连接，接收循环继续
                    active -= client
                    permits.release()
                    runCatching { client.close() }
                }
            }
        }, "lifeboard-proxy-accept")
        thread.isDaemon = true
        acceptThread = thread
        thread.start()
        return socket.localPort
    }

    @Synchronized
    fun stop() = stopInternal()

    private fun stopInternal() {
        running.set(false)
        runCatching { serverSocket?.close() }
        serverSocket = null
        acceptThread?.let { runCatching { it.join(500) } }
        acceptThread = null
        // 关掉在途连接：阻塞在 read 上的连接线程会立刻抛异常退出并归还名额
        active.toList().forEach { runCatching { it.close() } }
        active.clear()
    }

    private fun serve(socket: Socket) {
        socket.use { client ->
            client.soTimeout = SOCKET_TIMEOUT_MS
            val input = BufferedInputStream(client.getInputStream())
            val request = try {
                readRequest(client, input)
            } catch (_: BodyTooLarge) {
                // 先把已经发出的请求体读掉再回应：直接关闭会让客户端在写 1 MiB
                // 时收到 RST，看到的是一句 IOException 而不是 413
                drain(input)
                runCatching {
                    writeResponse(
                        client.getOutputStream(),
                        jsonResponse(413, """{"ok":false,"error":"请求体超过 1 MiB"}"""),
                    )
                }
                return
            } catch (_: Exception) {
                return
            }
            val response = try {
                handler(request)
            } catch (_: Exception) {
                jsonResponse(500, """{"ok":false,"error":"代理内部错误"}""")
            }
            runCatching { writeResponse(client.getOutputStream(), response) }
        }
    }

    private fun drain(input: InputStream) {
        val buffer = ByteArray(16 * 1024)
        var remaining = MAX_DRAIN_BYTES
        while (remaining > 0) {
            val read = try {
                input.read(buffer, 0, minOf(buffer.size, remaining))
            } catch (_: Exception) {
                return
            }
            if (read == -1) return
            remaining -= read
        }
    }

    private fun readRequest(socket: Socket, input: BufferedInputStream): MiniHttpRequest {
        val requestLine = readLine(input) ?: throw IllegalStateException("空请求")
        val parts = requestLine.split(' ').filter { it.isNotEmpty() }
        if (parts.size < 2) throw IllegalStateException("请求行不合法")
        val method = parts[0].uppercase()
        val path = parts[1].substringBefore('?')

        val headers = LinkedHashMap<String, String>()
        var count = 0
        while (true) {
            val line = readLine(input) ?: break
            if (line.isEmpty()) break
            if (++count > MAX_HEADER_LINES) throw IllegalStateException("请求头过多")
            val index = line.indexOf(':')
            if (index <= 0) continue
            headers[line.substring(0, index).trim().lowercase()] = line.substring(index + 1).trim()
        }

        val length = headers["content-length"]?.toIntOrNull() ?: 0
        if (length > MAX_BODY_BYTES) throw BodyTooLarge()
        val body = if (length > 0) readExactly(input, length) else ByteArray(0)
        return MiniHttpRequest(
            method = method,
            path = path,
            headers = headers,
            body = body,
            remoteAddress = socket.inetAddress?.hostAddress.orEmpty(),
        )
    }

    private fun readLine(input: BufferedInputStream): String? {
        val builder = StringBuilder()
        while (true) {
            val value = input.read()
            if (value == -1) return if (builder.isEmpty()) null else builder.toString()
            if (value == '\n'.code) return builder.toString().removeSuffix("\r")
            if (builder.length >= MAX_LINE_CHARS) throw IllegalStateException("请求行过长")
            builder.append(value.toChar())
        }
    }

    private fun readExactly(input: InputStream, length: Int): ByteArray {
        val bytes = ByteArray(length)
        var offset = 0
        while (offset < length) {
            val read = input.read(bytes, offset, length - offset)
            if (read == -1) throw IllegalStateException("请求体被截断")
            offset += read
        }
        return bytes
    }

    private fun writeResponse(output: OutputStream, response: MiniHttpResponse) {
        val header = buildString {
            append("HTTP/1.1 ${response.status} ${reasonOf(response.status)}\r\n")
            append("Content-Length: ${response.body.size}\r\n")
            append("Connection: close\r\n")
            response.headers.forEach { (key, value) -> append("$key: $value\r\n") }
            append("\r\n")
        }
        output.write(header.toByteArray(Charsets.ISO_8859_1))
        if (response.body.isNotEmpty()) output.write(response.body)
        output.flush()
    }

    private fun jsonResponse(status: Int, json: String): MiniHttpResponse = MiniHttpResponse(
        status = status,
        headers = mapOf("Content-Type" to "application/json; charset=utf-8"),
        body = json.toByteArray(Charsets.UTF_8),
    )

    private fun reasonOf(status: Int): String = when (status) {
        200 -> "OK"
        204 -> "No Content"
        400 -> "Bad Request"
        401 -> "Unauthorized"
        403 -> "Forbidden"
        404 -> "Not Found"
        405 -> "Method Not Allowed"
        413 -> "Payload Too Large"
        500 -> "Internal Server Error"
        else -> "Status"
    }

    private class BodyTooLarge : Exception()

    private companion object {
        const val MAX_BODY_BYTES = 1024 * 1024
        const val MAX_DRAIN_BYTES = 2 * 1024 * 1024
        const val MAX_LINE_CHARS = 8 * 1024
        const val MAX_HEADER_LINES = 100
        const val SOCKET_TIMEOUT_MS = 15_000
        const val MAX_CONNECTIONS = 32
    }
}
