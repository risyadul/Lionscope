package io.github.risyadul.lionscope

import io.github.risyadul.lionscope.hooks.UrlHooks
import io.github.risyadul.lionscope.probe.TimelineRecorder
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.SocketPolicy
import org.junit.After
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNotSame
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.io.ByteArrayOutputStream
import java.io.DataInputStream
import java.io.File
import java.io.FileNotFoundException
import java.io.IOException
import java.net.ConnectException
import java.net.HttpURLConnection
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.JarURLConnection
import java.net.ProtocolException
import java.net.Proxy
import java.net.ServerSocket
import java.net.SocketTimeoutException
import java.net.URL
import java.security.KeyStore
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.TimeUnit
import java.util.zip.GZIPOutputStream
import java.util.zip.ZipEntry
import java.util.zip.ZipOutputStream
import javax.net.ssl.HostnameVerifier
import javax.net.ssl.HttpsURLConnection
import javax.net.ssl.KeyManagerFactory
import javax.net.ssl.SSLContext
import javax.net.ssl.TrustManagerFactory

/**
 * Headless JVM MockWebServer tests for automatic `HttpURLConnection` / `HttpsURLConnection` capture, `UrlHooks`,
 * bounded tee streams, unclosed stream handling, non-HTTP passthrough, semantic API spans, and package/host exclusions
 * across both `HttpURLConnection` and `OkHttp` (issue #78, ADR 0005).
 */
class UrlConnectionCaptureTest {

    private val servers = ArrayList<MockWebServer>()
    private val captures = ArrayList<NetworkCapture>()

    @After
    fun tearDown() {
        for (capture in captures) {
            capture.closePendingReaper()
        }
        captures.clear()
        for (server in servers) {
            try {
                server.shutdown()
            } catch (_: Exception) {
                // Best-effort cleanup.
            }
        }
        servers.clear()
    }

    private fun startServer(host: String = "127.0.0.1"): MockWebServer =
        MockWebServer().apply { start(InetAddress.getByName(host), 0) }.also { servers += it }

    private fun newCapture(
        version: Int = DEVICE_PROTOCOL_V16,
        active: Boolean = true,
        excludedHosts: Set<String> = emptySet(),
        excludedPackages: Set<String> = emptySet(),
        libraryResolver: (String?) -> String? = { null },
        recorder: TimelineRecorder? = null,
        maxPendingUrlExchanges: Int = PendingUrlExchanges.DEFAULT_MAX_PENDING,
        idleHeadersTimeoutMs: Long = PendingUrlExchanges.DEFAULT_IDLE_HEADERS_TIMEOUT_MS,
        nanoTime: () -> Long = System::nanoTime,
        onRawRequest: ((HttpRequestRecord) -> Unit)? = null,
        onRawResponse: ((HttpResponseRecord) -> Unit)? = null,
    ): Pair<NetworkCapture, FakeLink> {
        val link = FakeLink()
        val logs = CopyOnWriteArrayList<String>()
        val capture = NetworkCapture(
            nanoTime = nanoTime,
            log = { _, msg -> logs += msg },
            excludedHostsProvider = { excludedHosts },
            excludedPackagesProvider = { excludedPackages },
            libraryResolver = libraryResolver,
            semanticSpansProvider = { recorder?.semanticSpans },
            maxPendingUrlExchanges = maxPendingUrlExchanges,
            idleHeadersTimeoutMs = idleHeadersTimeoutMs,
            onRawRequest = onRawRequest,
            onRawResponse = onRawResponse,
        ).also { captures += it }
        capture.attach(link)
        if (active) {
            link.welcome(true, version = version, inspectOnly = false, proven = true)
        }
        return capture to link
    }

    private fun FakeLink.messages(type: String): List<Map<*, *>> =
        v7Lines.map { TestJson.parse(it) as Map<*, *> }.filter { it["type"] == type }

    private fun Map<*, *>.body(): Map<*, *> = this["body"] as Map<*, *>

    private fun Map<*, *>.headers(): List<Pair<Any?, Any?>> =
        (this["headers"] as List<*>).map { (it as List<*>)[0] to it[1] }

    @Test
    fun recordsHttpGetWithHeadersBodiesTimingsProtocol14OriginalValuesAndProtocol16Lib() {
        val server = startServer()
        val body = "{\"items\":[1,2,3],\"token\":\"synthetic\"}"
        server.enqueue(
            MockResponse()
                .setResponseCode(200)
                .setHeader("Content-Type", "application/json; charset=utf-8")
                .addHeader("Set-Cookie", "sid=synthetic")
                .setBody(body),
        )
        val (capture, link) = newCapture(
            version = DEVICE_PROTOCOL_V16,
            libraryResolver = { cls -> if (cls == "com.vendor.sdk.Client") "com.vendor:sdk" else null },
        )
        val url = server.url("/v1/items?token=synthetic").toUrl()
        val raw = url.openConnection()
        val conn = UrlConnectionCapture.wrap(raw, capture, callerClassOverride = "com.vendor.sdk.Client") as HttpURLConnection
        assertTrue(conn is LionscopeHttpURLConnection)

        conn.requestMethod = "GET"
        conn.setRequestProperty("Accept", "application/json")
        conn.setRequestProperty("Authorization", "Bearer synthetic")
        conn.addRequestProperty("X-Multi", "a")
        conn.addRequestProperty("X-Multi", "b")

        assertEquals(200, conn.responseCode)
        assertEquals("OK", conn.responseMessage)
        assertEquals(body, conn.inputStream.bufferedReader().use { it.readText() })
        conn.disconnect()

        val req = link.messages("httpRequest").single()
        assertEquals("GET", req["method"])
        assertEquals(url.toString(), req["url"])
        assertEquals("com.vendor:sdk", req["lib"])
        assertEquals(true, req["requestComplete"])
        assertTrue(req.headers().contains("Accept" to "application/json"))
        assertTrue(req.headers().contains("Authorization" to "Bearer synthetic"))
        assertTrue(req.headers().contains("X-Multi" to "a"))
        assertTrue(req.headers().contains("X-Multi" to "b"))
        assertNull(req["body"])

        val res = link.messages("httpResponse").single()
        assertEquals(200.0, res["status"])
        assertEquals("http/1.1", res["protocol"])
        assertTrue(res.headers().contains("Set-Cookie" to "sid=synthetic"))
        assertEquals(body, res.body()["text"])
        assertEquals(body.length.toDouble(), res.body()["size"])
        assertEquals(false, res.body()["truncated"])
        assertNull(res.body()["omitted"])
        assertTrue((res["headersMs"] as Double) <= (res["durationMs"] as Double))
        assertNull(res["error"])
    }

    @Test
    fun legacyProtocol7RedactsCredentialsAndOmitsProtocol16Lib() {
        val server = startServer()
        server.enqueue(
            MockResponse()
                .setHeader("Content-Type", "application/json")
                .addHeader("Set-Cookie", "sid=secret")
                .setBody("{\"password\":\"secret\"}"),
        )
        val (capture, link) = newCapture(
            version = DEVICE_PROTOCOL_V7,
            libraryResolver = { "com.vendor:sdk" },
        )
        val url = server.url("/login?token=abc").toUrl()
        val conn = UrlConnectionCapture.wrap(url.openConnection(), capture, callerClassOverride = "com.vendor.sdk.Auth") as HttpURLConnection
        conn.setRequestProperty("Authorization", "Bearer abc")
        assertEquals(200, conn.responseCode)
        conn.inputStream.use { it.readBytes() }

        val req = link.messages("httpRequest").single()
        assertTrue(req["url"].toString().endsWith("/login?token=$HTTP_REDACTED"))
        assertTrue(req.headers().contains("Authorization" to HTTP_REDACTED))
        assertNull(req["lib"])

        val res = link.messages("httpResponse").single()
        assertTrue(res.headers().contains("Set-Cookie" to HTTP_REDACTED))
        assertEquals("{\"password\":\"$HTTP_REDACTED\"}", res.body()["text"])
    }

    @Test
    fun recordsHttpsAndDelegatesAllHttpsOnlyMethods() {
        val ssl = createSelfSignedLocalhostSslContext()
        val server = startServer()
        server.useHttps(ssl.socketFactory, false)
        server.enqueue(
            MockResponse()
                .setHeader("Content-Type", "application/json")
                .setBody("{\"secure\":true}"),
        )
        val (capture, link) = newCapture(version = DEVICE_PROTOCOL_V16)

        val url = server.url("/secure").toUrl()
        val conn = UrlConnectionCapture.wrap(url.openConnection(), capture) as HttpsURLConnection
        assertTrue(conn is LionscopeHttpsURLConnection)

        val factory = ssl.socketFactory
        val verifier = HostnameVerifier { hostname, _ -> hostname == "127.0.0.1" || hostname == "localhost" }
        conn.sslSocketFactory = factory
        conn.hostnameVerifier = verifier
        assertSame(factory, conn.sslSocketFactory)
        assertSame(verifier, conn.hostnameVerifier)

        assertEquals(200, conn.responseCode)
        assertNotNull(conn.cipherSuite)
        assertTrue(conn.serverCertificates.isNotEmpty())
        assertNotNull(conn.peerPrincipal)
        // Client cert is absent in one-way TLS; getter delegates without throwing.
        assertNull(conn.localCertificates)
        assertNull(conn.localPrincipal)
        assertEquals("{\"secure\":true}", conn.inputStream.bufferedReader().use { it.readText() })
        conn.disconnect()

        val req = link.messages("httpRequest").single()
        assertTrue(req["url"].toString().startsWith("https://"))
        val res = link.messages("httpResponse").single()
        assertEquals(200.0, res["status"])
        assertEquals("{\"secure\":true}", res.body()["text"])
    }

