package io.github.risyadul.lionscope

import com.example.shop.FakeAppCatalogApi
import com.vendor.analytics.FakeAnalyticsClient
import com.vendor.payments.FakeVendorPaymentsApi
import com.vendor.payments.VendorNestedCallInterceptor
import io.github.risyadul.lionscope.hooks.OkHttpHooks
import io.github.risyadul.lionscope.probe.TimelineRecorder
import io.github.risyadul.lionscope.probe.TraceBridge
import okhttp3.Call
import okhttp3.Callback
import okhttp3.MediaType
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okio.BufferedSink
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Before
import org.junit.Test
import retrofit2.Invocation
import java.io.ByteArrayInputStream
import java.io.IOException
import java.io.InputStream
import java.net.HttpURLConnection
import java.net.InetAddress
import java.net.URI
import java.net.URISyntaxException
import java.net.URL
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong
import java.util.concurrent.atomic.AtomicReference

/**
 * Regression tests for linked async `api` spans emitted from OkHttp (sync, async, Retrofit, nested, mocked,
 * failed, bodiless, streaming) and `HttpURLConnection` (#108, ADR 0005).
 * Runs under both `testDebugUnitTest` (OkHttp 4.12) and `testOkHttp5` (OkHttp 5.x).
 */
class ApiSpanCaptureTest {

    private val servers = ArrayList<MockWebServer>()
    private val recorders = ArrayList<TimelineRecorder>()
    private val captures = ArrayList<NetworkCapture>()

    @Before
    fun setUp() {
        OkHttpAutoCapture.clearCache()
        LibraryLookup.resolverForTest = null
    }

    @After
    fun tearDown() {
        OkHttpAutoCapture.clearCache()
        LibraryLookup.resolverForTest = null
        for (capture in captures) {
            capture.closePendingReaper()
        }
        captures.clear()
        for (recorder in recorders) {
            recorder.shutdown()
        }
        recorders.clear()
        for (server in servers) {
            try {
                server.shutdown()
            } catch (_: Exception) {
                // Ignore cleanup failure.
            }
        }
        servers.clear()
    }

    private fun startServer(host: String = "127.0.0.1"): MockWebServer =
        MockWebServer().apply {
            start(InetAddress.getByName(host), 0)
            servers += this
        }

    private class FakeTraceBridge(var enabled: Boolean = true) : TraceBridge {
        val events = CopyOnWriteArrayList<String>()

        override fun isEnabled(): Boolean = enabled
        override fun beginSection(name: String) {
            events += "begin:$name"
        }
        override fun endSection() {
            events += "end"
        }
        override fun beginAsyncSection(name: String, cookie: Int) {
            events += "beginAsync:$name:$cookie"
        }
        override fun endAsyncSection(name: String, cookie: Int) {
            events += "endAsync:$name:$cookie"
        }
    }

    private class SpanHarness(
        val nowNs: AtomicLong,
        val onMain: AtomicBoolean,
        val tid: AtomicInteger,
        val trace: FakeTraceBridge,
        val link: FakeLink,
        val recorder: TimelineRecorder,
        val capture: NetworkCapture,
        val autoInterceptor: LionscopeOkHttpInterceptor,
    ) {
        fun apiSpans(): List<Map<*, *>> {
            recorder.pumpOnce()
            return link.v16Lines
                .map { TestJson.parse(it) as Map<*, *> }
                .filter { it["type"] == "spans" }
                .flatMap { (it["spans"] as List<*>).map { s -> s as Map<*, *> } }
                .filter { it["kind"] == "api" }
        }

        fun httpRequests(): List<Map<*, *>> =
            link.v7Lines.map { TestJson.parse(it) as Map<*, *> }.filter { it["type"] == "httpRequest" }

        fun httpResponses(): List<Map<*, *>> =
            link.v7Lines.map { TestJson.parse(it) as Map<*, *> }.filter { it["type"] == "httpResponse" }
    }

    private fun newHarness(
        protocolVersion: Int = DEVICE_PROTOCOL_V16,
        welcomeSession: Boolean = true,
        buildInfoPresent: Boolean = true,
        excludedHosts: Set<String> = emptySet(),
        excludedPackages: Set<String> = emptySet(),
        libraryResolver: (String?) -> String? = NetworkExclusions::resolveLibraryForClass,
        initialMain: Boolean = false,
        initialTid: Int = 4120,
        traceEnabled: Boolean = true,
        onRawResponse: ((HttpResponseRecord) -> Unit)? = null,
    ): SpanHarness {
        val nowNs = AtomicLong(1_000_000_000L)
        val onMain = AtomicBoolean(initialMain)
        val tid = AtomicInteger(initialTid)
        val trace = FakeTraceBridge(enabled = traceEnabled)
        val link = FakeLink()
        val recorder = TimelineRecorder(
            nanoTime = { nowNs.get() },
            wallClock = { 1_700_000_000_000L },
            apiLevel = 34,
            readBuildInfoMainProcess = { if (buildInfoPresent) "com.example.shop" else null },
            readApi28ProcessName = { "com.example.shop" },
            traceBridge = trace,
            runSenderThread = false,
            isMainThread = { onMain.get() },
            currentTid = { tid.get() },
        ).also { recorders += it }
        recorder.bootstrap()
        recorder.attach(link)

        val capture = NetworkCapture(
            nanoTime = { nowNs.get() },
            excludedHostsProvider = { excludedHosts },
            excludedPackagesProvider = { excludedPackages },
            libraryResolver = libraryResolver,
            semanticSpansProvider = { recorder.semanticSpans },
            onRawResponse = onRawResponse,
        ).also { captures += it }
        capture.attach(link)

        if (welcomeSession) {
            link.welcome(true, version = protocolVersion, inspectOnly = false, proven = true)
        }

        val auto = LionscopeOkHttpInterceptor(capture, isAuto = true)
        OkHttpAutoCapture.autoInterceptorOverride = auto
        return SpanHarness(nowNs, onMain, tid, trace, link, recorder, capture, auto)
    }

    private fun hookedClient(base: OkHttpClient): OkHttpClient {
        val hooked = OkHttpHooks.interceptors(base, base.interceptors)
        return OkHttpClient.Builder()
            .readTimeout(5, TimeUnit.SECONDS)
            .apply {
                for (i in hooked) addInterceptor(i)
                for (i in base.networkInterceptors) addNetworkInterceptor(i)
            }
            .build()
    }

    @Test
    fun okHttpSyncCallEmitsAsyncApiSpanWithAllFieldsAndTraceSection() {
        LibraryLookup.resolverForTest = { cls ->
            if (cls.startsWith("com.vendor.analytics.")) "com.vendor:analytics" else null
        }
        val h = newHarness(initialMain = false, initialTid = 4120)
        h.recorder.onScreenTransition(
            ts = 1_700_000_000_000L,
            screen = ScreenRef("Catalog", "com.example.shop.CatalogActivity", ScreenKind.ACTIVITY),
            visit = 3,
            monoNs = h.nowNs.get(),
        )
        val server = startServer()
        server.enqueue(MockResponse().setHeader("Content-Type", "application/json").setBody("{\"items\":[]}"))

        val client = OkHttpClient.Builder()
            .addInterceptor(h.autoInterceptor)
            .addNetworkInterceptor { chain ->
                h.nowNs.addAndGet(6_000_000L)
                chain.proceed(chain.request())
            }
            .build()

        val body = FakeAnalyticsClient.flush(client, server.url("/catalog?token=secret123#frag").toString())
        assertEquals("{\"items\":[]}", body)

        val req = h.httpRequests().single()
        val httpId = (req["id"] as Double).toInt()
        val apiSpan = h.apiSpans().single()
        val spanId = (apiSpan["id"] as Double).toInt()

        assertEquals("api", apiSpan["kind"])
        assertEquals("GET /catalog", apiSpan["name"])
        assertEquals("com.vendor:analytics", apiSpan["lib"])
        assertEquals(httpId.toDouble(), (apiSpan["ref"] as Map<*, *>)["http"])
        assertEquals(4120.0, apiSpan["thread"])
        assertNull("Background api spans omit visit for interval attribution", apiSpan["visit"])
        assertNull("Live session api spans are not flagged startup", apiSpan["startup"])
        assertEquals(true, apiSpan["sectioned"])
        assertTrue((apiSpan["durNs"] as String).toLong() >= 6_000_000L)
        assertEquals(
            listOf("beginAsync:GET /catalog:$spanId", "endAsync:GET /catalog:$spanId"),
            h.trace.events,
        )
    }

    @Test
    fun okHttpAsyncEnqueueEmitsApiSpanAttributedToDispatcherThreadEvenWhenBodyClosedElsewhere() {
        val dispatcherTid = 7001
        val closingTid = 7002
        val h = newHarness(initialMain = false, initialTid = dispatcherTid)
        val server = startServer()
        server.enqueue(MockResponse().setHeader("Content-Type", "text/plain").setBody("async-payload"))

        val client = OkHttpClient.Builder()
            .addInterceptor(h.autoInterceptor)
            .addNetworkInterceptor { chain ->
                h.nowNs.addAndGet(4_000_000L)
                chain.proceed(chain.request())
            }
            .build()

        val responseRef = AtomicReference<Response>()
        val failureRef = AtomicReference<IOException>()
        val onResponseLatch = CountDownLatch(1)
        val request = Request.Builder()
            .url(server.url("/events?api_key=hidden"))
            .post("{\"a\":1}".toRequestBody("application/json".toMediaType()))
            .build()
        client.newCall(request).enqueue(object : Callback {
            override fun onFailure(call: Call, e: IOException) {
                failureRef.set(e)
                onResponseLatch.countDown()
            }

            override fun onResponse(call: Call, response: Response) {
                responseRef.set(response)
                onResponseLatch.countDown()
            }
        })
        assertTrue(onResponseLatch.await(5, TimeUnit.SECONDS))
        assertNull(failureRef.get())

        // Consume and close the response body on a different thread (with a different TID).
        val consumedRef = AtomicReference<String>()
        val closeLatch = CountDownLatch(1)
        Thread {
            h.tid.set(closingTid)
            h.nowNs.addAndGet(3_000_000L)
            responseRef.get().use { resp ->
                consumedRef.set(resp.body!!.string())
            }
            closeLatch.countDown()
        }.start()
        assertTrue(closeLatch.await(5, TimeUnit.SECONDS))
        assertEquals("async-payload", consumedRef.get())

        val req = h.httpRequests().single()
        val httpId = (req["id"] as Double).toInt()
        val apiSpan = h.apiSpans().single()
        val spanId = (apiSpan["id"] as Double).toInt()

        assertEquals("POST /events", apiSpan["name"])
        assertEquals(httpId.toDouble(), (apiSpan["ref"] as Map<*, *>)["http"])
        assertEquals(dispatcherTid.toDouble(), apiSpan["thread"])
        assertNull(apiSpan["visit"])
        assertNull(apiSpan["lib"])
        assertTrue((apiSpan["durNs"] as String).toLong() >= 7_000_000L)
        assertEquals(
            listOf("beginAsync:POST /events:$spanId", "endAsync:POST /events:$spanId"),
            h.trace.events,
        )
    }