    @Test
    fun recordsProxyConnectionAndDelegatesUsingProxy() {
        val proxyServer = startServer()
        proxyServer.enqueue(
            MockResponse()
                .setHeader("Content-Type", "text/plain")
                .setBody("via-proxy"),
        )
        val (capture, link) = newCapture(version = DEVICE_PROTOCOL_V16)

        val target = URL("http://example.invalid/proxy-test")
        val proxy = Proxy(Proxy.Type.HTTP, InetSocketAddress("127.0.0.1", proxyServer.port))
        val conn = UrlConnectionCapture.wrap(target.openConnection(proxy), capture) as HttpURLConnection

        assertEquals(200, conn.responseCode)
        assertTrue("Expected usingProxy() to delegate true", conn.usingProxy())
        assertEquals("via-proxy", conn.inputStream.bufferedReader().use { it.readText() })
        conn.disconnect()

        val recorded = proxyServer.takeRequest()
        assertTrue("Proxy should receive absolute URI or path: ${recorded.requestLine}", recorded.requestLine.contains("/proxy-test"))

        val req = link.messages("httpRequest").single()
        assertEquals("http://example.invalid/proxy-test", req["url"])
        val res = link.messages("httpResponse").single()
        assertEquals(200.0, res["status"])
        assertEquals("via-proxy", res.body()["text"])
    }

    @Test
    fun openStreamRoutesThroughWrappedConnectionAndCapturesSuccessAndErrors() {
        val server = startServer()
        server.enqueue(MockResponse().setHeader("Content-Type", "text/plain").setBody("stream-ok"))
        server.enqueue(MockResponse().setResponseCode(404).setHeader("Content-Type", "text/plain").setBody("not found"))

        val link = FakeLink()
        val prevActive = NetworkCapture.shared.isActive
        assertFalse("Expected NetworkCapture.shared inactive before test", prevActive)
        NetworkCapture.shared.attach(link)
        link.welcome(true, version = DEVICE_PROTOCOL_V16, inspectOnly = false, proven = true)
        try {
            // 1. Success via UrlHooks.openStream, read to EOF WITHOUT closing the stream.
            val stream = UrlHooks.openStream(server.url("/open-stream").toUrl())
            val out = ByteArrayOutputStream()
            val buf = ByteArray(16)
            while (true) {
                val n = stream.read(buf)
                if (n == -1) break
                out.write(buf, 0, n)
            }
            assertEquals("stream-ok", out.toString("UTF-8"))

            // 2. 404 via UrlHooks.openStream throws FileNotFoundException AND finalizes httpResponse (never pending).
            try {
                UrlHooks.openStream(server.url("/missing").toUrl())
                fail("Expected FileNotFoundException on 404 openStream")
            } catch (_: FileNotFoundException) {
                // Expected.
            }

            val reqs = link.messages("httpRequest")
            val ress = link.messages("httpResponse")
            assertEquals(2, reqs.size)
            assertEquals(2, ress.size)

            assertEquals(200.0, ress[0]["status"])
            assertEquals("stream-ok", ress[0].body()["text"])
            assertEquals(false, ress[0].body()["truncated"])

            assertEquals(404.0, ress[1]["status"])
            assertNull(ress[1]["error"])
        } finally {
            link.welcome(false)
        }
    }

    @Test
    fun chunkedAndFixedLengthStreamingModesPreserveWireFramingAndCapTeeBodies() {
        val server = startServer()
        server.enqueue(MockResponse().setHeader("Content-Type", "text/plain").setBody("chunked-ack"))
        server.enqueue(MockResponse().setHeader("Content-Type", "text/plain").setBody("fixed-int-ack"))
        server.enqueue(MockResponse().setHeader("Content-Type", "text/plain").setBody("fixed-long-ack"))
        val (capture, link) = newCapture(version = DEVICE_PROTOCOL_V16)

        // 1. Chunked streaming mode with > 64 KiB payload.
        val largePayload = "a".repeat(MAX_HTTP_BODY_BYTES + 1024)
        val chunkedConn = UrlConnectionCapture.wrap(server.url("/chunked").toUrl().openConnection(), capture) as HttpURLConnection
        chunkedConn.requestMethod = "POST"
        chunkedConn.doOutput = true
        chunkedConn.setRequestProperty("Content-Type", "text/plain")
        chunkedConn.setChunkedStreamingMode(4096)
        chunkedConn.outputStream.use { it.write(largePayload.toByteArray(Charsets.UTF_8)) }
        assertEquals(200, chunkedConn.responseCode)
        assertEquals("chunked-ack", chunkedConn.inputStream.bufferedReader().use { it.readText() })

        val serverChunked = server.takeRequest()
        assertEquals("chunked", serverChunked.getHeader("Transfer-Encoding")?.lowercase())
        assertEquals(largePayload.length.toLong(), serverChunked.bodySize)
        assertEquals(largePayload, serverChunked.body.readUtf8())

        // 2. Fixed-length streaming mode (int overload) with implicit GET -> POST upgrade.
        val fixedBody = "{\"mode\":\"fixed-int\"}".toByteArray(Charsets.UTF_8)
        val fixedIntConn = UrlConnectionCapture.wrap(server.url("/fixed-int").toUrl().openConnection(), capture) as HttpURLConnection
        fixedIntConn.doOutput = true
        fixedIntConn.setRequestProperty("Content-Type", "application/json")
        fixedIntConn.setFixedLengthStreamingMode(fixedBody.size)
        fixedIntConn.outputStream.use { it.write(fixedBody) }
        assertEquals(200, fixedIntConn.responseCode)
        assertEquals("fixed-int-ack", fixedIntConn.inputStream.bufferedReader().use { it.readText() })

        val serverFixedInt = server.takeRequest()
        assertEquals("POST", serverFixedInt.method)
        assertEquals(fixedBody.size.toString(), serverFixedInt.getHeader("Content-Length"))
        assertArrayEquals(fixedBody, serverFixedInt.body.readByteArray())

        // 3. Fixed-length streaming mode (long overload).
        val fixedLongBody = "{\"mode\":\"fixed-long\"}".toByteArray(Charsets.UTF_8)
        val fixedLongConn = UrlConnectionCapture.wrap(server.url("/fixed-long").toUrl().openConnection(), capture) as HttpURLConnection
        fixedLongConn.requestMethod = "PUT"
        fixedLongConn.doOutput = true
        fixedLongConn.setRequestProperty("Content-Type", "application/json")
        fixedLongConn.setFixedLengthStreamingMode(fixedLongBody.size.toLong())
        fixedLongConn.outputStream.use { it.write(fixedLongBody) }
        assertEquals(200, fixedLongConn.responseCode)
        assertEquals("fixed-long-ack", fixedLongConn.inputStream.bufferedReader().use { it.readText() })

        val serverFixedLong = server.takeRequest()
        assertEquals("PUT", serverFixedLong.method)
        assertEquals(fixedLongBody.size.toString(), serverFixedLong.getHeader("Content-Length"))

        val reqs = link.messages("httpRequest")
        assertEquals(3, reqs.size)

        // Chunked request body was capped at 64 KiB with exact full size and truncated = true.
        assertEquals("POST", reqs[0]["method"])
        assertEquals(largePayload.length.toDouble(), reqs[0].body()["size"])
        assertEquals(true, reqs[0].body()["truncated"])
        assertEquals(MAX_HTTP_BODY_BYTES, (reqs[0].body()["text"] as String).length)
        assertEquals(false, reqs[0]["requestComplete"])

        // Fixed-length requests captured in full.
        assertEquals("POST", reqs[1]["method"])
        assertEquals("{\"mode\":\"fixed-int\"}", reqs[1].body()["text"])
        assertEquals(false, reqs[1].body()["truncated"])
        assertEquals(true, reqs[1]["requestComplete"])

        assertEquals("PUT", reqs[2]["method"])
        assertEquals("{\"mode\":\"fixed-long\"}", reqs[2].body()["text"])
        assertEquals(false, reqs[2].body()["truncated"])
    }

    @Test
    fun handlesErrorStreamsBodilessStreamingBinaryGzipAndTruncatedResponses() {
        val server = startServer()
        // 1. 500 with errorStream body.
        server.enqueue(MockResponse().setResponseCode(500).setHeader("Content-Type", "application/json").setBody("{\"err\":\"boom\"}"))
        // 2. 204 No Content (bodiless).
        server.enqueue(MockResponse().setResponseCode(204))
        // 3. SSE text/event-stream (streaming).
        server.enqueue(MockResponse().setHeader("Content-Type", "text/event-stream").setBody("data: hi\n\n"))
        // 4. Binary image/png (omitted = type).
        server.enqueue(MockResponse().setHeader("Content-Type", "image/png").setBody(okio.Buffer().write(byteArrayOf(1, 2, 3, 4))))
        // 5. Gzip response body (explicit Accept-Encoding: gzip).
        val gzipBytes = ByteArrayOutputStream().also { baos ->
            GZIPOutputStream(baos).use { it.write("{\"zipped\":true}".toByteArray(Charsets.UTF_8)) }
        }.toByteArray()
        server.enqueue(
            MockResponse()
                .setHeader("Content-Type", "application/json")
                .setHeader("Content-Encoding", "gzip")
                .setBody(okio.Buffer().write(gzipBytes)),
        )
        // 6. Unsupported encoding (br -> omitted = encoding).
        server.enqueue(
            MockResponse()
                .setHeader("Content-Type", "application/json")
                .setHeader("Content-Encoding", "br")
                .setBody("compressed"),
        )

        val (capture, link) = newCapture(version = DEVICE_PROTOCOL_V16)

        // 1. 500 error stream
        val errConn = UrlConnectionCapture.wrap(server.url("/err").toUrl().openConnection(), capture) as HttpURLConnection
        assertEquals(500, errConn.responseCode)
        try {
            errConn.inputStream
            fail("Expected IOException for 500 inputStream")
        } catch (_: IOException) {
            // Expected.
        }
        assertEquals("{\"err\":\"boom\"}", errConn.errorStream!!.bufferedReader().use { it.readText() })

        // 2. 204 bodiless -> finishes at headers without calling inputStream.
        val noContent = UrlConnectionCapture.wrap(server.url("/empty").toUrl().openConnection(), capture) as HttpURLConnection
        assertEquals(204, noContent.responseCode)

        // 3. SSE -> finishes at headers with omitted = streaming.
        val sse = UrlConnectionCapture.wrap(server.url("/events").toUrl().openConnection(), capture) as HttpURLConnection
        assertEquals(200, sse.responseCode)
        sse.inputStream.close()

        // 4. Binary image -> omitted = type.
        val img = UrlConnectionCapture.wrap(server.url("/img.png").toUrl().openConnection(), capture) as HttpURLConnection
        assertEquals(4, img.inputStream.use { it.readBytes() }.size)

        // 5. Gzip -> decoded cleanly.
        val gz = UrlConnectionCapture.wrap(server.url("/gz").toUrl().openConnection(), capture) as HttpURLConnection
        gz.setRequestProperty("Accept-Encoding", "gzip")
        assertArrayEquals(gzipBytes, gz.inputStream.use { it.readBytes() })

        // 6. Brotli -> omitted = encoding.
        val br = UrlConnectionCapture.wrap(server.url("/br").toUrl().openConnection(), capture) as HttpURLConnection
        br.setRequestProperty("Accept-Encoding", "br")
        br.inputStream.use { it.readBytes() }

        val ress = link.messages("httpResponse")
        assertEquals(6, ress.size)

        assertEquals(500.0, ress[0]["status"])
        assertEquals("{\"err\":\"boom\"}", ress[0].body()["text"])
        assertNull(ress[0]["error"])

        assertEquals(204.0, ress[1]["status"])
        assertEquals(0.0, ress[1].body()["size"])
        assertNull(ress[1].body()["text"])

        assertEquals("streaming", ress[2].body()["omitted"])

        assertEquals("type", ress[3].body()["omitted"])
        assertEquals(4.0, ress[3].body()["size"])

        assertEquals("{\"zipped\":true}", ress[4].body()["text"])
        assertNull(ress[4].body()["omitted"])

        assertEquals("encoding", ress[5].body()["omitted"])
    }