    @Test
    fun retrofitOkHttpCallEmitsApiSpanWithRetrofitInvocationLib() {
        LibraryLookup.resolverForTest = { cls ->
            if (cls.startsWith("com.vendor.payments.")) "com.vendor:payments" else null
        }
        val h = newHarness(initialMain = false, initialTid = 4500)
        val server = startServer()
        server.enqueue(MockResponse().setBody("{\"ok\":true}"))
        server.enqueue(MockResponse().setBody("{\"ok\":true}"))

        val client = OkHttpClient.Builder()
            .addInterceptor(h.autoInterceptor)
            .addNetworkInterceptor { chain ->
                h.nowNs.addAndGet(5_000_000L)
                chain.proceed(chain.request())
            }
            .build()

        // 1. Third-party Retrofit interface.
        val vendorMethod = FakeVendorPaymentsApi::class.java.getMethod("charge")
        val vendorReq = Request.Builder()
            .url(server.url("/v1/charge?secret=abc"))
            .post("{}".toRequestBody("application/json".toMediaType()))
            .tag(Invocation::class.java, Invocation(vendorMethod))
            .build()
        client.newCall(vendorReq).execute().use { assertEquals(200, it.code) }

        // 2. App-owned Retrofit interface.
        val appMethod = FakeAppCatalogApi::class.java.getMethod("list")
        val appReq = Request.Builder()
            .url(server.url("/v1/items"))
            .tag(Invocation::class.java, Invocation(appMethod))
            .build()
        client.newCall(appReq).execute().use { assertEquals(200, it.code) }

        val requests = h.httpRequests()
        val spans = h.apiSpans()
        assertEquals(2, requests.size)
        assertEquals(2, spans.size)

        val vendorSpan = spans.single { it["name"] == "POST /v1/charge" }
        assertEquals("com.vendor:payments", vendorSpan["lib"])
        assertEquals((requests[0]["id"] as Double), (vendorSpan["ref"] as Map<*, *>)["http"])
        assertEquals(4500.0, vendorSpan["thread"])
        assertNull(vendorSpan["visit"])

        val appSpan = spans.single { it["name"] == "GET /v1/items" }
        assertNull("App-owned Retrofit interface omits lib", appSpan["lib"])
        assertEquals((requests[1]["id"] as Double), (appSpan["ref"] as Map<*, *>)["http"])
    }

    @Test
    fun okHttpBodilessStreamingMockedAndFailedCallsEmitAndEndApiSpansOnce() {
        val h = newHarness(initialMain = false, initialTid = 4600)
        val server = startServer()
        server.enqueue(MockResponse().setResponseCode(204))
        server.enqueue(MockResponse().setHeader("Content-Type", "text/event-stream").setBody("data: hi\n\n"))

        val client = OkHttpClient.Builder()
            .addInterceptor(h.autoInterceptor)
            .addNetworkInterceptor { chain ->
                h.nowNs.addAndGet(3_000_000L)
                chain.proceed(chain.request())
            }
            .build()

        // 1. 204 bodiless response (finishes at headers).
        client.newCall(Request.Builder().url(server.url("/no-content")).build()).execute().use {
            assertEquals(204, it.code)
        }
        // 2. SSE streaming response (finishes at headers).
        client.newCall(Request.Builder().url(server.url("/stream")).build()).execute().use {
            assertEquals(200, it.code)
        }
        // 3. Mocked response with delay (advance fake clock during delay via a small real delay + hook? Use custom clock).
        val base = server.url("/").toString()
        h.link.gateway(GatewayMessage.Mocks(1, 2))
        h.link.gateway(GatewayMessage.Mock(1, 0, mockRule(id = "m1", url = base + "mock-ok", delayMs = 0, body = "mocked")))
        h.link.gateway(
            GatewayMessage.Mock(
                1,
                1,
                mockRule(id = "m2", url = base + "mock-timeout", action = MockAction.TIMEOUT, delayMs = 0),
            ),
        )
        // For mocked 200: advance clock before reading body so duration crosses 1 ms threshold.
        client.newCall(Request.Builder().url(server.url("/mock-ok")).build()).execute().use { resp ->
            h.nowNs.addAndGet(4_000_000L)
            assertEquals("mocked", resp.body!!.string())
        }
        // 4. Failed call (network interceptor advances clock and throws IOException).
        val failingClient = OkHttpClient.Builder()
            .addInterceptor(h.autoInterceptor)
            .addNetworkInterceptor {
                h.nowNs.addAndGet(4_000_000L)
                throw IOException("boom")
            }
            .build()
        try {
            failingClient.newCall(Request.Builder().url(server.url("/fail")).build()).execute()
        } catch (_: IOException) {
            // Expected.
        }

        val spans = h.apiSpans()
        val names = spans.map { it["name"] }.toSet()
        assertEquals(setOf("GET /no-content", "GET /stream", "GET /mock-ok", "GET /fail"), names)
        assertEquals(4, spans.size)
        // Every beginAsync must have a matching endAsync (zero leaked Trace sections).
        val begins = h.trace.events.filter { it.startsWith("beginAsync:") }
        val ends = h.trace.events.filter { it.startsWith("endAsync:") }
        assertEquals(4, begins.size)
        assertEquals(4, ends.size)
    }

    @Test
    fun httpUrlConnectionEmitsAsyncApiSpanAndPreservesStartThreadOnCrossThreadEnd() {
        val startTid = 5100
        val reaperTid = 9999
        val h = newHarness(
            initialMain = false,
            initialTid = startTid,
            libraryResolver = { "com.vendor:fetcher" },
        )
        val server = startServer()
        server.enqueue(MockResponse().setHeader("Content-Type", "text/plain").setBody("hello"))

        val conn = UrlConnectionCapture.wrap(
            server.url("/items?token=secret").toUrl().openConnection(),
            h.capture,
            callerClassOverride = "com.vendor.fetcher.Loader",
        ) as HttpURLConnection
        assertEquals(200, conn.responseCode)

        // Simulate cross-thread finalization (e.g. idle-timeout / GC reaper / disconnect on another thread).
        val done = CountDownLatch(1)
        Thread {
            h.tid.set(reaperTid)
            h.nowNs.addAndGet(5_000_000L)
            conn.disconnect()
            done.countDown()
        }.start()
        assertTrue(done.await(5, TimeUnit.SECONDS))

        val req = h.httpRequests().single()
        val httpId = (req["id"] as Double).toInt()
        val apiSpan = h.apiSpans().single()
        val spanId = (apiSpan["id"] as Double).toInt()

        assertEquals("api", apiSpan["kind"])
        assertEquals("GET /items", apiSpan["name"])
        assertEquals("com.vendor:fetcher", apiSpan["lib"])
        assertEquals(httpId.toDouble(), (apiSpan["ref"] as Map<*, *>)["http"])
        assertEquals(
            "Span thread must stay the thread that started the HTTP call, not the ending/reaper thread",
            startTid.toDouble(),
            apiSpan["thread"],
        )
        assertNull(apiSpan["visit"])
        assertEquals(
            listOf("beginAsync:GET /items:$spanId", "endAsync:GET /items:$spanId"),
            h.trace.events,
        )
    }