    @Test
    fun handlesUnclosedStreamsExactContentLengthReadAndDisconnectWithoutClose() {
        val server = startServer()
        server.enqueue(MockResponse().setHeader("Content-Type", "text/plain").setBody("exact-len"))
        server.enqueue(MockResponse().setHeader("Content-Type", "text/plain").setBody("0123456789abcdef"))
        server.enqueue(MockResponse().setHeader("Content-Type", "text/plain").setBody("unclosed-out-ok"))
        val (capture, link) = newCapture(version = DEVICE_PROTOCOL_V16)

        // 1. Read exact Content-Length bytes via readFully without calling read() again or close().
        val exactConn = UrlConnectionCapture.wrap(server.url("/exact").toUrl().openConnection(), capture) as HttpURLConnection
        val buf = ByteArray("exact-len".length)
        DataInputStream(exactConn.inputStream).readFully(buf)
        assertEquals("exact-len", String(buf, Charsets.UTF_8))

        // 2. Partial read without close(), then disconnect() finishes the response as truncated.
        val partialConn = UrlConnectionCapture.wrap(server.url("/partial").toUrl().openConnection(), capture) as HttpURLConnection
        val first4 = ByteArray(4)
        assertEquals(4, partialConn.inputStream.read(first4))
        assertEquals("0123", String(first4, Charsets.UTF_8))
        partialConn.disconnect()

        // 3. OutputStream written without calling close(), then getResponseCode() still emits httpRequest with body.
        val unclosedOutConn = UrlConnectionCapture.wrap(server.url("/unclosed-out").toUrl().openConnection(), capture) as HttpURLConnection
        unclosedOutConn.requestMethod = "POST"
        unclosedOutConn.doOutput = true
        unclosedOutConn.setRequestProperty("Content-Type", "text/plain")
        val outStream = unclosedOutConn.outputStream
        outStream.write("hello-no-close".toByteArray(Charsets.UTF_8))
        outStream.flush()
        assertEquals(200, unclosedOutConn.responseCode)
        assertEquals("unclosed-out-ok", unclosedOutConn.inputStream.bufferedReader().use { it.readText() })

        val reqs = link.messages("httpRequest")
        val ress = link.messages("httpResponse")
        assertEquals(3, reqs.size)
        assertEquals(3, ress.size)

        assertEquals("exact-len", ress[0].body()["text"])
        assertEquals(false, ress[0].body()["truncated"])

        assertEquals("0123", ress[1].body()["text"])
        assertEquals(16.0, ress[1].body()["size"])
        assertEquals(true, ress[1].body()["truncated"])

        assertEquals("hello-no-close", reqs[2].body()["text"])
        assertEquals("unclosed-out-ok", ress[2].body()["text"])
    }

    @Test
    fun recordsConnectionRefusedAndReadTimeoutFailuresAndRethrowsOriginalExceptions() {
        val (capture, link) = newCapture(version = DEVICE_PROTOCOL_V16)

        // 1. Connection refused on an unused local port.
        val unusedPort = ServerSocket(0, 1, InetAddress.getByName("127.0.0.1")).use { it.localPort }
        val refusedConn = UrlConnectionCapture.wrap(URL("http://127.0.0.1:$unusedPort/refused").openConnection(), capture) as HttpURLConnection
        refusedConn.connectTimeout = 2000
        try {
            refusedConn.responseCode
            fail("Expected ConnectException")
        } catch (_: ConnectException) {
            // Expected.
        }

        // 2. Read timeout.
        val server = startServer()
        server.enqueue(MockResponse().setSocketPolicy(SocketPolicy.NO_RESPONSE))
        val timeoutConn = UrlConnectionCapture.wrap(server.url("/slow").toUrl().openConnection(), capture) as HttpURLConnection
        timeoutConn.readTimeout = 150
        try {
            timeoutConn.responseCode
            fail("Expected SocketTimeoutException")
        } catch (_: SocketTimeoutException) {
            // Expected.
        }

        val reqs = link.messages("httpRequest")
        val ress = link.messages("httpResponse")
        assertEquals(2, reqs.size)
        assertEquals(2, ress.size)

        val err0 = ress[0]["error"] as Map<*, *>
        assertEquals("connection", err0["kind"])
        assertNull(ress[0]["status"])

        val err1 = ress[1]["error"] as Map<*, *>
        assertEquals("timeout", err1["kind"])
        assertNull(ress[1]["status"])
    }

    @Test
    fun leavesFileAndJarUrlsAndInactiveCaptureUntouchedAndNeverDoubleWraps() {
        val (capture, link) = newCapture(version = DEVICE_PROTOCOL_V16)

        // 1. file: URL untouched.
        val tempFile = File.createTempFile("lionscope-file-url", ".txt").apply {
            deleteOnExit()
            writeText("local-file-content")
        }
        val fileUrl = tempFile.toURI().toURL()
        val rawFileConn = fileUrl.openConnection()
        val wrappedFileConn = UrlConnectionCapture.wrap(rawFileConn, capture)!!
        assertSame(rawFileConn, wrappedFileConn)
        assertFalse(wrappedFileConn is LionscopeUrlConnection)
        assertEquals("local-file-content", wrappedFileConn.getInputStream().bufferedReader().use { it.readText() })

        // 2. jar: URL untouched.
        val tempJar = File.createTempFile("lionscope-jar-url", ".jar").apply { deleteOnExit() }
        ZipOutputStream(tempJar.outputStream()).use { zos ->
            zos.putNextEntry(ZipEntry("hello.txt"))
            zos.write("jar-entry-content".toByteArray(Charsets.UTF_8))
            zos.closeEntry()
        }
        val jarUrl = URL("jar:${tempJar.toURI().toURL()}!/hello.txt")
        val rawJarConn = jarUrl.openConnection()
        val wrappedJarConn = UrlConnectionCapture.wrap(rawJarConn, capture)!!
        assertSame(rawJarConn, wrappedJarConn)
        assertTrue(wrappedJarConn is JarURLConnection)
        assertFalse(wrappedJarConn is LionscopeUrlConnection)
        assertEquals("jar-entry-content", wrappedJarConn.getInputStream().bufferedReader().use { it.readText() })
        assertTrue(link.v7Lines.isEmpty())

        // 3. Already-wrapped HttpURLConnection is never double-wrapped.
        val server = startServer()
        val httpRaw = server.url("/idempotent").toUrl().openConnection()
        val wrappedOnce = UrlConnectionCapture.wrap(httpRaw, capture)!!
        assertNotSame(httpRaw, wrappedOnce)
        assertSame(wrappedOnce, UrlConnectionCapture.wrap(wrappedOnce, capture))

        // 4. Inactive capture returns the original unwrapped connection.
        val (inactiveCapture, _) = newCapture(active = false)
        val rawInactive = server.url("/off").toUrl().openConnection()
        assertSame(rawInactive, UrlConnectionCapture.wrap(rawInactive, inactiveCapture))
    }