    @Test
    fun nestedOkHttpCallsEmitIndependentApiSpansWithOwnRefsLibsAndAsyncSections() {
        LibraryLookup.resolverForTest = { cls ->
            when {
                cls.startsWith("com.vendor.analytics.") -> "com.vendor:analytics"
                cls.startsWith("com.vendor.payments.") -> "com.vendor:payments"
                else -> null
            }
        }
        val h = newHarness(initialMain = false, initialTid = 4800)
        val server = startServer()
        server.enqueue(MockResponse().setBody("inner-token"))
        server.enqueue(MockResponse().setBody("outer-data"))

        val innerClient = OkHttpClient.Builder()
            .addInterceptor(h.autoInterceptor)
            .addNetworkInterceptor { chain ->
                h.nowNs.addAndGet(3_000_000L)
                chain.proceed(chain.request())
            }
            .build()
        val outerClient = OkHttpClient.Builder()
            .addInterceptor(h.autoInterceptor)
            .addInterceptor { chain ->
                h.nowNs.addAndGet(1_000_000L)
                chain.proceed(chain.request())
            }
            .addInterceptor(VendorNestedCallInterceptor(innerClient, server.url("/token").toString()))
            .addNetworkInterceptor { chain ->
                h.nowNs.addAndGet(3_000_000L)
                chain.proceed(chain.request())
            }
            .build()

        // Outer call encloses inner call on the same thread.
        val outerBody = FakeAnalyticsClient.flush(outerClient, server.url("/outer").toString())
        assertEquals("outer-data", outerBody)

        val requests = h.httpRequests()
        assertEquals(2, requests.size)
        val outerReq = requests.single { (it["url"] as String).endsWith("/outer") }
        val innerReq = requests.single { (it["url"] as String).endsWith("/token") }

        val spans = h.apiSpans()
        assertEquals(2, spans.size)
        val outerSpan = spans.single { it["name"] == "GET /outer" }
        val innerSpan = spans.single { it["name"] == "GET /token" }

        assertNotEquals(outerSpan["id"], innerSpan["id"])
        assertEquals("com.vendor:analytics", outerSpan["lib"])
        assertEquals("com.vendor:payments", innerSpan["lib"])
        assertEquals(outerReq["id"], (outerSpan["ref"] as Map<*, *>)["http"])
        assertEquals(innerReq["id"], (innerSpan["ref"] as Map<*, *>)["http"])
        assertEquals(outerSpan["id"], innerSpan["parent"])

        val outerId = (outerSpan["id"] as Double).toInt()
        val innerId = (innerSpan["id"] as Double).toInt()
        assertTrue(h.trace.events.contains("beginAsync:GET /outer:$outerId"))
        assertTrue(h.trace.events.contains("endAsync:GET /outer:$outerId"))
        assertTrue(h.trace.events.contains("beginAsync:GET /token:$innerId"))
        assertTrue(h.trace.events.contains("endAsync:GET /token:$innerId"))
    }

    @Test
    fun excludedHostEmitsMetadataOnlyApiSpanForOkHttpAndHttpUrlConnection() {
        val rawResponses = CopyOnWriteArrayList<HttpResponseRecord>()
        val h = newHarness(
            excludedHosts = setOf("127.0.0.1"),
            libraryResolver = { "com.vendor:telemetry" },
            onRawResponse = { rawResponses += it },
        )
        LibraryLookup.resolverForTest = { cls ->
            if (cls.startsWith("com.vendor.analytics.")) "com.vendor:analytics" else null
        }
        val server = startServer("127.0.0.1")
        val baseUrl = "http://127.0.0.1:${server.port}"
        server.enqueue(MockResponse().setHeader("Content-Type", "application/json").setBody("{\"secret\":\"ok1\"}"))
        server.enqueue(MockResponse().setHeader("Content-Type", "application/json").setBody("{\"secret\":\"ok2\"}"))

        // 1. OkHttp call to excluded host.
        val client = OkHttpClient.Builder()
            .addInterceptor(h.autoInterceptor)
            .addNetworkInterceptor { chain ->
                h.nowNs.addAndGet(4_000_000L)
                chain.proceed(chain.request())
            }
            .build()
        val okReq = Request.Builder()
            .url("$baseUrl/telemetry?token=secret-value")
            .post("{\"password\":\"topsecret\"}".toRequestBody("application/json".toMediaType()))
            .build()
        client.newCall(okReq).execute().use { assertEquals("{\"secret\":\"ok1\"}", it.body!!.string()) }

        // 2. HttpURLConnection call to excluded host.
        val conn = UrlConnectionCapture.wrap(
            java.net.URL("$baseUrl/beacon?api_key=secret-value").openConnection(),
            h.capture,
            callerClassOverride = "com.vendor.telemetry.Beacon",
        ) as HttpURLConnection
        assertEquals(200, conn.responseCode)
        h.nowNs.addAndGet(4_000_000L)
        assertEquals("{\"secret\":\"ok2\"}", conn.inputStream.bufferedReader().use { it.readText() })

        // Bodies must be omitted on excluded host.
        assertEquals(2, rawResponses.size)
        assertTrue(rawResponses.all { it.body?.bytes == null })
        val reqMessages = h.httpRequests()
        assertEquals(2, reqMessages.size)
        assertNull(((reqMessages[0]["body"] as Map<*, *>)["text"]))

        // Metadata-only api spans must still be emitted and linked without leaking host/query/body.
        val spans = h.apiSpans()
        assertEquals(2, spans.size)
        val okSpan = spans.single { it["name"] == "POST /telemetry" }
        val hucSpan = spans.single { it["name"] == "GET /beacon" }
        assertEquals(reqMessages[0]["id"], (okSpan["ref"] as Map<*, *>)["http"])
        assertEquals(reqMessages[1]["id"], (hucSpan["ref"] as Map<*, *>)["http"])
        assertEquals("com.vendor:telemetry", hucSpan["lib"])
        val serialized = spans.toString()
        assertFalse(serialized.contains("secret-value"))
        assertFalse(serialized.contains("topsecret"))
        assertFalse(serialized.contains("127.0.0.1"))
    }