    @Test
    fun excludesHostsAsMetadataOnlyForBothHttpUrlConnectionAndOkHttp() {
        val server = startServer()
        server.enqueue(MockResponse().setHeader("Content-Type", "application/json").setBody("{\"secret\":\"url\"}"))
        server.enqueue(MockResponse().setHeader("Content-Type", "application/json").setBody("{\"secret\":\"okhttp\"}"))

        // Exclude MockWebServer's actual host (case-insensitive / normalized) -> metadata only, zero body text!
        val targetHost = server.url("/").host
        val (capture, link) = newCapture(
            version = DEVICE_PROTOCOL_V16,
            excludedHosts = setOf(targetHost.uppercase()),
        )

        // 1. HttpURLConnection
        val urlConn = UrlConnectionCapture.wrap(server.url("/telemetry").toUrl().openConnection(), capture) as HttpURLConnection
        urlConn.requestMethod = "POST"
        urlConn.doOutput = true
        urlConn.setRequestProperty("Content-Type", "application/json")
        urlConn.setRequestProperty("X-Tag", "meta-kept")
        urlConn.outputStream.use { it.write("{\"event\":\"click\"}".toByteArray(Charsets.UTF_8)) }
        assertEquals(200, urlConn.responseCode)
        assertEquals("{\"secret\":\"url\"}", urlConn.inputStream.bufferedReader().use { it.readText() })

        // 2. OkHttp
        val client = OkHttpClient.Builder()
            .readTimeout(5, TimeUnit.SECONDS)
            .addInterceptor(LionscopeOkHttpInterceptor(capture))
            .build()
        val okReq = Request.Builder()
            .url(server.url("/telemetry-okhttp"))
            .header("X-Tag", "ok-meta")
            .post("{\"event\":\"tap\"}".toRequestBody("application/json".toMediaType()))
            .build()
        client.newCall(okReq).execute().use { resp ->
            assertEquals(200, resp.code)
            assertEquals("{\"secret\":\"okhttp\"}", resp.body!!.string())
        }

        val reqs = link.messages("httpRequest")
        val ress = link.messages("httpResponse")
        assertEquals(2, reqs.size)
        assertEquals(2, ress.size)

        // HttpURLConnection metadata kept, bodies stripped.
        assertEquals("POST", reqs[0]["method"])
        assertTrue(reqs[0].headers().contains("X-Tag" to "meta-kept"))
        assertEquals("{\"event\":\"click\"}".length.toDouble(), reqs[0].body()["size"])
        assertNull(reqs[0].body()["text"])
        assertEquals(false, reqs[0].body()["truncated"])
        assertNull(reqs[0].body()["omitted"])
        assertEquals(false, reqs[0]["requestComplete"])

        assertEquals(200.0, ress[0]["status"])
        assertEquals("{\"secret\":\"url\"}".length.toDouble(), ress[0].body()["size"])
        assertNull(ress[0].body()["text"])
        assertEquals(false, ress[0].body()["truncated"])
        assertNull(ress[0].body()["omitted"])

        // OkHttp metadata kept, bodies stripped.
        assertEquals("POST", reqs[1]["method"])
        assertTrue(reqs[1].headers().contains("X-Tag" to "ok-meta"))
        assertEquals("{\"event\":\"tap\"}".length.toDouble(), reqs[1].body()["size"])
        assertNull(reqs[1].body()["text"])
        assertEquals(false, reqs[1].body()["truncated"])
        assertNull(reqs[1].body()["omitted"])
        assertEquals(false, reqs[1]["requestComplete"])

        assertEquals(200.0, ress[1]["status"])
        assertEquals("{\"secret\":\"okhttp\"}".length.toDouble(), ress[1].body()["size"])
        assertNull(ress[1].body()["text"])
        assertEquals(false, ress[1].body()["truncated"])
        assertNull(ress[1].body()["omitted"])
    }

    @Test
    fun hostExclusionSupportsWildcardSubdomainsAndCaseInsensitivity() {
        val patterns = NetworkExclusions.normalizeHostPatterns(
            listOf("Telemetry.Example.COM.", "*.analytics.example.org", ".metrics.internal"),
        )
        assertTrue(NetworkExclusions.isHostExcluded("telemetry.example.com", patterns))
        assertTrue(NetworkExclusions.isHostExcluded("TELEMETRY.EXAMPLE.COM.", patterns))
        assertFalse(NetworkExclusions.isHostExcluded("sub.telemetry.example.com", patterns))

        assertTrue(NetworkExclusions.isHostExcluded("ingest.analytics.example.org", patterns))
        assertTrue(NetworkExclusions.isHostExcluded("eu.ingest.analytics.example.org", patterns))
        assertFalse(NetworkExclusions.isHostExcluded("analytics.example.org", patterns))
        assertFalse(NetworkExclusions.isHostExcluded("evilanalytics.example.org", patterns))

        assertTrue(NetworkExclusions.isHostExcluded("a.metrics.internal", patterns))
        assertFalse(NetworkExclusions.isHostExcluded("metrics.internal", patterns))
    }

    @Test
    fun excludesPackagesForHttpUrlConnectionRespectingDotBoundary() {
        val server = startServer()
        server.enqueue(MockResponse().setBody("not-captured"))
        val (capture, link) = newCapture(
            version = DEVICE_PROTOCOL_V16,
            excludedPackages = setOf("com.example.analytics.", "com.vendor.ads"),
        )

        // HttpURLConnection from excluded package stays unwrapped and records nothing.
        val raw = server.url("/analytics").toUrl().openConnection()
        val unwrapped = UrlConnectionCapture.wrap(raw, capture, callerClassOverride = "com.example.analytics.Uploader")!!
        assertSame(raw, unwrapped)
        assertFalse(unwrapped is LionscopeUrlConnection)
        assertEquals("not-captured", unwrapped.getInputStream().bufferedReader().use { it.readText() })
        assertTrue(link.v7Lines.isEmpty())

        // Sibling package with shared string prefix must NOT be excluded.
        val siblingRaw = server.url("/sibling").toUrl().openConnection()
        val siblingWrapped = UrlConnectionCapture.wrap(siblingRaw, capture, callerClassOverride = "com.example.analytics2.Client")!!
        assertTrue(siblingWrapped is LionscopeHttpURLConnection)
    }

    @Test
    fun emitsSemanticApiSpanLinkedToHttpExchangeWhenRecorderIsActive() {
        var nowNs = 1_000_000_000L
        val recorder = TimelineRecorder(
            nanoTime = { nowNs },
            wallClock = { 1_700_000_000_000L },
            apiLevel = 34,
            readBuildInfoMainProcess = { "com.example.shop" },
            readApi28ProcessName = { "com.example.shop" },
            runSenderThread = false,
            isMainThread = { false },
            currentTid = { 4242 },
        )
        recorder.bootstrap()
        val link = FakeLink()
        recorder.attach(link)
        link.welcome(true, version = DEVICE_PROTOCOL_V16, inspectOnly = false, proven = true)

        val capture = NetworkCapture(
            nanoTime = { nowNs },
            libraryResolver = { "com.vendor:fetcher" },
            semanticSpansProvider = { recorder.semanticSpans },
        )
        capture.attach(link)
        link.welcome(true, version = DEVICE_PROTOCOL_V16, inspectOnly = false, proven = true)

        val server = startServer()
        server.enqueue(MockResponse().setHeader("Content-Type", "text/plain").setBody("ok"))

        val conn = UrlConnectionCapture.wrap(
            server.url("/catalog?secret=123").toUrl().openConnection(),
            capture,
            callerClassOverride = "com.vendor.fetcher.Loader",
        ) as HttpURLConnection
        assertEquals(200, conn.responseCode)
        // Advance monotonic clock past the 1 ms semantic span threshold before finishing body read.
        nowNs += 5_000_000L
        assertEquals("ok", conn.inputStream.bufferedReader().use { it.readText() })

        val req = link.messages("httpRequest").single()
        val httpId = (req["id"] as Double).toInt()
        recorder.pumpOnce()

        val spansMsg = link.v16Lines.map { TestJson.parse(it) as Map<*, *> }.first { it["type"] == "spans" }
        val spans = spansMsg["spans"] as List<*>
        val apiSpan = spans.map { it as Map<*, *> }.single { it["kind"] == "api" }
        assertEquals("GET /catalog", apiSpan["name"])
        assertEquals("com.vendor:fetcher", apiSpan["lib"])
        assertEquals(httpId.toDouble(), (apiSpan["ref"] as Map<*, *>)["http"])
        recorder.shutdown()
    }

    @Test
    fun sdkFailureDuringWrappingIsContainedAndOriginalConnectionWorks() {
        val server = startServer()
        server.enqueue(MockResponse().setBody("fallback-ok"))
        val logs = CopyOnWriteArrayList<String>()
        val link = FakeLink()
        val brokenCapture = NetworkCapture(
            log = { _, msg -> logs += msg },
            excludedPackagesProvider = { throw IllegalStateException("boom with secret=abc") },
        )
        brokenCapture.attach(link)
        link.welcome(true, version = DEVICE_PROTOCOL_V16, inspectOnly = false, proven = true)

        val raw = server.url("/contained").toUrl().openConnection()
        val returned = UrlConnectionCapture.wrap(raw, brokenCapture)!!
        assertSame(raw, returned)
        assertEquals("fallback-ok", returned.getInputStream().bufferedReader().use { it.readText() })
        assertEquals(1, logs.size)
        assertTrue(logs[0].contains("IllegalStateException"))
        assertFalse("Exception message must not leak into logs", logs[0].contains("secret=abc"))
    }

    @Test
    fun excludesBodiesAcrossRedirectsInBothDirectionsForHttpUrlConnectionAndOkHttp() {
        val allowedServer = startServer("127.0.0.1")
        val excludedServer = startServer("localhost")
        val rawResponses = CopyOnWriteArrayList<HttpResponseRecord>()
        val (capture, link) = newCapture(
            version = DEVICE_PROTOCOL_V16,
            excludedHosts = setOf("localhost"),
            onRawResponse = { rawResponses += it },
        )

        val allowedBase = "http://127.0.0.1:${allowedServer.port}"
        val excludedBase = "http://localhost:${excludedServer.port}"

        // 1. HUC: allowed (127.0.0.1) -> 302 -> excluded (localhost) must drop response body.
        allowedServer.enqueue(MockResponse().setResponseCode(302).setHeader("Location", "$excludedBase/huc-target"))
        excludedServer.enqueue(MockResponse().setHeader("Content-Type", "application/json").setBody("{\"secret\":\"huc-redir\"}"))
        val hucToExcluded = UrlConnectionCapture.wrap(URL("$allowedBase/huc-start").openConnection(), capture) as HttpURLConnection
        assertEquals(200, hucToExcluded.responseCode)
        assertEquals("{\"secret\":\"huc-redir\"}", hucToExcluded.inputStream.bufferedReader().use { it.readText() })

        // 2. HUC: excluded (localhost) -> 302 -> allowed (127.0.0.1) must drop response body too.
        excludedServer.enqueue(MockResponse().setResponseCode(302).setHeader("Location", "$allowedBase/huc-final"))
        allowedServer.enqueue(MockResponse().setHeader("Content-Type", "application/json").setBody("{\"secret\":\"huc-rev\"}"))
        val hucFromExcluded = UrlConnectionCapture.wrap(URL("$excludedBase/huc-rev-start").openConnection(), capture) as HttpURLConnection
        assertEquals(200, hucFromExcluded.responseCode)
        assertEquals("{\"secret\":\"huc-rev\"}", hucFromExcluded.inputStream.bufferedReader().use { it.readText() })

        // 3. OkHttp: allowed -> 302 -> excluded must drop response body.
        val client = OkHttpClient.Builder()
            .readTimeout(5, TimeUnit.SECONDS)
            .addInterceptor(LionscopeOkHttpInterceptor(capture))
            .build()
        allowedServer.enqueue(MockResponse().setResponseCode(302).setHeader("Location", "$excludedBase/ok-target"))
        excludedServer.enqueue(MockResponse().setHeader("Content-Type", "application/json").setBody("{\"secret\":\"ok-redir\"}"))
        client.newCall(Request.Builder().url("$allowedBase/ok-start").build()).execute().use { resp ->
            assertEquals(200, resp.code)
            assertEquals("{\"secret\":\"ok-redir\"}", resp.body!!.string())
        }

        // 4. OkHttp: excluded -> 302 -> allowed must drop response body too.
        excludedServer.enqueue(MockResponse().setResponseCode(302).setHeader("Location", "$allowedBase/ok-final"))
        allowedServer.enqueue(MockResponse().setHeader("Content-Type", "application/json").setBody("{\"secret\":\"ok-rev\"}"))
        client.newCall(Request.Builder().url("$excludedBase/ok-rev-start").build()).execute().use { resp ->
            assertEquals(200, resp.code)
            assertEquals("{\"secret\":\"ok-rev\"}", resp.body!!.string())
        }

        // 5. OkHttp 3-hop: allowed -> 302 -> excluded -> 302 -> allowed must drop response body (intermediate hop excluded).
        allowedServer.enqueue(MockResponse().setResponseCode(302).setHeader("Location", "$excludedBase/ok-mid"))
        excludedServer.enqueue(MockResponse().setResponseCode(302).setHeader("Location", "$allowedBase/ok-end"))
        allowedServer.enqueue(MockResponse().setHeader("Content-Type", "application/json").setBody("{\"secret\":\"ok-mid-hop\"}"))
        client.newCall(Request.Builder().url("$allowedBase/ok-3hop").build()).execute().use { resp ->
            assertEquals(200, resp.code)
            assertEquals("{\"secret\":\"ok-mid-hop\"}", resp.body!!.string())
        }

        // 6. Control: allowed -> 302 -> allowed captures body on both HUC and OkHttp.
        allowedServer.enqueue(MockResponse().setResponseCode(302).setHeader("Location", "$allowedBase/ok-allowed-huc"))
        allowedServer.enqueue(MockResponse().setHeader("Content-Type", "application/json").setBody("{\"ok\":\"huc-allowed\"}"))
        val hucAllowed = UrlConnectionCapture.wrap(URL("$allowedBase/huc-allowed-start").openConnection(), capture) as HttpURLConnection
        assertEquals(200, hucAllowed.responseCode)
        assertEquals("{\"ok\":\"huc-allowed\"}", hucAllowed.inputStream.bufferedReader().use { it.readText() })

        allowedServer.enqueue(MockResponse().setResponseCode(302).setHeader("Location", "$allowedBase/ok-allowed-end"))
        allowedServer.enqueue(MockResponse().setHeader("Content-Type", "application/json").setBody("{\"ok\":\"okhttp-allowed\"}"))
        client.newCall(Request.Builder().url("$allowedBase/ok-allowed-start").build()).execute().use { resp ->
            assertEquals(200, resp.code)
            assertEquals("{\"ok\":\"okhttp-allowed\"}", resp.body!!.string())
        }

        val ress = link.messages("httpResponse")
        assertEquals(7, ress.size)
        assertEquals(7, rawResponses.size)

        // Exchanges 0..4 all touched an excluded host -> zero body bytes retained and text == null.
        for (i in 0..4) {
            assertEquals("Exchange $i should succeed with 200", 200.0, ress[i]["status"])
            assertNull("Exchange $i raw bytes must be null", rawResponses[i].body?.bytes)
            assertNull("Exchange $i wire body text must be null", ress[i].body()["text"])
            assertTrue("Exchange $i body size metadata should remain", (ress[i].body()["size"] as Double) > 0.0)
        }

        // Control exchanges 5 and 6 stayed on allowed hosts -> bodies captured.
        assertEquals("{\"ok\":\"huc-allowed\"}", ress[5].body()["text"])
        assertEquals("{\"ok\":\"okhttp-allowed\"}", ress[6].body()["text"])
    }

    @Test
    fun capturesLateBodyReadsAndBoundsUnfinishedHeadersOnlyExchangesWithoutLeakingSpans() {
        var nowNs = 10_000_000_000L
        val tickingNanos = {
            nowNs += 2_000_000L
            nowNs
        }
        val recorder = TimelineRecorder(
            nanoTime = tickingNanos,
            wallClock = { 1_700_000_000_000L },
            apiLevel = 34,
            readBuildInfoMainProcess = { "com.example.shop" },
            readApi28ProcessName = { "com.example.shop" },
            runSenderThread = false,
            isMainThread = { false },
            currentTid = { 4242 },
        )
        recorder.bootstrap()
        val link = FakeLink()
        recorder.attach(link)
        link.welcome(true, version = DEVICE_PROTOCOL_V16, inspectOnly = false, proven = true)

        val capture = NetworkCapture(
            nanoTime = tickingNanos,
            semanticSpansProvider = { recorder.semanticSpans },
            maxPendingUrlExchanges = 3,
        ).also { captures += it }
        capture.attach(link)
        link.welcome(true, version = DEVICE_PROTOCOL_V16, inspectOnly = false, proven = true)

        val server = startServer()
        server.enqueue(MockResponse().setHeader("Content-Type", "application/json").setBody("{\"late\":true}"))
        server.enqueue(MockResponse().setHeader("Content-Type", "text/plain").setHeader("X-Beacon", "ok").setBody("header-only"))

        // 1. Late body read (> 2s after reading responseCode) is NOT dropped; full body is captured cleanly.
        val lateConn = UrlConnectionCapture.wrap(server.url("/late-read").toUrl().openConnection(), capture) as HttpURLConnection
        assertEquals(200, lateConn.responseCode)
        assertEquals(1, capture.pendingUrlExchangeCount())
        nowNs += 5_000_000_000L // simulate 5 seconds elapsed before caller opens inputStream
        assertEquals("{\"late\":true}", lateConn.inputStream.bufferedReader().use { it.readText() })
        assertEquals(0, capture.pendingUrlExchangeCount())
        val lateRes = link.messages("httpResponse").single()
        assertEquals(200.0, lateRes["status"])
        assertEquals("{\"late\":true}", lateRes.body()["text"])
        assertEquals(false, lateRes.body()["truncated"])

        // 2. Header-only read followed by disconnect() finishes immediately and closes its api span.
        val headerConn = UrlConnectionCapture.wrap(server.url("/hdr").toUrl().openConnection(), capture) as HttpURLConnection
        assertEquals("ok", headerConn.getHeaderField("X-Beacon"))
        headerConn.disconnect()
        assertEquals(2, link.messages("httpResponse").size)
        assertEquals(0, capture.pendingUrlExchangeCount())

        // 3. Cap bound: 5 unfinished responseCode-only exchanges under maxPending=3 evicts the oldest immediately
        // using headers timing (not later eviction clock), and session end flushes the rest so nothing leaks.
        val cappedCapture = NetworkCapture(
            nanoTime = tickingNanos,
            semanticSpansProvider = { recorder.semanticSpans },
            maxPendingUrlExchanges = 3,
            idleHeadersTimeoutMs = 60_000L,
        ).also { captures += it }
        val cappedLink = FakeLink()
        cappedCapture.attach(cappedLink)
        cappedLink.welcome(true, version = DEVICE_PROTOCOL_V16, inspectOnly = false, proven = true)
        val keptConnections = ArrayList<HttpURLConnection>()
        for (i in 0 until 5) {
            server.enqueue(MockResponse().setHeader("Content-Type", "text/plain").setBody("cap-$i"))
            val c = UrlConnectionCapture.wrap(server.url("/cap/$i").toUrl().openConnection(), cappedCapture) as HttpURLConnection
            keptConnections += c
            assertEquals(200, c.responseCode)
            // Advance clock well past headers of /cap/0 before it is evicted so we verify headersMs/endNsOverride.
            if (i == 0) nowNs += 100_000_000L
            assertTrue("Pending count must stay <= 3", cappedCapture.pendingUrlExchangeCount() <= 3)
        }
        assertEquals(3, cappedCapture.pendingUrlExchangeCount())
        val evictedResponses = cappedLink.messages("httpResponse")
        assertEquals(2, evictedResponses.size)
        assertEquals(evictedResponses[0]["headersMs"], evictedResponses[0]["durationMs"])
        assertNull(evictedResponses[0].body()["text"])

        // Ending the profiling session flushes all remaining pending exchanges while the link can still send
        // (delivering all 5 responses on the wire) and closes all open api spans.
        cappedLink.welcome(false)
        assertEquals(0, cappedCapture.pendingUrlExchangeCount())
        assertEquals(5, cappedLink.messages("httpResponse").size)

        // Verify api spans for /late-read, /hdr, and all 5 /cap/* exchanges completed and were recorded.
        recorder.pumpOnce()
        val apiSpans = link.v16Lines
            .map { TestJson.parse(it) as Map<*, *> }
            .filter { it["type"] == "spans" }
            .flatMap { (it["spans"] as List<*>).map { s -> s as Map<*, *> } }
            .filter { it["kind"] == "api" }
        assertEquals(7, apiSpans.size)
        val evictedSpan = apiSpans.single { it["name"] == "GET /cap/0" }
        assertTrue(
            "Headers-only evicted span durNs must reflect headers time, not the 100ms post-headers wait",
            (evictedSpan["durNs"] as String).toLong() < 50_000_000L,
        )
        recorder.shutdown()
    }