    @Test
    fun excludedPackageEmitsNoHttpExchangeAndNoApiSpan() {
        val h = newHarness(excludedPackages = setOf("com.vendor.analytics"))
        val server = startServer()
        server.enqueue(MockResponse().setBody("ok-1"))
        server.enqueue(MockResponse().setBody("ok-2"))

        // 1. Excluded OkHttp client.
        val excludedClient = OkHttpClient()
        ExcludedOkHttpClients.markExcluded(excludedClient)
        hookedClient(excludedClient).newCall(Request.Builder().url(server.url("/excluded-ok")).build()).execute().use {
            h.nowNs.addAndGet(5_000_000L)
            assertEquals("ok-1", it.body!!.string())
        }

        // 2. Excluded HttpURLConnection caller package.
        val conn = UrlConnectionCapture.wrap(
            server.url("/excluded-huc").toUrl().openConnection(),
            h.capture,
            callerClassOverride = "com.vendor.analytics.Sender",
        ) as HttpURLConnection
        assertEquals(200, conn.responseCode)
        h.nowNs.addAndGet(5_000_000L)
        assertEquals("ok-2", conn.inputStream.bufferedReader().use { it.readText() })

        assertTrue(h.httpRequests().isEmpty())
        assertTrue(h.apiSpans().isEmpty())
        assertTrue(h.trace.events.isEmpty())
    }

    @Test
    fun noApiSpanWhenRecordingIsOffOrProtocolBelow16() {
        val server = startServer()
        server.enqueue(MockResponse().setBody("off-ok"))
        server.enqueue(MockResponse().setBody("off-huc"))
        server.enqueue(MockResponse().setBody("v15-ok"))
        server.enqueue(MockResponse().setBody("v15-huc"))

        // A. Recording is OFF (no LionscopeBuildInfo -> TimelineRecorder stays Mode.OFF).
        val off = newHarness(protocolVersion = DEVICE_PROTOCOL_V16, buildInfoPresent = false)
        assertEquals(TimelineRecorder.Mode.OFF, off.recorder.mode)
        val offClient = OkHttpClient.Builder()
            .addInterceptor(off.autoInterceptor)
            .addNetworkInterceptor { chain ->
                off.nowNs.addAndGet(5_000_000L)
                chain.proceed(chain.request())
            }
            .build()
        offClient.newCall(Request.Builder().url(server.url("/off-ok")).build()).execute().use {
            assertEquals("off-ok", it.body!!.string())
        }
        val offConn = UrlConnectionCapture.wrap(server.url("/off-huc").toUrl().openConnection(), off.capture) as HttpURLConnection
        assertEquals(200, offConn.responseCode)
        off.nowNs.addAndGet(5_000_000L)
        assertEquals("off-huc", offConn.inputStream.bufferedReader().use { it.readText() })

        assertEquals(2, off.httpRequests().size)
        assertTrue(off.apiSpans().isEmpty())
        assertTrue(off.trace.events.isEmpty())

        // B. Live Protocol 15 session while TimelineRecorder is still in STARTUP_BUFFERING:
        //    must NOT emit api spans into the startup ring buffer.
        val v15 = newHarness(protocolVersion = DEVICE_PROTOCOL_V15, buildInfoPresent = true)
        assertEquals(TimelineRecorder.Mode.STARTUP_BUFFERING, v15.recorder.mode)
        assertTrue(v15.capture.isActive)
        assertFalse(v15.capture.isProtocol16)

        val v15Client = OkHttpClient.Builder()
            .addInterceptor(v15.autoInterceptor)
            .addNetworkInterceptor { chain ->
                v15.nowNs.addAndGet(5_000_000L)
                chain.proceed(chain.request())
            }
            .build()
        v15Client.newCall(Request.Builder().url(server.url("/v15-ok")).build()).execute().use {
            assertEquals("v15-ok", it.body!!.string())
        }
        val v15Conn = UrlConnectionCapture.wrap(server.url("/v15-huc").toUrl().openConnection(), v15.capture) as HttpURLConnection
        assertEquals(200, v15Conn.responseCode)
        v15.nowNs.addAndGet(5_000_000L)
        assertEquals("v15-huc", v15Conn.inputStream.bufferedReader().use { it.readText() })

        assertEquals(2, v15.httpRequests().size)
        assertEquals(0, v15.recorder.spanRing()?.size() ?: 0)
        assertTrue(v15.trace.events.isEmpty())
    }

    @Test
    fun mainThreadSetsCausalVisitBackgroundOmitsVisitAndStartupModeFlagsStartup() {
        val h = newHarness(welcomeSession = false, initialMain = true)
        assertEquals(TimelineRecorder.Mode.STARTUP_BUFFERING, h.recorder.mode)

        // 1. Direct beginApiSpan check in startup buffering mode (end-to-end startup exchange spans arrive with #79):
        //    flags startup = true and sets visit on main thread.
        h.recorder.onScreenTransition(
            ts = 1_700_000_000_000L,
            screen = ScreenRef("Splash", "com.example.shop.SplashActivity", ScreenKind.ACTIVITY),
            visit = 1,
            monoNs = h.nowNs.get(),
        )
        val startupToken = h.capture.beginApiSpan("GET", "https://api.example.com/config?k=1", "com.vendor:cfg", 11)
        assertNotNull(startupToken)
        h.nowNs.addAndGet(4_000_000L)
        h.capture.endApiSpan(startupToken)

        // Connect verified v16 session and enter visit 2.
        h.link.welcome(true, version = DEVICE_PROTOCOL_V16, inspectOnly = false, proven = true)
        h.recorder.onScreenTransition(
            ts = 1_700_000_001_000L,
            screen = ScreenRef("Home", "com.example.shop.HomeActivity", ScreenKind.ACTIVITY),
            visit = 2,
            monoNs = h.nowNs.get(),
        )

        val server = startServer()
        server.enqueue(MockResponse().setBody("main-ok"))
        server.enqueue(MockResponse().setBody("bg-ok"))

        // 2. Main-thread call during visit 2 -> sets thread = "main", visit = 2, startup omitted.
        h.onMain.set(true)
        val mainConn = UrlConnectionCapture.wrap(server.url("/main-call").toUrl().openConnection(), h.capture) as HttpURLConnection
        assertEquals(200, mainConn.responseCode)
        h.nowNs.addAndGet(4_000_000L)
        assertEquals("main-ok", mainConn.inputStream.bufferedReader().use { it.readText() })

        // 3. Background-thread call during visit 2 -> sets thread = 5555, omits visit (interval attribution).
        h.onMain.set(false)
        h.tid.set(5555)
        val bgClient = OkHttpClient.Builder()
            .addInterceptor(h.autoInterceptor)
            .addNetworkInterceptor { chain ->
                h.nowNs.addAndGet(4_000_000L)
                chain.proceed(chain.request())
            }
            .build()
        bgClient.newCall(Request.Builder().url(server.url("/bg-call")).build()).execute().use {
            assertEquals("bg-ok", it.body!!.string())
        }

        val spans = h.apiSpans()
        assertEquals(3, spans.size)

        val startupSpan = spans.single { it["name"] == "GET /config" }
        assertEquals(true, startupSpan["startup"])
        assertEquals("main", startupSpan["thread"])
        assertEquals(1.0, startupSpan["visit"])
        assertEquals(11.0, (startupSpan["ref"] as Map<*, *>)["http"])

        val mainSpan = spans.single { it["name"] == "GET /main-call" }
        assertNull(mainSpan["startup"])
        assertEquals("main", mainSpan["thread"])
        assertEquals(2.0, mainSpan["visit"])

        val bgSpan = spans.single { it["name"] == "GET /bg-call" }
        assertNull(bgSpan["startup"])
        assertEquals(5555.0, bgSpan["thread"])
        assertNull("Background api span must omit visit", bgSpan["visit"])
    }