    @Test
    fun evictionPrefersIdleExchangesBeforeTruncatingActiveStreams() {
        val server = startServer()
        val fullBody = "B".repeat(5000)
        val rawResponses = CopyOnWriteArrayList<HttpResponseRecord>()
        val (capture, link) = newCapture(
            version = DEVICE_PROTOCOL_V16,
            maxPendingUrlExchanges = 2,
            onRawResponse = { rawResponses += it },
        )

        // Part 1: Active open-stream download must NOT be evicted by headers-only idle connections.
        server.enqueue(MockResponse().setHeader("Content-Type", "text/plain").setBody(fullBody))
        val activeConn = UrlConnectionCapture.wrap(server.url("/active-body").toUrl().openConnection(), capture) as HttpURLConnection
        assertEquals(200, activeConn.responseCode)
        val activeStream = activeConn.inputStream
        val first100 = ByteArray(100)
        DataInputStream(activeStream).readFully(first100)

        val idleConns = ArrayList<HttpURLConnection>()
        for (i in 0 until 3) {
            server.enqueue(MockResponse().setHeader("Content-Type", "text/plain").setBody("idle-$i"))
            val idle = UrlConnectionCapture.wrap(server.url("/idle/$i").toUrl().openConnection(), capture) as HttpURLConnection
            idleConns += idle
            assertEquals(200, idle.responseCode)
            assertTrue(capture.pendingUrlExchangeCount() <= 2)
        }
        // Only idle connections were evicted (2 of 3); the active stream is still untruncated!
        assertEquals(2, link.messages("httpResponse").size)

        val rest = activeStream.readBytes()
        activeStream.close()
        assertEquals(4900, rest.size)
        val activeRecord = link.messages("httpResponse").last()
        assertEquals(5000.0, activeRecord.body()["size"])
        assertEquals(fullBody, activeRecord.body()["text"])
        assertEquals(false, activeRecord.body()["truncated"])
        idleConns.forEach { it.disconnect() }
        assertEquals(0, capture.pendingUrlExchangeCount())

        // Part 2: When ALL > maxPending exchanges are actively-read streams, oldest active stream is evicted
        // as last resort and marked truncated with its partial bytes.
        val activeStreams = ArrayList<Pair<HttpURLConnection, java.io.InputStream>>()
        for (i in 0 until 3) {
            server.enqueue(MockResponse().setHeader("Content-Type", "text/plain").setBody(fullBody))
            val c = UrlConnectionCapture.wrap(server.url("/stream/$i").toUrl().openConnection(), capture) as HttpURLConnection
            assertEquals(200, c.responseCode)
            val s = c.inputStream
            DataInputStream(s).readFully(ByteArray(100))
            activeStreams += c to s
        }
        assertEquals(2, capture.pendingUrlExchangeCount())
        val evictedRaw = rawResponses.last()
        assertEquals(5000L, evictedRaw.body?.size)
        assertEquals(100, evictedRaw.body?.bytes?.size)
        assertTrue("Evicted active stream RawBody must be marked cut/truncated", evictedRaw.body?.cut == true)
        val evictedWire = link.messages("httpResponse").last()
        assertEquals(true, evictedWire.body()["truncated"])
        assertEquals(100, (evictedWire.body()["text"] as String).length)

        activeStreams.forEach { (c, s) ->
            s.close()
            c.disconnect()
        }
        assertEquals(0, capture.pendingUrlExchangeCount())
    }

    @Test
    fun openingStreamAfterConcurrentUntrackRetracksExchangeSoSessionEndClosesIt() {
        var nowNs = 30_000_000_000L
        val tickingNanos = {
            nowNs += 2_000_000L
            nowNs
        }
        val recorder = TimelineRecorder(
            nanoTime = tickingNanos,
            wallClock = { 1_700_000_000_000L },
            apiLevel = 34,
            readBuildInfoMainProcess = { "com.example.shop" },
            readApi28ProcessName = { "com.example.shop" },
            runSenderThread = false,
            isMainThread = { false },
            currentTid = { 4242 },
        )
        recorder.bootstrap()
        val link = FakeLink()
        recorder.attach(link)
        link.welcome(true, version = DEVICE_PROTOCOL_V16, inspectOnly = false, proven = true)

        val capture = NetworkCapture(
            nanoTime = tickingNanos,
            semanticSpansProvider = { recorder.semanticSpans },
        )
        val sessionLink = FakeLink()
        capture.attach(sessionLink)
        sessionLink.welcome(true, version = DEVICE_PROTOCOL_V16, inspectOnly = false, proven = true)

        val server = startServer()
        server.enqueue(MockResponse().setHeader("Content-Type", "text/plain").setBody("raced-stream-body"))
        val raw = server.url("/race").toUrl().openConnection() as HttpURLConnection
        val exchange = UrlConnectionExchange(raw, capture, lib = null)
        val conn = LionscopeHttpURLConnection(raw, exchange)
        exchange.attachWrapper(conn)

        assertEquals(200, conn.responseCode)
        assertEquals(1, capture.pendingUrlExchangeCount())

        // Simulate concurrent removal from PendingUrlExchanges right before getInputStream() runs.
        capture.untrackPendingExchange(exchange)
        assertEquals(0, capture.pendingUrlExchangeCount())

        val stream = conn.inputStream
        assertEquals('r'.code, stream.read())
        // onStreamOpened must re-track the unfinished exchange so session end still closes it!
        assertEquals(1, capture.pendingUrlExchangeCount())

        sessionLink.welcome(false)
        assertEquals(0, capture.pendingUrlExchangeCount())

        recorder.pumpOnce()
        val apiSpans = link.v16Lines
            .map { TestJson.parse(it) as Map<*, *> }
            .filter { it["type"] == "spans" }
            .flatMap { (it["spans"] as List<*>).map { s -> s as Map<*, *> } }
            .filter { it["kind"] == "api" }
        assertEquals(1, apiSpans.size)
        assertEquals("GET /race", apiSpans[0]["name"])
        stream.close()
        recorder.shutdown()
    }

    @Test
    fun redirect307OmitsOriginRequestBodyWhenOriginExcludedAndAlwaysOmitsExcludedTargetResponseBody() {
        val allowedServer = startServer("127.0.0.1")
        val excludedServer = startServer("localhost")
        val rawRequests = CopyOnWriteArrayList<HttpRequestRecord>()
        val rawResponses = CopyOnWriteArrayList<HttpResponseRecord>()
        val (capture, link) = newCapture(
            version = DEVICE_PROTOCOL_V16,
            excludedHosts = setOf("localhost"),
            onRawRequest = { rawRequests += it },
            onRawResponse = { rawResponses += it },
        )

        val allowedBase = "http://127.0.0.1:${allowedServer.port}"
        val excludedBase = "http://localhost:${excludedServer.port}"
        val client = OkHttpClient.Builder()
            .readTimeout(5, TimeUnit.SECONDS)
            .addInterceptor(LionscopeOkHttpInterceptor(capture))
            .build()

        // 1. POST to excluded origin -> 307 -> allowed target: BOTH request and response bodies are omitted.
        excludedServer.enqueue(MockResponse().setResponseCode(307).setHeader("Location", "$allowedBase/307-target"))
        allowedServer.enqueue(MockResponse().setHeader("Content-Type", "application/json").setBody("{\"resp\":\"after-excluded-origin\"}"))
        client.newCall(
            Request.Builder()
                .url("$excludedBase/307-from-excluded")
                .post("{\"secret\":\"origin-excluded\"}".toRequestBody("application/json".toMediaType()))
                .build(),
        ).execute().use { resp ->
            assertEquals(200, resp.code)
            assertEquals("{\"resp\":\"after-excluded-origin\"}", resp.body!!.string())
        }

        // 2. POST to allowed origin -> 307 -> excluded target: excluded target response body is omitted
        // (origin request body was already emitted on send before the 307 response arrived, as documented).
        allowedServer.enqueue(MockResponse().setResponseCode(307).setHeader("Location", "$excludedBase/307-excluded-target"))
        excludedServer.enqueue(MockResponse().setHeader("Content-Type", "application/json").setBody("{\"secret\":\"excluded-resp\"}"))
        client.newCall(
            Request.Builder()
                .url("$allowedBase/307-from-allowed")
                .post("{\"payload\":\"origin-allowed\"}".toRequestBody("application/json".toMediaType()))
                .build(),
        ).execute().use { resp ->
            assertEquals(200, resp.code)
            assertEquals("{\"secret\":\"excluded-resp\"}", resp.body!!.string())
        }

        val reqs = link.messages("httpRequest")
        val ress = link.messages("httpResponse")
        assertEquals(2, reqs.size)
        assertEquals(2, ress.size)

        // Case 1: excluded origin -> both request and response bodies omitted.
        assertNull(rawRequests[0].body?.bytes)
        assertNull(reqs[0].body()["text"])
        assertNull(rawResponses[0].body?.bytes)
        assertNull(ress[0].body()["text"])

        // Case 2: allowed origin redirected 307 to excluded target -> origin request body captured on send,
        // excluded target response body omitted.
        assertEquals("{\"payload\":\"origin-allowed\"}", reqs[1].body()["text"])
        assertNull(rawResponses[1].body?.bytes)
        assertNull(ress[1].body()["text"])
    }

    @Test
    fun updatingExcludedHostsAndPackagesProvidersPublishesNormalizedSetsAtomically() {
        var hosts = setOf("First.Example.COM.")
        var packages = setOf("com.first.sdk.")
        val capture = NetworkCapture(
            excludedHostsProvider = { hosts },
            excludedPackagesProvider = { packages },
        )

        assertTrue(capture.isHostExcluded("first.example.com"))
        assertFalse(capture.isHostExcluded("second.example.com"))
        assertTrue(capture.isPackageExcluded("com.first.sdk.Client"))
        assertFalse(capture.isPackageExcluded("com.second.sdk.Client"))

        // Swap providers to fresh sets -> cache atomically publishes normalized new sets.
        hosts = setOf("*.Second.Example.ORG.")
        packages = setOf("com.second.sdk")
        assertFalse(capture.isHostExcluded("first.example.com"))
        assertTrue(capture.isHostExcluded("api.second.example.org"))
        assertFalse(capture.isPackageExcluded("com.first.sdk.Client"))
        assertTrue(capture.isPackageExcluded("com.second.sdk.Client"))
    }