    @Test
    fun apiSpanNameStripsQueryFragmentAndHostEvenOnMalformedUrlsWithSlashInQuery() {
        // Confirm these malformed URLs actually trigger URISyntaxException so the fallback branch is exercised.
        val uriRejectedUrls = listOf(
            "https://api.example.com?token=a b/secret",
            "https://api.example.com#token=a b/secret",
            "https://h/p|x?q=1/2",
            "https://api.example.com/v1/items?filter=a b/c&token=x",
        )
        for (raw in uriRejectedUrls) {
            try {
                URI(raw)
                fail("Expected java.net.URI to reject $raw so the apiSpanName fallback runs")
            } catch (_: URISyntaxException) {
                // Expected.
            }
        }

        assertEquals(
            "GET /v1/items",
            NetworkCapture.apiSpanName("GET", "https://user:pass@api.example.com/v1/items?token=secret#frag"),
        )
        assertEquals(
            "POST /v1/items",
            NetworkCapture.apiSpanName("POST", "https://api.example.com/v1/items?filter=a b/c&token=x"),
        )
        assertEquals(
            "GET /p|x",
            NetworkCapture.apiSpanName("GET", "https://h/p|x?q=1/2"),
        )
        assertEquals(
            "GET /",
            NetworkCapture.apiSpanName("GET", "https://api.example.com?token=a b/secret"),
        )
        assertEquals(
            "GET /",
            NetworkCapture.apiSpanName("GET", "https://api.example.com#token=a b/secret"),
        )
        assertEquals(
            "GET /",
            NetworkCapture.apiSpanName("GET", "https://api.example.com"),
        )
        assertEquals(
            "GET /a b",
            NetworkCapture.apiSpanName("GET", "https://api.example.com/a\nb?token=secret"),
        )

        // Drive a URI-rejected URL (accepted by java.net.URL) end-to-end through UrlConnectionCapture.wrap.
        val h = newHarness(initialMain = false, initialTid = 5200)
        val rawUrl = URL("https://api.example.com?token=a b/secret")
        val fakeConn = object : HttpURLConnection(rawUrl) {
            private val body = "ok".toByteArray(Charsets.UTF_8)
            override fun connect() = Unit
            override fun disconnect() = Unit
            override fun usingProxy(): Boolean = false
            override fun getResponseCode(): Int = 200
            override fun getHeaderField(n: Int): String? = if (n == 0) "HTTP/1.1 200 OK" else null
            override fun getHeaderFieldKey(n: Int): String? = null
            override fun getHeaderFields(): Map<String, List<String>> = mapOf(null.toString() to emptyList())
            override fun getContentLengthLong(): Long = body.size.toLong()
            override fun getContentType(): String = "text/plain"
            override fun getInputStream(): InputStream = ByteArrayInputStream(body)
        }
        val wrapped = UrlConnectionCapture.wrap(fakeConn, h.capture) as HttpURLConnection
        assertEquals(200, wrapped.responseCode)
        h.nowNs.addAndGet(4_000_000L)
        assertEquals("ok", wrapped.inputStream.bufferedReader().use { it.readText() })

        val req = h.httpRequests().single()
        val apiSpan = h.apiSpans().single()
        assertEquals("GET /", apiSpan["name"])
        assertEquals(req["id"], (apiSpan["ref"] as Map<*, *>)["http"])
        assertFalse(apiSpan["name"].toString().contains("secret"))
    }

    @Test
    fun apiSpanStartNsMatchesExchangeStartEvenWhenRequestBodyCopyAdvancesClock() {
        val h = newHarness(initialMain = false, initialTid = 6100)
        val expectedStartNs = h.nowNs.get()
        val server = startServer()
        server.enqueue(MockResponse().setBody("ok"))

        val client = OkHttpClient.Builder()
            .addInterceptor(h.autoInterceptor)
            .addNetworkInterceptor { chain ->
                h.nowNs.addAndGet(5_000_000L)
                chain.proceed(chain.request())
            }
            .build()

        // Simulate requestBody copy taking 7 ms between capture.begin() and beginApiSpan().
        val payload = "{\"n\":1}".toByteArray(Charsets.UTF_8)
        var writes = 0
        val slowBody = object : RequestBody() {
            override fun contentType(): MediaType = "application/json".toMediaType()
            override fun contentLength(): Long = payload.size.toLong()
            override fun writeTo(sink: BufferedSink) {
                if (writes++ == 0) {
                    h.nowNs.addAndGet(7_000_000L)
                }
                sink.write(payload)
            }
        }
        val req = Request.Builder().url(server.url("/upload")).post(slowBody).build()
        client.newCall(req).execute().use { assertEquals("ok", it.body!!.string()) }

        val apiSpan = h.apiSpans().single()
        assertEquals(expectedStartNs.toString(), apiSpan["startNs"])
        assertEquals((12_000_000L).toString(), apiSpan["durNs"])
    }

    @Test
    fun spanEndingAfterSessionChangesDoesNotLandInNewSessionRing() {
        val h = newHarness(initialMain = false, initialTid = 6200)
        val server = startServer()
        server.enqueue(MockResponse().setHeader("Content-Type", "text/plain").setBody("session-1-body"))
        server.enqueue(MockResponse().setHeader("Content-Type", "text/plain").setBody("session-2-body"))

        val client = OkHttpClient.Builder()
            .addInterceptor(h.autoInterceptor)
            .addNetworkInterceptor { chain ->
                h.nowNs.addAndGet(4_000_000L)
                chain.proceed(chain.request())
            }
            .build()

        // Start a request in Session 1 and keep its response body open across a session transition.
        val session1Resp = client.newCall(Request.Builder().url(server.url("/session-1")).build()).execute()

        // End Session 1 and start Session 2 on the same link.
        h.link.welcome(false)
        h.link.welcome(true, version = DEVICE_PROTOCOL_V16, inspectOnly = false, proven = true)
        h.link.v16Lines.clear()
        h.link.v7Lines.clear()

        // Now finish reading/closing Session 1's response while Session 2 is active.
        h.nowNs.addAndGet(4_000_000L)
        session1Resp.use { assertEquals("session-1-body", it.body!!.string()) }

        // Execute a real Session 2 request.
        client.newCall(Request.Builder().url(server.url("/session-2")).build()).execute().use {
            assertEquals("session-2-body", it.body!!.string())
        }

        val session2Reqs = h.httpRequests()
        assertEquals(1, session2Reqs.size)
        val session2Spans = h.apiSpans()
        assertEquals(1, session2Spans.size)
        assertEquals("GET /session-2", session2Spans[0]["name"])
        assertEquals(session2Reqs[0]["id"], (session2Spans[0]["ref"] as Map<*, *>)["http"])

        val begins = h.trace.events.filter { it.startsWith("beginAsync:") }
        val ends = h.trace.events.filter { it.startsWith("endAsync:") }
        assertEquals("Every opened Trace async section must be closed exactly once", begins.size, ends.size)
    }

    @Test
    fun unclosedOkHttpResponseBodyEndsApiSpanAndTraceSectionAtSessionEnd() {
        val h = newHarness(initialMain = false, initialTid = 6300)
        val server = startServer()
        server.enqueue(MockResponse().setHeader("Content-Type", "text/plain").setBody("leaked-body"))

        val client = OkHttpClient.Builder()
            .addInterceptor(h.autoInterceptor)
            .addNetworkInterceptor { chain ->
                h.nowNs.addAndGet(4_000_000L)
                chain.proceed(chain.request())
            }
            .build()

        // Intentionally never read or close the response body before session ends.
        val leakedResponse = client.newCall(Request.Builder().url(server.url("/never-closed")).build()).execute()
        assertEquals(1, h.trace.events.count { it.startsWith("beginAsync:GET /never-closed:") })
        assertEquals(0, h.trace.events.count { it.startsWith("endAsync:GET /never-closed:") })

        // Session ends -> open OkHttp span token and Trace async section are closed immediately.
        h.link.welcome(false)
        assertEquals(1, h.trace.events.count { it.startsWith("endAsync:GET /never-closed:") })

        // Closing the leaked body later (even after a new session starts) must not double-end Trace or emit a span.
        h.link.welcome(true, version = DEVICE_PROTOCOL_V16, inspectOnly = false, proven = true)
        h.link.v16Lines.clear()
        leakedResponse.close()
        assertEquals(1, h.trace.events.count { it.startsWith("endAsync:GET /never-closed:") })
        assertTrue(h.apiSpans().isEmpty())
    }

    @Test
    fun manualPlusAutoInterceptorEmitsSingleApiSpanPerExchange() {
        val h = newHarness(initialMain = false, initialTid = 6400)
        val manual = LionscopeOkHttpInterceptor(h.capture, isAuto = false)
        val server = startServer()
        server.enqueue(MockResponse().setBody("app-manual"))
        server.enqueue(MockResponse().setBody("net-manual"))

        // 1. Client carrying both a copied auto-interceptor (e.g. from newBuilder) and a manual app interceptor.
        val baseApp = OkHttpClient.Builder()
            .addInterceptor(h.autoInterceptor)
            .addInterceptor(manual)
            .build()
        val appClient = hookedClient(baseApp).newBuilder()
            .addNetworkInterceptor { chain ->
                h.nowNs.addAndGet(4_000_000L)
                chain.proceed(chain.request())
            }
            .build()
        appClient.newCall(Request.Builder().url(server.url("/manual-app")).build()).execute().use {
            assertEquals("app-manual", it.body!!.string())
        }

        // 2. Client with a manual network interceptor plus auto hook suppression.
        val baseNet = OkHttpClient.Builder()
            .addInterceptor(h.autoInterceptor)
            .addNetworkInterceptor(manual)
            .build()
        val netClient = hookedClient(baseNet).newBuilder()
            .addNetworkInterceptor { chain ->
                h.nowNs.addAndGet(4_000_000L)
                chain.proceed(chain.request())
            }
            .build()
        netClient.newCall(Request.Builder().url(server.url("/manual-net")).build()).execute().use {
            assertEquals("net-manual", it.body!!.string())
        }

        val reqs = h.httpRequests()
        val spans = h.apiSpans()
        assertEquals(2, reqs.size)
        assertEquals(2, spans.size)
        assertEquals(listOf("GET /manual-app", "GET /manual-net"), spans.map { it["name"] })
        assertEquals(reqs[0]["id"], (spans[0]["ref"] as Map<*, *>)["http"])
        assertEquals(reqs[1]["id"], (spans[1]["ref"] as Map<*, *>)["http"])
    }