    @Test
    fun recordsHeaderAccessorFailuresAndEndsApiSpan() {
        var nowNs = 20_000_000_000L
        val tickingNanos = {
            nowNs += 2_000_000L
            nowNs
        }
        val recorder = TimelineRecorder(
            nanoTime = tickingNanos,
            wallClock = { 1_700_000_000_000L },
            apiLevel = 34,
            readBuildInfoMainProcess = { "com.example.shop" },
            readApi28ProcessName = { "com.example.shop" },
            runSenderThread = false,
            isMainThread = { false },
            currentTid = { 4242 },
        )
        recorder.bootstrap()
        val link = FakeLink()
        recorder.attach(link)
        link.welcome(true, version = DEVICE_PROTOCOL_V16, inspectOnly = false, proven = true)

        val capture = NetworkCapture(
            nanoTime = tickingNanos,
            semanticSpansProvider = { recorder.semanticSpans },
        )
        capture.attach(link)
        link.welcome(true, version = DEVICE_PROTOCOL_V16, inspectOnly = false, proven = true)

        val unusedPort = ServerSocket(0, 1, InetAddress.getByName("127.0.0.1")).use { it.localPort }
        val conn = UrlConnectionCapture.wrap(
            URL("http://127.0.0.1:$unusedPort/header-fail").openConnection(),
            capture,
        ) as HttpURLConnection
        conn.connectTimeout = 2000

        // Header accessors swallow IOException and return -1 / null; failure must still be recorded once.
        val len = conn.contentLength
        assertEquals(-1, len)
        assertNull(conn.contentType)

        val reqs = link.messages("httpRequest")
        val ress = link.messages("httpResponse")
        assertEquals(1, reqs.size)
        assertEquals(1, ress.size)
        assertNull(ress[0]["status"])
        assertEquals("connection", (ress[0]["error"] as Map<*, *>)["kind"])
        assertEquals(0, capture.pendingUrlExchangeCount())

        recorder.pumpOnce()
        val apiSpans = link.v16Lines
            .map { TestJson.parse(it) as Map<*, *> }
            .filter { it["type"] == "spans" }
            .flatMap { (it["spans"] as List<*>).map { s -> s as Map<*, *> } }
            .filter { it["kind"] == "api" }
        assertEquals(1, apiSpans.size)
        assertEquals("GET /header-fail", apiSpans[0]["name"])
        recorder.shutdown()
    }

    @Test
    fun rawTeeBodiesStrictlyEnforce64KiBCapBeforeEncoding() {
        val server = startServer()
        val totalBytes = MAX_HTTP_BODY_BYTES + 16_384
        val uploadPayload = "U".repeat(totalBytes)
        val downloadPayload = "D".repeat(totalBytes)
        server.enqueue(MockResponse().setHeader("Content-Type", "text/plain").setBody(downloadPayload))

        val rawRequests = CopyOnWriteArrayList<HttpRequestRecord>()
        val rawResponses = CopyOnWriteArrayList<HttpResponseRecord>()
        val (capture, _) = newCapture(
            version = DEVICE_PROTOCOL_V16,
            onRawRequest = { rawRequests += it },
            onRawResponse = { rawResponses += it },
        )

        val conn = UrlConnectionCapture.wrap(server.url("/large-tee").toUrl().openConnection(), capture) as HttpURLConnection
        conn.requestMethod = "POST"
        conn.doOutput = true
        conn.setRequestProperty("Content-Type", "text/plain")
        conn.setChunkedStreamingMode(4096)
        conn.outputStream.use { out ->
            val bytes = uploadPayload.toByteArray(Charsets.UTF_8)
            // Exercise both bulk write and single-byte write past the 64 KiB boundary.
            out.write(bytes, 0, totalBytes - 1)
            out.write(bytes[totalBytes - 1].toInt())
        }

        assertEquals(200, conn.responseCode)
        val received = ByteArrayOutputStream()
        conn.inputStream.use { input ->
            // Exercise both single-byte read and bulk read past the 64 KiB boundary.
            val first = input.read()
            assertTrue(first >= 0)
            received.write(first)
            val buf = ByteArray(8192)
            while (true) {
                val n = input.read(buf)
                if (n == -1) break
                received.write(buf, 0, n)
            }
        }
        assertEquals(totalBytes, received.size())

        // Assert directly on pre-encoding RawBody so link-thread text capping cannot mask an unbounded tee.
        val rawReqBody = rawRequests.single().body!!
        assertEquals(totalBytes.toLong(), rawReqBody.size)
        assertEquals(MAX_HTTP_BODY_BYTES, rawReqBody.bytes!!.size)
        assertTrue(rawReqBody.cut)

        val rawResBody = rawResponses.single().body!!
        assertEquals(totalBytes.toLong(), rawResBody.size)
        assertEquals(MAX_HTTP_BODY_BYTES, rawResBody.bytes!!.size)
        assertTrue(rawResBody.cut)
    }

    @Test
    fun doesNotRecordSpuriousPostFailureWhenDoOutputIsFalse() {
        val server = startServer()
        val (capture, link) = newCapture(version = DEVICE_PROTOCOL_V16)

        val conn = UrlConnectionCapture.wrap(server.url("/get-only").toUrl().openConnection(), capture) as HttpURLConnection
        assertFalse(conn.doOutput)
        try {
            conn.outputStream
            fail("Expected ProtocolException when doOutput is false")
        } catch (_: ProtocolException) {
            // Expected.
        }
        assertTrue("Local ProtocolException must not record a spurious POST exchange", link.v7Lines.isEmpty())
        assertEquals(0, capture.pendingUrlExchangeCount())
    }

    private fun newTestRecorder(nanoTime: () -> Long = System::nanoTime): TimelineRecorder =
        TimelineRecorder(
            nanoTime = nanoTime,
            wallClock = { 1_700_000_000_000L },
            apiLevel = 34,
            readBuildInfoMainProcess = { "com.example.shop" },
            readApi28ProcessName = { "com.example.shop" },
            runSenderThread = false,
            isMainThread = { false },
            currentTid = { 4242 },
        ).apply { bootstrap() }

    @Test
    fun daemonReaperDrainsGcCollectedHeadersOnlyExchangeWithoutFurtherTraffic() {
        val server = startServer()
        val recorder = newTestRecorder()
        val (capture, link) = newCapture(
            version = DEVICE_PROTOCOL_V16,
            active = false,
            recorder = recorder,
            idleHeadersTimeoutMs = 60_000L, // Far longer than test wait -> only autonomous GC daemon can finish it.
        )
        recorder.attach(link)
        link.welcome(true, version = DEVICE_PROTOCOL_V16, inspectOnly = false, proven = true)

        server.enqueue(
            MockResponse()
                .setHeadersDelay(5, TimeUnit.MILLISECONDS)
                .setHeader("Content-Type", "application/json")
                .setBody("{\"beacon\":true}"),
        )
        val wrapperRef = openHeadersOnlyAndDropWrapper(server.url("/gc-beacon").toUrl(), capture)
        assertEquals(1, link.messages("httpRequest").size)

        // Drive GC with NO further HttpURLConnection calls and NO manual reapPendingUrlExchanges() call.
        val deadline = System.currentTimeMillis() + 5_000L
        while (link.messages("httpResponse").isEmpty() && System.currentTimeMillis() < deadline) {
            @Suppress("UNUSED_VARIABLE")
            val pressure = ByteArray(1024 * 1024)
            System.gc()
            System.runFinalization()
            Thread.sleep(25)
        }
        assertNull("Dropped wrapper should have been garbage-collected", wrapperRef.get())
        val response = link.messages("httpResponse").singleOrNull()
        assertNotNull("Autonomous GC reaper must emit httpResponse with no further HttpURLConnection activity", response)
        assertEquals(200.0, response!!["status"])
        assertEquals(response["headersMs"], response["durationMs"])
        assertNull(response.body()["text"])
        assertEquals(false, response.body()["truncated"])
        assertEquals(0, capture.pendingUrlExchangeCount())

        recorder.pumpOnce()
        val apiSpans = link.v16Lines
            .map { TestJson.parse(it) as Map<*, *> }
            .filter { it["type"] == "spans" }
            .flatMap { (it["spans"] as List<*>).map { s -> s as Map<*, *> } }
            .filter { it["kind"] == "api" }
        assertEquals(1, apiSpans.size)
        recorder.shutdown()
    }

    private fun openHeadersOnlyAndDropWrapper(
        url: URL,
        capture: NetworkCapture,
    ): java.lang.ref.WeakReference<HttpURLConnection> {
        val conn = UrlConnectionCapture.wrap(url.openConnection(), capture) as HttpURLConnection
        assertEquals(200, conn.responseCode)
        return java.lang.ref.WeakReference(conn)
    }

    @Test
    fun streamRefSwitchPreventsPrematureFinalizationWhenWrapperIsCollectedMidRead() {
        val server = startServer()
        val (capture, link) = newCapture(
            version = DEVICE_PROTOCOL_V16,
            idleHeadersTimeoutMs = 60_000L,
        )
        val expectedBody = "X".repeat(512)
        server.enqueue(MockResponse().setHeader("Content-Type", "text/plain").setBody(expectedBody))

        val (wrapperRef, stream) = openStreamAndDropWrapper(server.url("/open-stream-gc").toUrl(), capture)
        val head = ByteArray(16)
        DataInputStream(stream).readFully(head)

        // Force GC until the dropped HttpURLConnection wrapper is collected, then also invoke explicit reap.
        var wrapperCollected = false
        for (attempt in 0 until 60) {
            if (wrapperRef.get() == null) {
                wrapperCollected = true
                break
            }
            @Suppress("UNUSED_VARIABLE")
            val pressure = ByteArray(1024 * 1024)
            System.gc()
            System.runFinalization()
            Thread.sleep(25)
        }
        assertTrue("Expected dropped wrapper to be garbage-collected while stream stays open", wrapperCollected)
        capture.reapPendingUrlExchanges()
        Thread.sleep(50)

        // Because GC tracking switched to the opened stream, collecting the wrapper must NOT finalize or truncate!
        assertTrue("Collecting dropped wrapper mid-read must not finalize open stream", link.messages("httpResponse").isEmpty())
        assertEquals(1, capture.pendingUrlExchangeCount())

        val tail = stream.readBytes()
        stream.close()
        assertEquals(expectedBody, String(head + tail, Charsets.UTF_8))

        val response = link.messages("httpResponse").single()
        assertEquals(200.0, response["status"])
        assertEquals(expectedBody, response.body()["text"])
        assertEquals(false, response.body()["truncated"])
        assertEquals(0, capture.pendingUrlExchangeCount())
    }

    private fun openStreamAndDropWrapper(
        url: URL,
        capture: NetworkCapture,
    ): Pair<java.lang.ref.WeakReference<HttpURLConnection>, java.io.InputStream> {
        val conn = UrlConnectionCapture.wrap(url.openConnection(), capture) as HttpURLConnection
        val stream = conn.inputStream
        return java.lang.ref.WeakReference(conn) to stream
    }

    @Test
    fun reachableIdleHeadersOnlyExchangeFinishesAtTimeoutWithNotCapturedMarkerAndAllowsLateReadsWithinWindow() {
        val server = startServer()
        val recorder = newTestRecorder()
        val (capture, link) = newCapture(
            version = DEVICE_PROTOCOL_V16,
            active = false,
            recorder = recorder,
            idleHeadersTimeoutMs = 200L,
        )
        recorder.attach(link)
        link.welcome(true, version = DEVICE_PROTOCOL_V16, inspectOnly = false, proven = true)

        // 1. Late read WITHIN the idle timeout cancels the timeout and captures the full body.
        server.enqueue(MockResponse().setHeader("Content-Type", "application/json").setBody("{\"within\":true}"))
        val withinConn = UrlConnectionCapture.wrap(server.url("/within").toUrl().openConnection(), capture) as HttpURLConnection
        assertEquals(200, withinConn.responseCode)
        Thread.sleep(60)
        assertEquals("{\"within\":true}", withinConn.inputStream.bufferedReader().use { it.readText() })
        val withinRes = link.messages("httpResponse").single()
        assertEquals("{\"within\":true}", withinRes.body()["text"])
        assertEquals(false, withinRes.body()["truncated"])

        // 2. Strongly reachable connection whose stream is NEVER opened finishes automatically after idle timeout.
        server.enqueue(
            MockResponse()
                .setHeadersDelay(5, TimeUnit.MILLISECONDS)
                .setHeader("Content-Type", "application/json")
                .setBody("{\"after\":\"timeout\"}"),
        )
        val heldConn = UrlConnectionCapture.wrap(server.url("/held-idle").toUrl().openConnection(), capture) as HttpURLConnection
        assertEquals(200, heldConn.responseCode)

        val deadline = System.currentTimeMillis() + 3_000L
        while (link.messages("httpResponse").size < 2 && System.currentTimeMillis() < deadline) {
            Thread.sleep(20)
        }
        assertEquals("Held headers-only exchange must finish once idle timeout elapses", 2, link.messages("httpResponse").size)
        val idleRes = link.messages("httpResponse").last()
        assertEquals(200.0, idleRes["status"])
        assertEquals(idleRes["headersMs"], idleRes["durationMs"])
        assertNull("Body must carry explicit not-captured marker (text = null)", idleRes.body()["text"])
        assertEquals(false, idleRes.body()["truncated"])
        assertNull(idleRes.body()["omitted"])
        assertEquals(19.0, idleRes.body()["size"])
        assertEquals(0, capture.pendingUrlExchangeCount())

        // Opening the stream AFTER the idle timeout still works for the app untouched, without a duplicate record.
        assertEquals("{\"after\":\"timeout\"}", heldConn.inputStream.bufferedReader().use { it.readText() })
        assertEquals(2, link.messages("httpResponse").size)
        heldConn.disconnect()

        recorder.pumpOnce()
        val apiSpans = link.v16Lines
            .map { TestJson.parse(it) as Map<*, *> }
            .filter { it["type"] == "spans" }
            .flatMap { (it["spans"] as List<*>).map { s -> s as Map<*, *> } }
            .filter { it["kind"] == "api" }
        assertEquals(2, apiSpans.size)
        recorder.shutdown()
    }

    @Test
    fun abandonedOpenedStreamUsesLastReadEndTimeInsteadOfLaterReapTime() {
        val server = startServer()
        var nowNs = 1_000_000_000L
        val fakeClock: () -> Long = { nowNs }
        val recorder = newTestRecorder(nanoTime = fakeClock)
        val (capture, link) = newCapture(
            version = DEVICE_PROTOCOL_V16,
            active = false,
            recorder = recorder,
            nanoTime = fakeClock,
            maxPendingUrlExchanges = 1,
            idleHeadersTimeoutMs = 60_000L,
        )
        recorder.attach(link)
        link.welcome(true, version = DEVICE_PROTOCOL_V16, inspectOnly = false, proven = true)

        // 1. Live abandonment (cap eviction after 60 s idle): both httpResponse.durationMs AND api span durNs
        //    must reflect the last-read timestamp (~120 ms), NOT the 60 s later reap time.
        server.enqueue(MockResponse().setHeader("Content-Type", "text/plain").setBody("A".repeat(1024)))
        val conn1 = UrlConnectionCapture.wrap(server.url("/abandoned-evicted").toUrl().openConnection(), capture) as HttpURLConnection
        nowNs += 40_000_000L
        assertEquals(200, conn1.responseCode)
        nowNs += 10_000_000L
        val stream1 = conn1.inputStream
        nowNs += 70_000_000L
        DataInputStream(stream1).readFully(ByteArray(10))

        // Advance clock by 60 seconds, then open a second connection to evict conn1 while session is still live.
        nowNs += 60_000_000_000L
        server.enqueue(MockResponse().setHeader("Content-Type", "text/plain").setBody("B".repeat(1024)))
        val conn2 = UrlConnectionCapture.wrap(server.url("/abandoned-session-end").toUrl().openConnection(), capture) as HttpURLConnection
        assertEquals(200, conn2.responseCode)

        val evictedRes = link.messages("httpResponse").single()
        val evictedDurationMs = (evictedRes["durationMs"] as Number).toDouble()
        assertTrue(
            "Expected evicted abandoned stream durationMs near last-read time (~120ms), got $evictedDurationMs",
            evictedDurationMs in 50.0..500.0,
        )
        assertEquals(true, evictedRes.body()["truncated"])
        assertEquals("AAAAAAAAAA", evictedRes.body()["text"])

        recorder.pumpOnce()
        val evictedSpan = link.v16Lines
            .map { TestJson.parse(it) as Map<*, *> }
            .filter { it["type"] == "spans" }
            .flatMap { (it["spans"] as List<*>).map { s -> s as Map<*, *> } }
            .single { it["kind"] == "api" && it["name"] == "GET /abandoned-evicted" }
        val durNs = (evictedSpan["durNs"] as String).toLong()
        assertTrue("Expected abandoned stream api span durNs near 120ms, got $durNs", durNs in 50_000_000L..500_000_000L)

        // 2. Session-end abandonment after 60 s idle: httpResponse flushed before link closes uses last-read time too.
        nowNs += 10_000_000L
        val stream2 = conn2.inputStream
        nowNs += 80_000_000L
        DataInputStream(stream2).readFully(ByteArray(8))
        nowNs += 60_000_000_000L
        link.welcome(false)

        val sessionEndRes = link.messages("httpResponse").last()
        val sessionEndDurationMs = (sessionEndRes["durationMs"] as Number).toDouble()
        assertTrue(
            "Expected session-end abandoned stream durationMs near last-read time (~90ms), got $sessionEndDurationMs",
            sessionEndDurationMs in 50.0..500.0,
        )
        assertEquals(true, sessionEndRes.body()["truncated"])
        assertEquals("BBBBBBBB", sessionEndRes.body()["text"])

        stream1.close()
        stream2.close()
        conn1.disconnect()
        conn2.disconnect()
        recorder.shutdown()
    }

    private fun createSelfSignedLocalhostSslContext(): SSLContext {
        val keystoreFile = File.createTempFile("lionscope-https-test", ".p12").apply {
            delete()
            deleteOnExit()
        }
        val password = "changeit".toCharArray()
        val keytool = File(System.getProperty("java.home"), "bin/keytool").absolutePath
        val proc = ProcessBuilder(
            keytool,
            "-genkeypair",
            "-alias", "localhost",
            "-keyalg", "RSA",
            "-keysize", "2048",
            "-validity", "1",
            "-storetype", "PKCS12",
            "-keystore", keystoreFile.absolutePath,
            "-storepass", String(password),
            "-keypass", String(password),
            "-dname", "CN=localhost",
            "-ext", "SAN=IP:127.0.0.1,DNS:localhost",
        ).redirectErrorStream(true).start()
        val output = proc.inputStream.bufferedReader().readText()
        assertEquals("keytool failed: $output", 0, proc.waitFor())

        val keyStore = KeyStore.getInstance("PKCS12")
        keystoreFile.inputStream().use { keyStore.load(it, password) }

        val kmf = KeyManagerFactory.getInstance(KeyManagerFactory.getDefaultAlgorithm()).apply {
            init(keyStore, password)
        }
        val tmf = TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm()).apply {
            init(keyStore)
        }
        return SSLContext.getInstance("TLS").apply {
            init(kmf.keyManagers, tmf.trustManagers, null)
        }
    }
}