    @Test
    fun redirectProducesSingleApiSpanForAppInterceptorAndPerHopForNetworkInterceptor() {
        val h = newHarness(initialMain = false, initialTid = 6500)
        val manual = LionscopeOkHttpInterceptor(h.capture, isAuto = false)
        val server = startServer()

        // 1. Application interceptor (auto): 302 -> 200 yields 1 exchange and 1 api span covering both hops.
        server.enqueue(MockResponse().setResponseCode(302).setHeader("Location", "/final?secret=xyz"))
        server.enqueue(MockResponse().setBody("landed-app"))
        val appClient = OkHttpClient.Builder()
            .addInterceptor(h.autoInterceptor)
            .addNetworkInterceptor { chain ->
                h.nowNs.addAndGet(3_000_000L)
                chain.proceed(chain.request())
            }
            .build()
        appClient.newCall(Request.Builder().url(server.url("/start?token=abc")).build()).execute().use {
            assertEquals("landed-app", it.body!!.string())
        }

        val appReqs = h.httpRequests()
        val appSpans = h.apiSpans()
        assertEquals(1, appReqs.size)
        assertEquals(1, appSpans.size)
        assertEquals("GET /start", appSpans[0]["name"])
        assertEquals(appReqs[0]["id"], (appSpans[0]["ref"] as Map<*, *>)["http"])
        assertTrue((appSpans[0]["durNs"] as String).toLong() >= 6_000_000L)

        // 2. Manual network interceptor: 302 -> 200 yields 2 exchanges and 2 linked api spans (one per hop).
        h.link.v7Lines.clear()
        h.link.v16Lines.clear()
        server.enqueue(MockResponse().setResponseCode(302).setHeader("Location", "/final?secret=xyz"))
        server.enqueue(MockResponse().setBody("landed-net"))
        val netClient = OkHttpClient.Builder()
            .addNetworkInterceptor(manual)
            .addNetworkInterceptor { chain ->
                h.nowNs.addAndGet(3_000_000L)
                chain.proceed(chain.request())
            }
            .build()
        netClient.newCall(Request.Builder().url(server.url("/start?token=abc")).build()).execute().use {
            assertEquals("landed-net", it.body!!.string())
        }

        val netReqs = h.httpRequests()
        val netSpans = h.apiSpans()
        assertEquals(2, netReqs.size)
        assertEquals(2, netSpans.size)
        assertEquals(listOf("GET /start", "GET /final"), netSpans.map { it["name"] })
        assertEquals(netReqs[0]["id"], (netSpans[0]["ref"] as Map<*, *>)["http"])
        assertEquals(netReqs[1]["id"], (netSpans[1]["ref"] as Map<*, *>)["http"])
        assertFalse(netSpans.toString().contains("secret=xyz"))
    }

    @Test
    fun liveExchangeDuringWelcomeInsideStartupWindowIsNeverFlaggedStartup() {
        val nowNs = AtomicLong(1_000_000_000L)
        val trace = FakeTraceBridge(enabled = true)
        val link = FakeLink()
        val recorder = TimelineRecorder(
            nanoTime = { nowNs.get() },
            wallClock = { 1_700_000_000_000L },
            apiLevel = 34,
            readBuildInfoMainProcess = { "com.example.shop" },
            readApi28ProcessName = { "com.example.shop" },
            traceBridge = trace,
            runSenderThread = false,
            isMainThread = { false },
            currentTid = { 6600 },
        ).also { recorders += it }
        recorder.bootstrap()
        assertEquals(TimelineRecorder.Mode.STARTUP_BUFFERING, recorder.mode)

        val capture = NetworkCapture(
            nanoTime = { nowNs.get() },
            semanticSpansProvider = { recorder.semanticSpans },
        ).also { captures += it }
        val auto = LionscopeOkHttpInterceptor(capture, isAuto = true)
        val server = startServer()
        server.enqueue(MockResponse().setBody("live-during-welcome"))

        val racedResponse = AtomicReference<Response?>()
        val racedClient = OkHttpClient.Builder()
            .addInterceptor(auto)
            .addNetworkInterceptor { chain ->
                nowNs.addAndGet(4_000_000L)
                chain.proceed(chain.request())
            }
            .build()

        // Wrap FakeLink so we trigger a live OkHttp exchange immediately after NetworkCapture's session listener
        // activates capture, before any subsequent listener on the same welcome finishes.
        val interceptingLink = object : LinkPort by link {
            private var networkListenerSeen = false
            override fun addSessionListener(listener: (Boolean) -> Unit) {
                link.addSessionListener { active ->
                    val wasActive = capture.isActive
                    listener(active)
                    if (active && !wasActive && capture.isActive && !networkListenerSeen) {
                        networkListenerSeen = true
                        racedResponse.set(
                            racedClient.newCall(Request.Builder().url(server.url("/live-on-welcome")).build()).execute(),
                        )
                    }
                }
            }
        }

        // Wire using the real LionscopeRuntime listener registration order.
        LionscopeRuntime.attachTimelineAndNetwork(interceptingLink, recorder, capture)

        // Welcome a verified Protocol 16 session while inside the 30 s startup window.
        link.welcome(true, version = DEVICE_PROTOCOL_V16, inspectOnly = false, proven = true)
        assertEquals(TimelineRecorder.Mode.SESSION_ACTIVE, recorder.mode)

        // Finish reading the response that began during the welcome callback.
        val resp = racedResponse.get()
        assertNotNull("Expected live exchange to begin immediately after NetworkCapture activated", resp)
        nowNs.addAndGet(4_000_000L)
        resp!!.use { assertEquals("live-during-welcome", it.body!!.string()) }

        recorder.pumpOnce()
        val spans = link.v16Lines
            .map { TestJson.parse(it) as Map<*, *> }
            .filter { it["type"] == "spans" }
            .flatMap { (it["spans"] as List<*>).map { s -> s as Map<*, *> } }
            .filter { it["kind"] == "api" }
        assertEquals("Live exchange begun on welcome must be recorded once", 1, spans.size)
        val apiSpan = spans.single()
        assertEquals("GET /live-on-welcome", apiSpan["name"])
        assertNull("Live exchange begun on welcome must never be flagged startup", apiSpan["startup"])
    }
}
