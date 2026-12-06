package io.github.risyadul.lionscope

import io.github.risyadul.lionscope.probe.TimelineRecorder
import io.github.risyadul.lionscope.probe.TraceBridge
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.BufferedReader
import java.io.ByteArrayOutputStream
import java.net.HttpURLConnection
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.util.Collections
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong
import java.util.concurrent.locks.LockSupport
import java.util.zip.GZIPOutputStream

/**
 * Headless JVM tests for the pre-session startup network buffer (#79, ADR 0005):
 * - 30 s startup window, 256-exchange cap, 2 MiB byte cap, 64 KiB text-body cap;
 * - capture from both OkHttp (manual and automatic) and `HttpURLConnection` (including `openStream`);
 * - flushed with `startup: true` (and `lib`) only into a verified Protocol 16 profiling session;
 * - never sent to unverified links, inspect-only links, or pre-v16 sessions;
 * - proactive and lazy window expiry, eligibility (API 28+ static match and API 23–27 provisional),
 *   exclusions, in-flight startup exchanges spanning session connect, and paced burst flush over a real [DeviceLink].
 */
class StartupNetworkBufferTest {
    private val servers = ArrayList<MockWebServer>()
    private val captures = ArrayList<NetworkCapture>()
    private val json = "application/json; charset=utf-8".toMediaType()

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

    private fun startServer(): MockWebServer =
        MockWebServer().apply { start(InetAddress.getByName("127.0.0.1"), 0) }.also { servers += it }

    private fun newCapture(
        nanoTime: () -> Long = System::nanoTime,
        clock: () -> Long = System::currentTimeMillis,
        apiLevel: Int = 34,
        mainProcess: String? = "com.example.app",
        currentProcess: String? = "com.example.app",
        excludedHosts: Set<String> = emptySet(),
        excludedPackages: Set<String> = emptySet(),
        libraryResolver: (String?) -> String? = { null },
        startupWindowMs: Long = StartupNetworkBuffer.DEFAULT_STARTUP_WINDOW_MS,
        startupMaxExchanges: Int = StartupNetworkBuffer.DEFAULT_MAX_EXCHANGES,
        startupMaxBytes: Long = StartupNetworkBuffer.DEFAULT_MAX_BYTES,
        enableExpiryTimer: Boolean = false,
        flushChunkDelayMs: Long = 0L,
        flushSleepNanos: (Long) -> Unit = LockSupport::parkNanos,
        flushThreadStarter: (Runnable) -> Thread = StartupNetworkFlusher.defaultThreadStarter,
        elapsedSinceProcessStartMs: () -> Long = { 0L },
    ): Pair<NetworkCapture, FakeLink> {
        val link = FakeLink()
        val capture = NetworkCapture(
            nanoTime = nanoTime,
            clock = clock,
            log = { _, _ -> },
            excludedHostsProvider = { excludedHosts },
            excludedPackagesProvider = { excludedPackages },
            libraryResolver = libraryResolver,
            apiLevel = apiLevel,
            readBuildInfoMainProcess = { mainProcess },
            readApi28ProcessName = { currentProcess },
            startupWindowMs = startupWindowMs,
            startupMaxExchanges = startupMaxExchanges,
            startupMaxBytes = startupMaxBytes,
            enableStartupExpiryTimer = enableExpiryTimer,
            startupFlushChunkDelayMs = flushChunkDelayMs,
            startupFlushSleepNanos = flushSleepNanos,
            startupFlushThreadStarter = flushThreadStarter,
            elapsedSinceProcessStartMs = elapsedSinceProcessStartMs,
        ).also { captures += it }
        capture.attach(link)
        return capture to link
    }

    private fun FakeLink.messages(type: String): List<Map<*, *>> =
        v7Lines.map { TestJson.parse(it) as Map<*, *> }.filter { it["type"] == type }

    private fun okHttpClient(capture: NetworkCapture, lib: String? = null, isAuto: Boolean = true): OkHttpClient =
        OkHttpClient.Builder()
            .addInterceptor(LionscopeOkHttpInterceptor(capture, isAuto = isAuto, libResolver = { lib }))
            .build()

    @Test
    fun buffersOkHttpAndHttpUrlConnectionBeforeSessionAndFlushesWithStartupTrueOnVerifiedV16() {
        val web = startServer()
        var nowMs = 1_700_000_000_000L
        var nowNs = 1_000_000_000L
        val (capture, link) = newCapture(
            nanoTime = { nowNs },
            clock = { nowMs },
            libraryResolver = { cls -> if (cls == "com.vendor.sdk.Init") "com.vendor:sdk" else null },
        )

        // 1. OkHttp POST during cold start (before any session exists).
        web.enqueue(
            MockResponse()
                .setResponseCode(201)
                .setHeader("Content-Type", "application/json")
                .setBody("""{"ok":"okhttp"}"""),
        )
        val okClient = okHttpClient(capture, lib = "com.vendor:okhttp-sdk")
        val okReq = Request.Builder()
            .url(web.url("/startup/okhttp"))
            .header("Authorization", "Bearer startup-token")
            .post("""{"init":"okhttp"}""".toRequestBody(json))
            .build()
        okClient.newCall(okReq).execute().use { assertEquals("""{"ok":"okhttp"}""", it.body!!.string()) }

        // 2. HttpURLConnection GET during cold start.
        nowMs += 500L
        nowNs += 500_000_000L
        web.enqueue(
            MockResponse()
                .setResponseCode(200)
                .setHeader("Content-Type", "application/json")
                .setBody("""{"ok":"urlconn"}"""),
        )
        val conn = UrlConnectionCapture.wrap(
            web.url("/startup/urlconn").toUrl().openConnection(),
            capture,
            callerClassOverride = "com.vendor.sdk.Init",
        ) as HttpURLConnection
        assertEquals(200, conn.responseCode)
        val urlBody = conn.inputStream.bufferedReader().use { it.readText() }
        assertEquals("""{"ok":"urlconn"}""", urlBody)

        // Nothing sent yet while disconnected; both exchanges retained in memory.
        assertTrue(link.v7Lines.isEmpty())
        assertEquals(2, capture.startupBufferedCount())
        assertTrue(capture.startupBufferedBytes() > 0L)

        // 3. Verified Protocol 16 profiling session connects within 30 s -> both flush with startup: true.
        nowMs += 2_000L
        nowNs += 2_000_000_000L
        link.welcome(true, version = DEVICE_PROTOCOL_V16, inspectOnly = false, proven = true)

        assertEquals(0, capture.startupBufferedCount())
        assertEquals(0L, capture.startupBufferedBytes())
        assertFalse(capture.isStartupBuffering())

        val reqs = link.messages("httpRequest")
        val ress = link.messages("httpResponse")
        assertEquals(2, reqs.size)
        assertEquals(2, ress.size)

        assertEquals(true, reqs[0]["startup"])
        assertEquals("POST", reqs[0]["method"])
        assertTrue((reqs[0]["url"] as String).endsWith("/startup/okhttp"))
        assertEquals("com.vendor:okhttp-sdk", reqs[0]["lib"])
        assertEquals("""{"init":"okhttp"}""", (reqs[0]["body"] as Map<*, *>)["text"])
        // Protocol 16 >= 14 preserves original values including Authorization header.
        val okHeaders = (reqs[0]["headers"] as List<*>).map { (it as List<*>)[0] to it[1] }
        assertTrue(okHeaders.contains("Authorization" to "Bearer startup-token"))
        assertEquals(201.0, ress[0]["status"])
        assertEquals("""{"ok":"okhttp"}""", (ress[0]["body"] as Map<*, *>)["text"])

        assertEquals(true, reqs[1]["startup"])
        assertEquals("GET", reqs[1]["method"])
        assertTrue((reqs[1]["url"] as String).endsWith("/startup/urlconn"))
        assertEquals("com.vendor:sdk", reqs[1]["lib"])
        assertEquals(200.0, ress[1]["status"])
        assertEquals("""{"ok":"urlconn"}""", (ress[1]["body"] as Map<*, *>)["text"])

        // 4. Live request after session start must NOT carry `startup`.
        web.enqueue(MockResponse().setBody("""{"live":true}""").setHeader("Content-Type", "application/json"))
        okClient.newCall(Request.Builder().url(web.url("/live")).build()).execute().use { it.body!!.string() }
        val liveReq = link.messages("httpRequest").last()
        assertTrue((liveReq["url"] as String).endsWith("/live"))
        assertNull(liveReq["startup"])

        // 5. Disconnecting and reconnecting a second verified v16 session must NEVER replay startup exchanges.
        link.welcome(false)
        link.v7Lines.clear()
        link.welcome(true, version = DEVICE_PROTOCOL_V16, inspectOnly = false, proven = true)
        assertTrue(link.v7Lines.isEmpty())
    }

    @Test
    fun enforces256ExchangeCapEvictingOldestFirst() {
        val web = startServer()
        var nowNs = 1_000_000_000L
        val (capture, link) = newCapture(nanoTime = { nowNs })
        val client = okHttpClient(capture)

        val totalSent = StartupNetworkBuffer.DEFAULT_MAX_EXCHANGES + 14 // 270 requests
        repeat(totalSent) { i ->
            web.enqueue(MockResponse().setHeader("Content-Type", "text/plain").setBody("r-$i"))
            client.newCall(Request.Builder().url(web.url("/item/$i")).build()).execute().use {
                assertEquals("r-$i", it.body!!.string())
            }
            nowNs += 1_000_000L // +1 ms per request (0.27 s total, well under 30 s)
        }

        assertEquals(StartupNetworkBuffer.DEFAULT_MAX_EXCHANGES, capture.startupBufferedCount())
        assertEquals(14, capture.startupEvictedCount())
        assertTrue(capture.startupBufferedBytes() <= StartupNetworkBuffer.DEFAULT_MAX_BYTES)

        link.welcome(true, version = DEVICE_PROTOCOL_V16, inspectOnly = false, proven = true)
        val reqs = link.messages("httpRequest")
        val ress = link.messages("httpResponse")
        assertEquals(256, reqs.size)
        assertEquals(256, ress.size)
        // Oldest 14 (0..13) were evicted; 14..269 remain in chronological order.
        assertTrue((reqs.first()["url"] as String).endsWith("/item/14"))
        assertTrue((reqs.last()["url"] as String).endsWith("/item/${totalSent - 1}"))
        assertTrue(reqs.all { it["startup"] == true })
        assertEquals(reqs.map { it["id"] }, ress.map { it["id"] })
        // Finding 6: startup evictions are reported as `dropped` on the first flushed startup httpRequest.
        assertEquals(14.0, reqs.first()["dropped"])
        assertTrue(reqs.drop(1).all { it["dropped"] == 0.0 })
    }

    @Test
    fun enforces2MiBByteCapAnd64KiBTextBodyCap() {
        val web = startServer()
        var nowNs = 1_000_000_000L
        val (capture, link) = newCapture(nanoTime = { nowNs })
        val client = okHttpClient(capture)

        // Each response has an 80 KiB text body: must be capped at 64 KiB per body, and 40 of them (~2.56 MiB)
        // must evict oldest exchanges so retained bytes never exceed 2 MiB.
        val oversizedBody = "a".repeat(80 * 1024)
        repeat(40) { i ->
            web.enqueue(MockResponse().setHeader("Content-Type", "text/plain").setBody("$i:$oversizedBody"))
            client.newCall(Request.Builder().url(web.url("/big/$i")).build()).execute().use {
                assertEquals(oversizedBody.length + "$i:".length, it.body!!.string().length)
            }
            assertTrue(
                "Buffered bytes ${capture.startupBufferedBytes()} exceeded 2 MiB cap at i=$i",
                capture.startupBufferedBytes() <= StartupNetworkBuffer.DEFAULT_MAX_BYTES,
            )
            nowNs += 10_000_000L
        }

        val keptCount = capture.startupBufferedCount()
        assertTrue("Expected ~31 exchanges to fit in 2 MiB, got $keptCount", keptCount in 28..32)
        assertTrue(capture.startupEvictedCount() == 40 - keptCount)

        link.welcome(true, version = DEVICE_PROTOCOL_V16, inspectOnly = false, proven = true)
        val reqs = link.messages("httpRequest")
        val ress = link.messages("httpResponse")
        assertEquals(keptCount, reqs.size)
        assertEquals(keptCount, ress.size)
        // Oldest entries were evicted; the newest (39) is kept.
        assertTrue((reqs.last()["url"] as String).endsWith("/big/39"))
        assertTrue((reqs.first()["url"] as String).endsWith("/big/${40 - keptCount}"))

        // Verify 64 KiB text-body cap and truncation flag.
        val lastBody = ress.last()["body"] as Map<*, *>
        assertEquals(MAX_HTTP_BODY_BYTES, (lastBody["text"] as String).length)
        assertEquals(true, lastBody["truncated"])
        assertEquals((oversizedBody.length + "39:".length).toDouble(), lastBody["size"])
        assertEquals((40 - keptCount).toDouble(), reqs.first()["dropped"])
        assertTrue(reqs.drop(1).all { it["dropped"] == 0.0 })
    }

    @Test
    fun enforces2MiBByteCapForLargeRequestBodiesEvictingOldestFirst() {
        val web = startServer()
        var nowNs = 1_000_000_000L
        var maxBytesObservedAtRequestTime = 0L
        lateinit var captureRef: NetworkCapture
        val link = FakeLink()
        val capture = NetworkCapture(
            nanoTime = { nowNs },
            log = { _, _ -> },
            apiLevel = 34,
            readBuildInfoMainProcess = { "com.example.app" },
            readApi28ProcessName = { "com.example.app" },
            enableStartupExpiryTimer = false,
            startupFlushChunkDelayMs = 0L,
            onRawRequest = {
                val bytes = captureRef.startupBufferedBytes()
                if (bytes > maxBytesObservedAtRequestTime) maxBytesObservedAtRequestTime = bytes
            },
        ).also {
            captureRef = it
            captures += it
            it.attach(link)
        }
        val client = okHttpClient(capture)
        val textPlain = "text/plain; charset=utf-8".toMediaType()
        val oversizedReqBody = "q".repeat(80 * 1024)

        // 40 large POST requests with empty 204 responses: verifies request-side 2 MiB eviction BEFORE any response arrives (kills M4).
        repeat(40) { i ->
            web.enqueue(MockResponse().setResponseCode(204))
            val req = Request.Builder()
                .url(web.url("/upload/$i"))
                .post("$i:$oversizedReqBody".toRequestBody(textPlain))
                .build()
            client.newCall(req).execute().use { assertEquals(204, it.code) }
            assertTrue(
                "Buffered bytes ${capture.startupBufferedBytes()} exceeded 2 MiB cap at i=$i",
                capture.startupBufferedBytes() <= StartupNetworkBuffer.DEFAULT_MAX_BYTES,
            )
            nowNs += 10_000_000L
        }
        assertTrue(
            "Buffered bytes $maxBytesObservedAtRequestTime exceeded 2 MiB cap right after recordRequest",
            maxBytesObservedAtRequestTime <= StartupNetworkBuffer.DEFAULT_MAX_BYTES,
        )

        val keptCount = capture.startupBufferedCount()
        assertTrue("Expected ~31 large-request exchanges to fit in 2 MiB, got $keptCount", keptCount in 28..32)
        assertEquals(40 - keptCount, capture.startupEvictedCount())

        link.welcome(true, version = DEVICE_PROTOCOL_V16, inspectOnly = false, proven = true)
        val reqs = link.messages("httpRequest")
        val ress = link.messages("httpResponse")
        assertEquals(keptCount, reqs.size)
        assertEquals(keptCount, ress.size)
        assertTrue((reqs.first()["url"] as String).endsWith("/upload/${40 - keptCount}"))
        assertTrue((reqs.last()["url"] as String).endsWith("/upload/39"))
        assertEquals((40 - keptCount).toDouble(), reqs.first()["dropped"])

        val lastReqBody = reqs.last()["body"] as Map<*, *>
        assertEquals(MAX_HTTP_BODY_BYTES, (lastReqBody["text"] as String).length)
        assertEquals(true, lastReqBody["truncated"])

        // Also assert request-only buffering (zero responses) directly on StartupNetworkBuffer stays <= 2 MiB.
        val buf = StartupNetworkBuffer(enableExpiryTimer = false)
        assertTrue(buf.start(1_000_000_000L))
        val bodyBytes = ByteArray(MAX_HTTP_BODY_BYTES) { 'x'.code.toByte() }
        repeat(40) { i ->
            val rec = HttpRequestRecord(
                id = i + 1,
                ts = 1_000L + i,
                method = "POST",
                url = "https://example.test/req-only/$i",
                headers = emptyList(),
                body = RawBody(bodyBytes.size.toLong(), "text/plain", bodyBytes, false, null),
                mockId = null,
                dropped = 0,
                startup = true,
            )
            assertTrue(buf.recordRequest(rec, 1_000_000_000L + i * 1_000_000L))
            assertTrue("Request-only buffer exceeded 2 MiB at i=$i: ${buf.bytesUsed()}", buf.bytesUsed() <= StartupNetworkBuffer.DEFAULT_MAX_BYTES)
        }
        val snap = buf.takeForFlush(2_000_000_000L)!!
        assertTrue(snap.exchanges.size in 28..32)
        assertEquals(40 - snap.exchanges.size, snap.evictedCount)
        assertEquals(40 - snap.exchanges.size + 1, snap.exchanges.first().id)
        assertEquals(40, snap.exchanges.last().id)
        buf.close()
    }

    @Test
    fun dropsBufferWhen30SecondWindowExpiresLazilyAndProactively() {
        // 1. Lazy deterministic expiry with fake monotonic clock.
        val web = startServer()
        var nowNs = 10_000_000_000L
        val (capture, link) = newCapture(nanoTime = { nowNs }, enableExpiryTimer = false)
        val client = okHttpClient(capture)

        web.enqueue(MockResponse().setHeader("Content-Type", "text/plain").setBody("early"))
        client.newCall(Request.Builder().url(web.url("/early")).build()).execute().use { it.body!!.string() }
        assertEquals(1, capture.startupBufferedCount())

        // At 29.999 s: still inside window.
        nowNs += 29_999_000_000L
        assertTrue(capture.isStartupBuffering())
        assertEquals(1, capture.startupBufferedCount())

        // At 30.000 s: window expires; connecting a verified v16 session afterwards flushes nothing.
        nowNs += 1_000_000L
        link.welcome(true, version = DEVICE_PROTOCOL_V16, inspectOnly = false, proven = true)
        assertEquals(0, capture.startupBufferedCount())
        assertEquals(0L, capture.startupBufferedBytes())
        assertTrue(link.v7Lines.isEmpty())

        // 2. Proactive expiry timer drops buffer in background without calling isCapturing() or isStartupBuffering() (kills M6).
        val (timedCapture, timedLink) = newCapture(
            startupWindowMs = 80L,
            enableExpiryTimer = true,
        )
        val timedClient = okHttpClient(timedCapture)
        web.enqueue(MockResponse().setHeader("Content-Type", "text/plain").setBody("ephemeral"))
        timedClient.newCall(Request.Builder().url(web.url("/ephemeral")).build()).execute().use { it.body!!.string() }
        assertEquals(1, timedCapture.startupBufferedCount())
        assertTrue(timedCapture.startupBufferedBytes() > 0L)

        // Poll ONLY count and bytes (never isCapturing() / isStartupBuffering()) so lazy expiry cannot mask a missing timer.
        waitFor { timedCapture.startupBufferedCount() == 0 && timedCapture.startupBufferedBytes() == 0L }
        assertEquals(0, timedCapture.startupBufferedCount())
        assertEquals(0L, timedCapture.startupBufferedBytes())

        // Connecting after proactive expiry sends nothing.
        timedLink.welcome(true, version = DEVICE_PROTOCOL_V16, inspectOnly = false, proven = true)
        assertTrue(timedLink.v7Lines.isEmpty())
    }

    @Test
    fun neverFlushesToUnverifiedOrInspectLinksAndPreservesBufferForVerifiedV16Session() {
        val web = startServer()
        var nowNs = 1_000_000_000L
        val (capture, link) = newCapture(nanoTime = { nowNs })
        val client = okHttpClient(capture)

        web.enqueue(MockResponse().setHeader("Content-Type", "application/json").setBody("""{"secret":"ok"}"""))
        client.newCall(Request.Builder().url(web.url("/boot")).build()).execute().use { it.body!!.string() }
        assertEquals(1, capture.startupBufferedCount())

        // 1. Inspect-only v16 link (no profiling session): nothing sent, buffer preserved.
        link.welcome(true, version = DEVICE_PROTOCOL_V16, inspectOnly = true, proven = false)
        assertTrue(link.v7Lines.isEmpty())
        assertEquals(1, capture.startupBufferedCount())
        link.welcome(false)

        // 2. Unverified v16 profiling session (no valid link proof): nothing sent, buffer preserved.
        link.welcome(true, version = DEVICE_PROTOCOL_V16, inspectOnly = false, proven = false)
        assertTrue(link.v7Lines.isEmpty())
        assertEquals(1, capture.startupBufferedCount())
        link.welcome(false)

        // 3. Verified v16 profiling session within 30 s: buffered exchange flushes with startup: true.
        nowNs += 5_000_000_000L
        link.welcome(true, version = DEVICE_PROTOCOL_V16, inspectOnly = false, proven = true)
        val reqs = link.messages("httpRequest")
        assertEquals(1, reqs.size)
        assertEquals(true, reqs.single()["startup"])
        assertTrue((reqs.single()["url"] as String).endsWith("/boot"))
    }

    @Test
    fun dropsStartupBufferWithoutFlushingWhenVerifiedPreV16SessionConnects() {
        val web = startServer()
        val rawLink = FakeLink()
        val sendV7Invocations = AtomicInteger(0)
        val spyLink = object : LinkPort by rawLink {
            override fun sendV7(sizeHint: Int, encode: () -> String?) {
                sendV7Invocations.incrementAndGet()
                rawLink.sendV7(sizeHint, encode)
            }
        }
        val capture = NetworkCapture(
            log = { _, _ -> },
            apiLevel = 34,
            readBuildInfoMainProcess = { "com.example.app" },
            readApi28ProcessName = { "com.example.app" },
            enableStartupExpiryTimer = false,
            startupFlushChunkDelayMs = 0L,
        ).also { captures += it }
        capture.attach(spyLink)
        val client = okHttpClient(capture)

        web.enqueue(MockResponse().setHeader("Content-Type", "text/plain").setBody("boot"))
        client.newCall(Request.Builder().url(web.url("/boot")).build()).execute().use { it.body!!.string() }
        assertEquals(1, capture.startupBufferedCount())

        // Verified v15 session: must NOT call sendV7 for startup exchanges (kills M2), and must drop startup buffer.
        rawLink.welcome(true, version = DEVICE_PROTOCOL_V15, inspectOnly = false, proven = true)
        assertEquals(0, sendV7Invocations.get())
        assertTrue(rawLink.v7Lines.isEmpty())
        assertEquals(0, capture.startupBufferedCount())
        assertFalse(capture.isStartupBuffering())

        // Live requests on the v15 session still record normally without `startup`.
        web.enqueue(MockResponse().setHeader("Content-Type", "text/plain").setBody("live15"))
        client.newCall(Request.Builder().url(web.url("/live15")).build()).execute().use { it.body!!.string() }
        val reqs = rawLink.messages("httpRequest")
        assertEquals(1, reqs.size)
        assertTrue((reqs.single()["url"] as String).endsWith("/live15"))
        assertNull(reqs.single()["startup"])
    }

    @Test
    fun api28SecondaryProcessIsIneligibleAndApi23ProvisionalDropsOnExpiryOrIneligible() {
        val web = startServer()

        // 1. API 28+ secondary process: ineligible immediately, zero buffering.
        val (secondaryCapture, secondaryLink) = newCapture(
            apiLevel = 34,
            mainProcess = "com.example.app",
            currentProcess = "com.example.app:remote",
        )
        web.enqueue(MockResponse().setBody("sec"))
        okHttpClient(secondaryCapture).newCall(Request.Builder().url(web.url("/sec")).build()).execute().use {
            it.body!!.string()
        }
        assertEquals(NetworkCapture.StartupEligibility.INELIGIBLE, secondaryCapture.startupEligibility)
        assertEquals(0, secondaryCapture.startupBufferedCount())
        secondaryLink.welcome(true, version = DEVICE_PROTOCOL_V16, inspectOnly = false, proven = true)
        assertTrue(secondaryLink.v7Lines.isEmpty())

        // 2. API 23–27 provisional buffering: expires and marks INELIGIBLE if confirmMainProcess never runs.
        var nowNs = 1_000_000_000L
        val (api26Capture, _) = newCapture(
            nanoTime = { nowNs },
            apiLevel = 26,
            mainProcess = "com.example.app",
            currentProcess = null,
        )
        web.enqueue(MockResponse().setBody("prov"))
        okHttpClient(api26Capture).newCall(Request.Builder().url(web.url("/prov")).build()).execute().use {
            it.body!!.string()
        }
        assertEquals(NetworkCapture.StartupEligibility.PROVISIONAL, api26Capture.startupEligibility)
        assertEquals(1, api26Capture.startupBufferedCount())

        nowNs += 30_000_000_000L
        assertFalse(api26Capture.isStartupBuffering())
        assertEquals(NetworkCapture.StartupEligibility.INELIGIBLE, api26Capture.startupEligibility)
        assertEquals(0, api26Capture.startupBufferedCount())

        // 3. markIneligible drops already-buffered provisional exchanges immediately.
        val (markedCapture, _) = newCapture(
            apiLevel = 26,
            mainProcess = "com.example.app",
            currentProcess = null,
        )
        web.enqueue(MockResponse().setBody("drop-me"))
        okHttpClient(markedCapture).newCall(Request.Builder().url(web.url("/drop")).build()).execute().use {
            it.body!!.string()
        }
        assertEquals(1, markedCapture.startupBufferedCount())
        markedCapture.markIneligible()
        assertEquals(NetworkCapture.StartupEligibility.INELIGIBLE, markedCapture.startupEligibility)
        assertEquals(0, markedCapture.startupBufferedCount())

        // 4. Manual SDK without LionscopeBuildInfo starts startup buffering once confirmMainProcess runs.
        val (manualCapture, manualLink) = newCapture(mainProcess = null)
        web.enqueue(MockResponse().setBody("before-install"))
        okHttpClient(manualCapture, isAuto = false).newCall(Request.Builder().url(web.url("/before")).build())
            .execute().use { it.body!!.string() }
        assertEquals(0, manualCapture.startupBufferedCount())

        manualCapture.confirmMainProcess()
        web.enqueue(MockResponse().setBody("after-install"))
        okHttpClient(manualCapture, isAuto = false).newCall(Request.Builder().url(web.url("/after")).build())
            .execute().use { it.body!!.string() }
        assertEquals(1, manualCapture.startupBufferedCount())

        manualLink.welcome(true, version = DEVICE_PROTOCOL_V16, inspectOnly = false, proven = true)
        val reqs = manualLink.messages("httpRequest")
        assertEquals(1, reqs.size)
        assertTrue((reqs.single()["url"] as String).endsWith("/after"))
        assertEquals(true, reqs.single()["startup"])
    }

    @Test
    fun inFlightStartupExchangesFinishIntoVerifiedV16SessionInOrder() {
        val web = startServer()
        val (capture, link) = newCapture()

        // Start an HttpURLConnection startup exchange, read headers, then connect verified v16 session BEFORE reading body.
        web.enqueue(MockResponse().setHeader("Content-Type", "application/json").setBody("""{"inflight":true}"""))
        val conn = UrlConnectionCapture.wrap(
            web.url("/inflight-url").toUrl().openConnection(),
            capture,
        ) as HttpURLConnection
        assertEquals(200, conn.responseCode)
        assertEquals(1, capture.startupBufferedCount())

        // Verified v16 session connects while response body is still unread -> httpRequest flushes immediately.
        link.welcome(true, version = DEVICE_PROTOCOL_V16, inspectOnly = false, proven = true)
        assertEquals(1, link.messages("httpRequest").size)
        assertEquals(0, link.messages("httpResponse").size)
        assertEquals(true, link.messages("httpRequest").single()["startup"])

        // Now finish reading response body -> httpResponse arrives on the live session paired with the same id.
        val text = conn.inputStream.bufferedReader().use { it.readText() }
        assertEquals("""{"inflight":true}""", text)
        val ress = link.messages("httpResponse")
        assertEquals(1, ress.size)
        assertEquals(link.messages("httpRequest").single()["id"], ress.single()["id"])
        assertEquals("""{"inflight":true}""", (ress.single()["body"] as Map<*, *>)["text"])
    }

    @Test
    fun respectsHostAndPackageExclusionsAndGzipDecodingDuringStartup() {
        val web = startServer()
        val (capture, link) = newCapture(
            excludedHosts = setOf(web.hostName),
            excludedPackages = setOf("com.vendor.blocked"),
        )

        // Package-excluded HttpURLConnection caller: completely skipped during startup.
        web.enqueue(MockResponse().setHeader("Content-Type", "application/json").setBody("""{"blocked":true}"""))
        val skipped = UrlConnectionCapture.wrap(
            web.url("/blocked").toUrl().openConnection(),
            capture,
            callerClassOverride = "com.vendor.blocked.Tracker",
        ) as HttpURLConnection
        assertEquals(200, skipped.responseCode)
        skipped.inputStream.use { it.readBytes() }
        assertEquals(0, capture.startupBufferedCount())

        // Host-excluded OkHttp call: metadata buffered, request and response bodies omitted (`text = null`).
        web.enqueue(MockResponse().setHeader("Content-Type", "application/json").setBody("""{"hidden":true}"""))
        okHttpClient(capture).newCall(
            Request.Builder()
                .url(web.url("/excluded-host"))
                .post("""{"secret":"payload"}""".toRequestBody(json))
                .build(),
        ).execute().use { assertEquals("""{"hidden":true}""", it.body!!.string()) }
        assertEquals(1, capture.startupBufferedCount())

        link.welcome(true, version = DEVICE_PROTOCOL_V16, inspectOnly = false, proven = true)
        val req = link.messages("httpRequest").single()
        val res = link.messages("httpResponse").single()
        assertEquals(true, req["startup"])
        assertNull((req["body"] as Map<*, *>)["text"])
        assertNull((res["body"] as Map<*, *>)["text"])

        // Also check gzip response decoding for non-excluded startup request.
        val (gzipCapture, gzipLink) = newCapture()
        val gz = ByteArrayOutputStream().apply {
            GZIPOutputStream(this).use { it.write("""{"gz":1}""".toByteArray(Charsets.UTF_8)) }
        }.toByteArray()
        web.enqueue(
            MockResponse()
                .setHeader("Content-Type", "application/json")
                .setHeader("Content-Encoding", "gzip")
                .setBody(okio.Buffer().write(gz)),
        )
        okHttpClient(gzipCapture).newCall(
            Request.Builder().url(web.url("/gz")).header("Accept-Encoding", "gzip").build(),
        ).execute().use { it.body!!.bytes() }

        gzipLink.welcome(true, version = DEVICE_PROTOCOL_V16, inspectOnly = false, proven = true)
        val gzRes = gzipLink.messages("httpResponse").single()
        assertEquals("""{"gz":1}""", (gzRes["body"] as Map<*, *>)["text"])
    }

    @Test(timeout = 30_000)
    fun realDeviceLinkFlushesStartupBufferOnlyOnVerifiedV16AndPacesFull256ExchangesWithoutLoss() {
        val loopback = InetAddress.getByName("127.0.0.1")
        val web = startServer()
        val gateway = ServerSocket(0, 4, loopback).apply { soTimeout = 10_000 }
        val hello = """{"type":"hello","protocolVersion":16}"""
        val nonce = GOLDEN_NONCE
        val proofV16 = LinkProof.proof(TEST_LINK_KEY, nonce, 16, "session")
        val welcomeV16Proven = """{"type":"welcome","protocolVersion":16,"mode":"session","proof":"$proofV16"}"""
        val welcomeV16Unproven = """{"type":"welcome","protocolVersion":16,"mode":"session"}"""
        val welcomeV16Inspect = """{"type":"welcome","protocolVersion":16,"mode":"inspect"}"""

            val capture = NetworkCapture(
            log = { _, _ -> },
            apiLevel = 34,
            readBuildInfoMainProcess = { "com.example.app" },
            readApi28ProcessName = { "com.example.app" },
            enableStartupExpiryTimer = false,
            startupFlushChunkDelayMs = 10L, // Fast pacing for deterministic real-socket test across all 256 exchanges.
        ).also { captures += it }

        try {
            val link = DeviceLink(
                helloLine = { hello },
                port = gateway.localPort,
                policy = ReconnectPolicy(System.currentTimeMillis(), Backoff(longArrayOf(30))),
                heartbeatIntervalMs = 5_000,
                linkKey = { TEST_LINK_KEY },
                newNonce = { nonce },
            )
            capture.attach(link)

            // Buffer all 256 startup exchanges (512 lines -> exercises full paced multi-chunk flush over real TCP).
            val client = okHttpClient(capture)
            val totalExchanges = StartupNetworkBuffer.DEFAULT_MAX_EXCHANGES
            repeat(totalExchanges) { i ->
                web.enqueue(MockResponse().setHeader("Content-Type", "application/json").setBody("""{"n":$i}"""))
                client.newCall(Request.Builder().url(web.url("/cold/$i")).build()).execute().use { it.body!!.string() }
            }
            assertEquals(totalExchanges, capture.startupBufferedCount())

            link.start()

            // 1. Unproven listener: must receive ZERO startup network messages.
            gateway.accept().use { socket ->
                val input = socket.getInputStream().bufferedReader(Charsets.UTF_8)
                assertEquals(hello, input.readLine())
                socket.reply(welcomeV16Unproven)
                waitFor { link.isSession }
                assertFalse(link.isServerVerified)
                link.send("""{"type":"marker"}""")
                val seen = input.until("marker")
                assertTrue("Unproven listener must not receive startup HTTP lines: $seen", seen.isEmpty())
            }
            waitFor { !link.isConnected }
            assertEquals(totalExchanges, capture.startupBufferedCount())

            // 2. Inspect-only link: must receive ZERO startup network messages.
            gateway.accept().use { socket ->
                val input = socket.getInputStream().bufferedReader(Charsets.UTF_8)
                assertEquals(hello, input.readLine())
                socket.reply(welcomeV16Inspect)
                waitFor { link.isWelcomed }
                assertFalse(link.isSession)
                link.send("""{"type":"marker"}""")
                val seen = input.until("marker")
                assertTrue("Inspect link must not receive startup HTTP lines: $seen", seen.isEmpty())
            }
            waitFor { !link.isConnected }
            assertEquals(totalExchanges, capture.startupBufferedCount())

            // 3. Verified v16 profiling session: all 100 startup exchanges (200 lines) arrive paired with startup: true.
            gateway.accept().use { socket ->
                val input = socket.getInputStream().bufferedReader(Charsets.UTF_8)
                assertEquals(hello, input.readLine())
                socket.reply(welcomeV16Proven)
                waitFor { capture.isActive && capture.isProtocol16 }

                val reqIds = ArrayList<Double>(totalExchanges)
                val resIds = ArrayList<Double>(totalExchanges)
                val seenReqIds = HashSet<Double>()
                while (reqIds.size < totalExchanges || resIds.size < totalExchanges) {
                    val line = input.readLine() ?: error("stream closed early: reqs=${reqIds.size}, ress=${resIds.size}")
                    val msg = TestJson.parse(line) as Map<*, *>
                    when (msg["type"]) {
                        "httpRequest" -> {
                            assertEquals(true, msg["startup"])
                            val id = msg["id"] as Double
                            reqIds += id
                            seenReqIds += id
                        }
                        "httpResponse" -> {
                            val id = msg["id"] as Double
                            assertTrue("httpResponse $id arrived before httpRequest", id in seenReqIds)
                            resIds += id
                        }
                    }
                }
                assertEquals(totalExchanges, reqIds.size)
                assertEquals(reqIds, resIds)
                assertEquals(0, capture.startupBufferedCount())
            }
        } finally {
            gateway.close()
        }
    }

    @Test
    fun unitBufferEnforcesHardByteCapOnOversizedSingleEntryAndResponseGrowth() {
        val now = AtomicLong(1_000_000_000L)
        val buf = StartupNetworkBuffer(
            windowMs = 30_000L,
            maxExchanges = 10,
            maxBytes = 1024L,
            nanoTime = now::get,
            enableExpiryTimer = false,
        )
        assertTrue(buf.start())

        // Single request larger than maxBytes is rejected immediately.
        val hugeReq = HttpRequestRecord(
            id = 1,
            ts = 1000L,
            method = "POST",
            url = "https://example.test/huge",
            headers = emptyList(),
            body = RawBody(2000L, "text/plain", ByteArray(1500), false, null),
            mockId = null,
            dropped = 0,
            startup = true,
        )
        assertFalse(buf.recordRequest(hugeReq))
        assertEquals(0, buf.size())
        assertEquals(0L, buf.bytesUsed())
        assertEquals(1, buf.evicted())

        // Two small requests fit; then a response on id=3 evicts id=2 so total stays <= 1024.
        val small2 = HttpRequestRecord(2, 1001L, "GET", "https://example.test/2", emptyList(), null, null, 0, startup = true)
        val small3 = HttpRequestRecord(3, 1002L, "GET", "https://example.test/3", emptyList(), null, null, 0, startup = true)
        assertTrue(buf.recordRequest(small2))
        assertTrue(buf.recordRequest(small3))
        assertEquals(2, buf.size())

        val mediumRes = HttpResponseRecord(
            id = 3,
            ts = 1010L,
            status = 200,
            protocol = "http/1.1",
            headers = emptyList(),
            body = RawBody(700L, "text/plain", ByteArray(700), false, null),
            headersMs = 5.0,
            durationMs = 9.0,
            error = null,
        )
        assertTrue(buf.recordResponse(mediumRes))
        assertEquals(1, buf.size())
        assertTrue(buf.bytesUsed() <= 1024L)

        // Response for already-evicted id=2 is ignored (never creates an orphan).
        val orphanRes = HttpResponseRecord(2, 1011L, 200, "http/1.1", emptyList(), null, 1.0, 2.0, null)
        assertFalse(buf.recordResponse(orphanRes))
        assertEquals(1, buf.size())

        val snapshot = buf.takeForFlush()
        assertNotNull(snapshot)
        assertEquals(1, snapshot!!.exchanges.size)
        assertEquals(3, snapshot.exchanges.single().id)
        assertNotNull(snapshot.exchanges.single().response)
        buf.close()
    }

    @Test
    fun inFlightStartupRequestFinishingDuringPacedFlushNeverEmitsResponseBeforeRequest() {
        val web = startServer()
        val (capture, link) = newCapture(flushChunkDelayMs = 40L)
        val client = okHttpClient(capture)

        // Buffer 50 completed exchanges so a paced second chunk is needed (> 80 lines initial burst).
        repeat(50) { i ->
            web.enqueue(MockResponse().setHeader("Content-Type", "text/plain").setBody("ok-$i"))
            client.newCall(Request.Builder().url(web.url("/done/$i")).build()).execute().use { it.body!!.string() }
        }

        // Open exchange #51 (in the second paced chunk) and hold its body unread while verified v16 connects.
        web.enqueue(MockResponse().setHeader("Content-Type", "text/plain").setBody("late-body"))
        val conn = UrlConnectionCapture.wrap(
            web.url("/inflight-paced").toUrl().openConnection(),
            capture,
        ) as HttpURLConnection
        assertEquals(200, conn.responseCode)

        link.welcome(true, version = DEVICE_PROTOCOL_V16, inspectOnly = false, proven = true)
        assertTrue("Expected remaining exchanges in paced flush", capture.startupPendingFlushCount() > 0)

        // Immediately finish reading exchange #51's body while it is STILL queued in pendingFlush!
        assertEquals("late-body", conn.inputStream.bufferedReader().use { it.readText() })

        // Wait for paced flush to finish all 51 exchanges (102 lines).
        waitFor { link.v7Lines.size == 102 }

        val seenReqIds = HashSet<Double>()
        for (line in link.v7Lines) {
            val msg = TestJson.parse(line) as Map<*, *>
            val id = msg["id"] as Double
            when (msg["type"]) {
                "httpRequest" -> {
                    assertEquals(true, msg["startup"])
                    seenReqIds += id
                }
                "httpResponse" -> {
                    assertTrue("Response for id=$id arrived before its request!", id in seenReqIds)
                }
            }
        }
        assertEquals(51, seenReqIds.size)
    }

    @Test
    fun startupExchangeBeginningBeforeV16SessionAndSendingRequestAfterSessionStartsEmitsCleanly() {
        val web = startServer()

        // Case A: empty pendingFlush (direct emit path — kills M11).
        val (captureA, linkA) = newCapture()
        web.enqueue(MockResponse().setResponseCode(200).setHeader("Content-Type", "text/plain").setBody("late-ack"))
        val connA = UrlConnectionCapture.wrap(
            web.url("/late-post-direct").toUrl().openConnection(),
            captureA,
        ) as HttpURLConnection
        connA.requestMethod = "POST"
        connA.doOutput = true
        connA.setRequestProperty("Content-Type", "text/plain")
        // getOutputStream() calls capture.begin() before session connects, deferring sendRequest until stream close.
        val outA = connA.outputStream
        assertEquals(0, captureA.startupBufferedCount())

        linkA.welcome(true, version = DEVICE_PROTOCOL_V16, inspectOnly = false, proven = true)
        assertTrue(linkA.v7Lines.isEmpty())

        outA.use { it.write("late-post-body".toByteArray(Charsets.UTF_8)) }
        assertEquals(200, connA.responseCode)
        assertEquals("late-ack", connA.inputStream.bufferedReader().use { it.readText() })

        val reqsA = linkA.messages("httpRequest")
        val ressA = linkA.messages("httpResponse")
        assertEquals(1, reqsA.size)
        assertEquals(1, ressA.size)
        assertEquals(true, reqsA.single()["startup"])
        assertEquals("POST", reqsA.single()["method"])
        assertEquals("late-post-body", (reqsA.single()["body"] as Map<*, *>)["text"])
        assertEquals(reqsA.single()["id"], ressA.single()["id"])
        assertEquals("late-ack", (ressA.single()["body"] as Map<*, *>)["text"])

        // Case B: non-empty pendingFlush during paced flush (queued tail path — also exercises M11).
        val (captureB, linkB) = newCapture(flushChunkDelayMs = 30L)
        val clientB = okHttpClient(captureB)
        repeat(30) { i ->
            web.enqueue(MockResponse().setHeader("Content-Type", "text/plain").setBody("seed-$i"))
            clientB.newCall(Request.Builder().url(web.url("/seed/$i")).build()).execute().use { it.body!!.string() }
        }
        web.enqueue(MockResponse().setResponseCode(200).setHeader("Content-Type", "text/plain").setBody("late-paced-ack"))
        val connB = UrlConnectionCapture.wrap(
            web.url("/late-post-paced").toUrl().openConnection(),
            captureB,
        ) as HttpURLConnection
        connB.requestMethod = "POST"
        connB.doOutput = true
        connB.setRequestProperty("Content-Type", "text/plain")
        val outB = connB.outputStream

        linkB.welcome(true, version = DEVICE_PROTOCOL_V16, inspectOnly = false, proven = true)
        assertTrue("Expected pending paced startup exchanges", captureB.startupPendingFlushCount() > 0)

        outB.use { it.write("late-paced-body".toByteArray(Charsets.UTF_8)) }
        assertEquals(200, connB.responseCode)
        assertEquals("late-paced-ack", connB.inputStream.bufferedReader().use { it.readText() })

        waitFor { linkB.v7Lines.size == 62 }
        val seenReqs = HashSet<Double>()
        var sawLatePost = false
        for (line in linkB.v7Lines) {
            val msg = TestJson.parse(line) as Map<*, *>
            val id = msg["id"] as Double
            if (msg["type"] == "httpRequest") {
                assertEquals(true, msg["startup"])
                seenReqs += id
                if ((msg["url"] as String).endsWith("/late-post-paced")) {
                    assertEquals("late-paced-body", (msg["body"] as Map<*, *>)["text"])
                    sawLatePost = true
                }
            } else if (msg["type"] == "httpResponse") {
                assertTrue("httpResponse $id arrived before httpRequest", id in seenReqs)
            }
        }
        assertTrue("Expected late POST to flush with startup: true", sawLatePost)
        assertEquals(31, seenReqs.size)
    }

    @Test
    fun pacesFull256StartupExchangesAtOrBelow50LinesPerSecondAndSharesBudgetWithLiveTraffic() {
        val web = startServer()
        val sleepDurationsNs = Collections.synchronizedList(ArrayList<Long>())
        val linesBeforeSleep = Collections.synchronizedList(ArrayList<Int>())
        lateinit var linkRef: FakeLink

        val (capture, link) = newCapture(
            flushChunkDelayMs = StartupNetworkFlusher.DEFAULT_CHUNK_DELAY_MS,
            flushSleepNanos = { ns ->
                sleepDurationsNs += ns
                linesBeforeSleep += linkRef.v7Lines.size
            },
        )
        linkRef = link
        val client = okHttpClient(capture)

        // Buffer full 256 exchanges (512 lines) and flush with production 700 ms pacing delay (virtually slept).
        repeat(StartupNetworkBuffer.DEFAULT_MAX_EXCHANGES) { i ->
            web.enqueue(MockResponse().setHeader("Content-Type", "text/plain").setBody("p-$i"))
            client.newCall(Request.Builder().url(web.url("/pace/$i")).build()).execute().use { it.body!!.string() }
        }
        link.welcome(true, version = DEVICE_PROTOCOL_V16, inspectOnly = false, proven = true)
        waitFor { link.v7Lines.size == StartupNetworkBuffer.DEFAULT_MAX_EXCHANGES * 2 }

        assertTrue("Expected multiple paced chunks", sleepDurationsNs.size >= 14)
        val expectedDelayNs = TimeUnit.MILLISECONDS.toNanos(StartupNetworkFlusher.DEFAULT_CHUNK_DELAY_MS)
        assertTrue(sleepDurationsNs.all { it == expectedDelayNs })

        val initialLines = linesBeforeSleep.first()
        assertTrue("Initial burst $initialLines exceeded cap", initialLines <= StartupNetworkFlusher.INITIAL_FLUSH_MAX_LINES)
        for (idx in 1 until linesBeforeSleep.size) {
            val chunkLines = linesBeforeSleep[idx] - linesBeforeSleep[idx - 1]
            assertTrue("Chunk $idx sent $chunkLines lines > ${StartupNetworkFlusher.PACED_FLUSH_MAX_LINES}", chunkLines <= StartupNetworkFlusher.PACED_FLUSH_MAX_LINES)
        }
        val pacedLines = link.v7Lines.size - initialLines
        val totalSleepSeconds = sleepDurationsNs.sum() / 1_000_000_000.0
        val steadyLinesPerSec = pacedLines / totalSleepSeconds
        assertTrue(
            "Expected steady startup flush rate <= 50 lines/s, was $steadyLinesPerSec lines/s",
            steadyLinesPerSec <= 50.0,
        )

        // Live HTTP traffic shares the device-side line budget with the paced startup flush.
        val liveSleepCount = AtomicInteger(0)
        val startupLinesPerChunk = Collections.synchronizedList(ArrayList<Int>())
        lateinit var sharedCapture: NetworkCapture
        lateinit var sharedLink: FakeLink
        lateinit var sharedClient: OkHttpClient
        var startupBefore = 0

        val pair = newCapture(
            flushChunkDelayMs = StartupNetworkFlusher.DEFAULT_CHUNK_DELAY_MS,
            flushSleepNanos = {
                val n = liveSleepCount.incrementAndGet()
                val startupNow = sharedLink.messages("httpRequest").count { it["startup"] == true } +
                    sharedLink.messages("httpResponse").size -
                    sharedLink.messages("httpRequest").count { it["startup"] != true }
                if (n > 1) {
                    startupLinesPerChunk += (startupNow - startupBefore)
                }
                startupBefore = startupNow
                if (n == 1) {
                    // Send 12 live exchanges (24 live lines) while startup chunk 1 is sleeping -> leaves 8 startup lines.
                    repeat(12) { j ->
                        web.enqueue(MockResponse().setHeader("Content-Type", "text/plain").setBody("live-$j"))
                        sharedClient.newCall(Request.Builder().url(web.url("/live-share/$j")).build()).execute().use {
                            it.body!!.string()
                        }
                    }
                }
            },
        )
        sharedCapture = pair.first
        sharedLink = pair.second
        sharedClient = okHttpClient(sharedCapture)

        repeat(80) { i ->
            web.enqueue(MockResponse().setHeader("Content-Type", "text/plain").setBody("s-$i"))
            sharedClient.newCall(Request.Builder().url(web.url("/share/$i")).build()).execute().use { it.body!!.string() }
        }
        sharedLink.welcome(true, version = DEVICE_PROTOCOL_V16, inspectOnly = false, proven = true)
        waitFor { sharedLink.messages("httpResponse").size == 92 }

        assertTrue("Expected throttled startup chunk after 24 live lines, got $startupLinesPerChunk", startupLinesPerChunk.isNotEmpty())
        assertTrue(
            "Expected startup chunk after 24 live lines <= 8 lines (was ${startupLinesPerChunk.first()})",
            startupLinesPerChunk.first() <= StartupNetworkFlusher.PACED_FLUSH_MAX_LINES - 24,
        )
        assertTrue(
            "Expected startup chunk to preserve minimum forward progress",
            startupLinesPerChunk.first() >= StartupNetworkFlusher.MIN_PACED_LINES_PER_CHUNK,
        )
    }

    @Test
    fun startupDropAndExpiryFinishOnlyStartupUrlExchangesNeverLiveExchanges() {
        val web = startServer()
        val (capture, link) = newCapture()

        // 1. Startup HttpURLConnection open when verified v15 connects -> startup exchange finishes abandoned; live starts cleanly.
        web.enqueue(MockResponse().setHeader("Content-Type", "text/plain").setBody("startup-body"))
        val startupConn = UrlConnectionCapture.wrap(
            web.url("/startup-abandoned").toUrl().openConnection(),
            capture,
        ) as HttpURLConnection
        assertEquals(200, startupConn.responseCode)
        assertEquals(1, capture.pendingUrlExchangeCount())

        link.welcome(true, version = DEVICE_PROTOCOL_V15, inspectOnly = false, proven = true)
        assertEquals(0, capture.pendingUrlExchangeCount())
        assertTrue(link.v7Lines.isEmpty())
        assertEquals("startup-body", startupConn.inputStream.bufferedReader().use { it.readText() })

        // 2. Live HttpURLConnection open while startup markIneligible runs -> live exchange stays tracked and completes normally.
        web.enqueue(MockResponse().setHeader("Content-Type", "text/plain").setBody("live-body-intact"))
        val liveConn = UrlConnectionCapture.wrap(
            web.url("/live-intact").toUrl().openConnection(),
            capture,
        ) as HttpURLConnection
        assertEquals(200, liveConn.responseCode)
        assertEquals(1, capture.pendingUrlExchangeCount())

        // Directly verify PendingUrlExchanges.finishStartupOnly() leaves the live exchange untouched while finishing startup ones.
        capture.markIneligible()
        assertEquals(1, capture.pendingUrlExchangeCount())
        assertEquals(0, link.messages("httpResponse").size)

        assertEquals("live-body-intact", liveConn.inputStream.bufferedReader().use { it.readText() })
        val liveRes = link.messages("httpResponse").single()
        assertEquals(200.0, liveRes["status"])
        assertEquals("live-body-intact", (liveRes["body"] as Map<*, *>)["text"])

        // 3. Direct mixed PendingUrlExchanges test: one startup exchange + one live exchange tracked together.
        val pending = PendingUrlExchanges(enableBackgroundReaper = false)
        val (mixedCapture, mixedLink) = newCapture()
        web.enqueue(MockResponse().setHeader("Content-Type", "text/plain").setBody("s-only"))
        val sDelegate = web.url("/mixed-startup").toUrl().openConnection() as HttpURLConnection
        val sExchange = UrlConnectionExchange(sDelegate, mixedCapture, lib = null)
        assertEquals(200, sExchange.onGetResponseCode())
        pending.track(sExchange, null)

        mixedLink.welcome(true, version = DEVICE_PROTOCOL_V16, inspectOnly = false, proven = true)
        web.enqueue(MockResponse().setHeader("Content-Type", "text/plain").setBody("l-only"))
        val lDelegate = web.url("/mixed-live").toUrl().openConnection() as HttpURLConnection
        val lExchange = UrlConnectionExchange(lDelegate, mixedCapture, lib = null)
        assertEquals(200, lExchange.onGetResponseCode())
        pending.track(lExchange, null)

        assertEquals(2, pending.pendingCount())
        pending.finishStartupOnly()
        assertTrue(sExchange.isResponseSent())
        assertFalse(lExchange.isResponseSent())
        assertEquals(1, pending.pendingCount())
        assertEquals("l-only", lExchange.onGetInputStream().bufferedReader().use { it.readText() })
        assertTrue(lExchange.isResponseSent())
        pending.close()
    }

    @Test
    fun flushThreadStartFailureClearsPendingFlushAndAllowsLateStartupRequests() {
        val web = startServer()
        for (failure in listOf(RuntimeException("thread limit"), OutOfMemoryError("pthread_create failed"))) {
            val (capture, link) = newCapture(
                flushChunkDelayMs = 100L,
                flushThreadStarter = { throw failure },
            )
            val client = okHttpClient(capture)
            // Buffer 30 exchanges (60 lines > 40-line initial burst) so startFlushThread is invoked and throws.
            repeat(30) { i ->
                web.enqueue(MockResponse().setHeader("Content-Type", "text/plain").setBody("f-$i"))
                client.newCall(Request.Builder().url(web.url("/fail-thread/$i")).build()).execute().use { it.body!!.string() }
            }
            // Also open a late startup exchange whose sendRequest happens after session connect.
            web.enqueue(MockResponse().setHeader("Content-Type", "text/plain").setBody("late-after-oom"))
            val lateConn = UrlConnectionCapture.wrap(
                web.url("/late-after-oom").toUrl().openConnection(),
                capture,
            ) as HttpURLConnection
            lateConn.requestMethod = "POST"
            lateConn.doOutput = true
            lateConn.setRequestProperty("Content-Type", "text/plain")
            val lateOut = lateConn.outputStream

            // Exception is contained; initial burst flushes and stranded pendingFlush entries are cleared immediately.
            link.welcome(true, version = DEVICE_PROTOCOL_V16, inspectOnly = false, proven = true)
            assertEquals(0, capture.startupPendingFlushCount())
            assertEquals(StartupNetworkFlusher.INITIAL_FLUSH_MAX_LINES, link.v7Lines.size)

            // Late startup request emits directly instead of queuing onto a dead flush queue.
            lateOut.use { it.write("after-oom".toByteArray(Charsets.UTF_8)) }
            assertEquals(200, lateConn.responseCode)
            assertEquals("late-after-oom", lateConn.inputStream.bufferedReader().use { it.readText() })
            assertTrue(link.messages("httpRequest").any { (it["url"] as String).endsWith("/late-after-oom") })
        }
    }

    @Test
    fun anchors30SecondStartupWindowToProcessStartUptime() {
        val web = startServer()

        // 1. Process already running for 10 s when first startup exchange occurs -> remaining window is 20 s.
        var nowNs = 5_000_000_000L
        val (captureA, linkA) = newCapture(
            nanoTime = { nowNs },
            elapsedSinceProcessStartMs = { 10_000L },
        )
        val clientA = okHttpClient(captureA)
        web.enqueue(MockResponse().setHeader("Content-Type", "text/plain").setBody("anchored"))
        clientA.newCall(Request.Builder().url(web.url("/anchored")).build()).execute().use { it.body!!.string() }
        assertEquals(1, captureA.startupBufferedCount())

        // At +19.999 s (29.999 s from process start): still buffering.
        nowNs += 19_999_000_000L
        assertTrue(captureA.isStartupBuffering())
        assertEquals(1, captureA.startupBufferedCount())

        // At +20.000 s (30.000 s from process start): expired and dropped.
        nowNs += 1_000_000L
        assertFalse(captureA.isStartupBuffering())
        assertEquals(0, captureA.startupBufferedCount())
        linkA.welcome(true, version = DEVICE_PROTOCOL_V16, inspectOnly = false, proven = true)
        assertTrue(linkA.v7Lines.isEmpty())

        // 2. Process already running for 35 s -> startup buffer never opens.
        val (captureB, _) = newCapture(
            mainProcess = null,
            elapsedSinceProcessStartMs = { 35_000L },
        )
        captureB.confirmMainProcess()
        assertFalse(captureB.isStartupBuffering())
        web.enqueue(MockResponse().setHeader("Content-Type", "text/plain").setBody("too-late"))
        okHttpClient(captureB, isAuto = false).newCall(Request.Builder().url(web.url("/too-late")).build()).execute().use {
            it.body!!.string()
        }
        assertEquals(0, captureB.startupBufferedCount())
    }

    @Test
    fun startupOkHttpAndUrlConnectionExchangesEmitLinkedStartupApiSpansAndPreserveLiveNonStartupSpans() {
        val web = startServer()
        val nowNs = AtomicLong(1_000_000_000L)
        val link = FakeLink()
        val traceEvents = Collections.synchronizedList(ArrayList<String>())
        val trace = object : TraceBridge {
            override fun isEnabled(): Boolean = true
            override fun beginSection(name: String) { traceEvents += "begin:$name" }
            override fun endSection() { traceEvents += "end" }
            override fun beginAsyncSection(name: String, cookie: Int) { traceEvents += "beginAsync:$name:$cookie" }
            override fun endAsyncSection(name: String, cookie: Int) { traceEvents += "endAsync:$name:$cookie" }
        }
        val recorder = TimelineRecorder(
            nanoTime = { nowNs.get() },
            wallClock = { 1_700_000_000_000L },
            apiLevel = 34,
            readBuildInfoMainProcess = { "com.example.app" },
            readApi28ProcessName = { "com.example.app" },
            traceBridge = trace,
            runSenderThread = false,
            isMainThread = { false },
            currentTid = { 4201 },
        )
        val capture = NetworkCapture(
            nanoTime = { nowNs.get() },
            log = { _, _ -> },
            apiLevel = 34,
            readBuildInfoMainProcess = { "com.example.app" },
            readApi28ProcessName = { "com.example.app" },
            semanticSpansProvider = { recorder.semanticSpans },
            enableStartupExpiryTimer = false,
            startupFlushChunkDelayMs = 0L,
        ).also { captures += it }
        try {
            recorder.bootstrap()
            // Preserve #108 listener order: TimelineRecorder before NetworkCapture.
            LionscopeRuntime.attachTimelineAndNetwork(link, recorder, capture)

            // 1. Startup OkHttp exchange (>= 1 ms) before session connects.
            web.enqueue(MockResponse().setHeader("Content-Type", "text/plain").setBody("ok-cold"))
            val okClient = okHttpClient(capture, lib = "com.vendor:cold-okhttp")
            val okCall = okClient.newCall(Request.Builder().url(web.url("/cold/okhttp?secret=1")).build())
            okCall.execute().use { resp ->
                nowNs.addAndGet(5_000_000L) // 5 ms duration (>= 1 ms span threshold)
                assertEquals("ok-cold", resp.body!!.string())
            }

            // 2. Startup HttpURLConnection exchange (>= 1 ms) before session connects.
            nowNs.addAndGet(2_000_000L)
            web.enqueue(MockResponse().setHeader("Content-Type", "text/plain").setBody("url-cold"))
            val urlConn = UrlConnectionCapture.wrap(
                web.url("/cold/urlconn?token=2").toUrl().openConnection(),
                capture,
            ) as HttpURLConnection
            assertEquals(200, urlConn.responseCode)
            nowNs.addAndGet(6_000_000L) // 6 ms duration
            assertEquals("url-cold", urlConn.inputStream.bufferedReader().use { it.readText() })

            // 3. Connect verified v16 session inside the 30 s window.
            nowNs.addAndGet(5_000_000L)
            link.welcome(true, version = DEVICE_PROTOCOL_V16, inspectOnly = false, proven = true)

            // 4. Live OkHttp exchange right after session welcome must NOT have startup = true.
            web.enqueue(MockResponse().setHeader("Content-Type", "text/plain").setBody("ok-live"))
            okClient.newCall(Request.Builder().url(web.url("/live/after-welcome")).build()).execute().use { resp ->
                nowNs.addAndGet(4_000_000L)
                assertEquals("ok-live", resp.body!!.string())
            }

            recorder.pumpOnce()
            val reqs = link.messages("httpRequest")
            assertEquals(3, reqs.size)
            val okStartupId = reqs[0]["id"] as Double
            val urlStartupId = reqs[1]["id"] as Double
            val liveId = reqs[2]["id"] as Double
            assertEquals(true, reqs[0]["startup"])
            assertEquals(true, reqs[1]["startup"])
            assertNull(reqs[2]["startup"])

            val apiSpans = link.v16Lines
                .map { TestJson.parse(it) as Map<*, *> }
                .filter { it["type"] == "spans" }
                .flatMap { (it["spans"] as List<*>).map { s -> s as Map<*, *> } }
                .filter { it["kind"] == "api" }
            assertEquals("Expected 3 linked api spans (2 startup + 1 live), got $apiSpans", 3, apiSpans.size)

            val okSpan = apiSpans.first { it["name"] == "GET /cold/okhttp" }
            val urlSpan = apiSpans.first { it["name"] == "GET /cold/urlconn" }
            val liveSpan = apiSpans.first { it["name"] == "GET /live/after-welcome" }

            assertEquals(true, okSpan["startup"])
            assertEquals(okStartupId, (okSpan["ref"] as Map<*, *>)["http"])
            assertEquals("com.vendor:cold-okhttp", okSpan["lib"])

            assertEquals(true, urlSpan["startup"])
            assertEquals(urlStartupId, (urlSpan["ref"] as Map<*, *>)["http"])

            assertNull("Live api span must keep startupOverride=false", liveSpan["startup"])
            assertEquals(liveId, (liveSpan["ref"] as Map<*, *>)["http"])

            // All async Trace sections opened for startup + live spans were closed symmetrically.
            assertEquals(
                traceEvents.count { it.startsWith("beginAsync:") },
                traceEvents.count { it.startsWith("endAsync:") },
            )
        } finally {
            recorder.shutdown()
        }
    }

    @Test
    fun startupApiSpanCancelsOnExpiryWithoutRecordingAndClosesTraceSection() {
        val web = startServer()
        val nowNs = AtomicLong(1_000_000_000L)
        val link = FakeLink()
        val traceEvents = Collections.synchronizedList(ArrayList<String>())
        val trace = object : TraceBridge {
            override fun isEnabled(): Boolean = true
            override fun beginSection(name: String) { traceEvents += "begin:$name" }
            override fun endSection() { traceEvents += "end" }
            override fun beginAsyncSection(name: String, cookie: Int) { traceEvents += "beginAsync:$name:$cookie" }
            override fun endAsyncSection(name: String, cookie: Int) { traceEvents += "endAsync:$name:$cookie" }
        }
        val recorder = TimelineRecorder(
            nanoTime = { nowNs.get() },
            wallClock = { 1_700_000_000_000L },
            apiLevel = 34,
            readBuildInfoMainProcess = { "com.example.app" },
            readApi28ProcessName = { "com.example.app" },
            traceBridge = trace,
            runSenderThread = false,
            isMainThread = { false },
            currentTid = { 4202 },
        )
        val capture = NetworkCapture(
            nanoTime = { nowNs.get() },
            log = { _, _ -> },
            apiLevel = 34,
            readBuildInfoMainProcess = { "com.example.app" },
            readApi28ProcessName = { "com.example.app" },
            semanticSpansProvider = { recorder.semanticSpans },
            enableStartupExpiryTimer = false,
            startupFlushChunkDelayMs = 0L,
        ).also { captures += it }
        try {
            recorder.bootstrap()
            LionscopeRuntime.attachTimelineAndNetwork(link, recorder, capture)

            // 1. Begin a startup OkHttp exchange and hold its response body unread so the async api span stays open.
            web.enqueue(MockResponse().setHeader("Content-Type", "text/plain").setBody("expired-body"))
            val okClient = okHttpClient(capture, lib = "com.vendor:expiring")
            val response = okClient.newCall(Request.Builder().url(web.url("/cold/expiring")).build()).execute()
            assertEquals(1, traceEvents.count { it.startsWith("beginAsync:") })
            assertEquals(0, traceEvents.count { it.startsWith("endAsync:") })

            // Expire the 30 s startup window BEFORE reading/closing the response body.
            nowNs.addAndGet(30_000_000_000L)
            assertFalse(capture.isStartupBuffering())

            // cancelStartupOnly() must close the async Trace section immediately at expiry (kills R15 on its own).
            assertEquals(
                "Expected startup async Trace section to close immediately upon startup expiry",
                1,
                traceEvents.count { it.startsWith("endAsync:") },
            )

            // Finish reading/closing the OkHttp response after expiry, then connect a verified v16 session.
            nowNs.addAndGet(5_000_000L)
            response.use { assertEquals("expired-body", it.body!!.string()) }
            link.welcome(true, version = DEVICE_PROTOCOL_V16, inspectOnly = false, proven = true)
            recorder.pumpOnce()

            val apiSpans = link.v16Lines
                .map { TestJson.parse(it) as Map<*, *> }
                .filter { it["type"] == "spans" }
                .flatMap { (it["spans"] as List<*>).map { s -> s as Map<*, *> } }
                .filter { it["kind"] == "api" }
            assertTrue("Expired startup exchange must not record an api span: $apiSpans", apiSpans.isEmpty())
            assertTrue("Expired startup exchange must not flush httpRequest", link.messages("httpRequest").isEmpty())
            assertEquals(1, traceEvents.count { it.startsWith("endAsync:") })

            // 2. Direct ApiSpanTracker.end() guard check when startup becomes inactive without cancelStartupOnly (kills R17 on its own).
            var startupStillActive = true
            val tracker = ApiSpanTracker(
                semanticSpansProvider = { recorder.semanticSpans },
                isLiveEligible = { false },
                isStartupEligible = { startupStillActive },
                isLiveGenerationActive = { false },
                isStartupStillActive = { startupStillActive },
                isBlockedByLegacySession = { false },
            )
            val rec = NetworkCapture.Recording(id = 777, ts = 1_700_000_000_000L, startNanos = nowNs.get(), generation = 0, isStartup = true)
            val handle = tracker.begin(rec, "GET", "https://example.test/r17-dropped", null)
            assertNotNull(handle)
            assertEquals(2, traceEvents.count { it.startsWith("beginAsync:") })

            // Startup becomes inactive before end() runs (without cancelStartupOnly taking the token first).
            startupStillActive = false
            nowNs.addAndGet(5_000_000L)
            tracker.end(handle)
            recorder.pumpOnce()

            val spansAfterR17 = link.v16Lines
                .map { TestJson.parse(it) as Map<*, *> }
                .filter { it["type"] == "spans" }
                .flatMap { (it["spans"] as List<*>).map { s -> s as Map<*, *> } }
                .filter { it["kind"] == "api" }
            assertTrue("Startup api span ended after startup became inactive must be cancelled, not recorded: $spansAfterR17", spansAfterR17.isEmpty())
            assertEquals(2, traceEvents.count { it.startsWith("endAsync:") })
        } finally {
            recorder.shutdown()
        }
    }

    @Test
    fun midFlushNonFatalExceptionClearsPendingFlushAndAllowsLateStartupRequests() {
        val web = startServer()
        val rawLink = FakeLink()
        val sendCount = AtomicInteger(0)
        val failOnLine = StartupNetworkFlusher.INITIAL_FLUSH_MAX_LINES + 1 // First line of paced chunk 1 on flush thread.
        val flakyLink = object : LinkPort by rawLink {
            override fun sendV7(sizeHint: Int, encode: () -> String?) {
                val n = sendCount.incrementAndGet()
                if (n == failOnLine) {
                    throw IllegalStateException("simulated mid-flush encoder failure on line $n")
                }
                rawLink.sendV7(sizeHint, encode)
            }
        }
        val flushFailureLogged = CountDownLatch(1)
        val capture = NetworkCapture(
            log = { _, msg ->
                if (msg.contains("startup-flush")) flushFailureLogged.countDown()
            },
            apiLevel = 34,
            readBuildInfoMainProcess = { "com.example.app" },
            readApi28ProcessName = { "com.example.app" },
            enableStartupExpiryTimer = false,
            startupFlushChunkDelayMs = 15L,
        ).also { captures += it }
        capture.attach(flakyLink)

        val client = okHttpClient(capture)
        // Buffer 30 exchanges (60 lines > 40-line initial burst) so paced chunk 1 runs on the flush thread and throws.
        repeat(30) { i ->
            web.enqueue(MockResponse().setHeader("Content-Type", "text/plain").setBody("m-$i"))
            client.newCall(Request.Builder().url(web.url("/mid-fail/$i")).build()).execute().use { it.body!!.string() }
        }
        // Begin a late startup exchange before session connects; it will call sendRequest AFTER the mid-flush failure.
        web.enqueue(MockResponse().setHeader("Content-Type", "text/plain").setBody("late-after-mid-fail"))
        val lateConn = UrlConnectionCapture.wrap(
            web.url("/late-after-mid-fail").toUrl().openConnection(),
            capture,
        ) as HttpURLConnection
        lateConn.requestMethod = "POST"
        lateConn.doOutput = true
        lateConn.setRequestProperty("Content-Type", "text/plain")
        val lateOut = lateConn.outputStream

        rawLink.welcome(true, version = DEVICE_PROTOCOL_V16, inspectOnly = false, proven = true)
        assertTrue("Expected paced flush failure to be logged", flushFailureLogged.await(5, TimeUnit.SECONDS))
        waitFor { capture.startupPendingFlushCount() == 0 }
        assertEquals(0, capture.startupPendingFlushCount())

        // Late startup request arriving after the mid-flush throw must emit directly, not strand in pendingFlush.
        lateOut.use { it.write("after-mid-fail".toByteArray(Charsets.UTF_8)) }
        assertEquals(200, lateConn.responseCode)
        assertEquals("late-after-mid-fail", lateConn.inputStream.bufferedReader().use { it.readText() })

        assertTrue(
            "Expected late startup request to emit directly after mid-flush failure",
            rawLink.messages("httpRequest").any { (it["url"] as String).endsWith("/late-after-mid-fail") },
        )
        assertTrue(
            "Expected late startup response to emit after mid-flush failure",
            rawLink.messages("httpResponse").any { (it["body"] as? Map<*, *>)?.get("text") == "late-after-mid-fail" },
        )
    }

    private fun Socket.reply(line: String) {
        getOutputStream().write("$line\n".toByteArray(Charsets.UTF_8))
        getOutputStream().flush()
    }

    private fun BufferedReader.until(type: String): List<Map<*, *>> {
        val seen = ArrayList<Map<*, *>>()
        while (true) {
            val message = TestJson.parse(readLine() ?: error("stream closed")) as Map<*, *>
            if (message["type"] == type) return seen
            if (message["type"] != "heartbeat") seen += message
        }
    }

    private fun waitFor(condition: () -> Boolean) {
        val deadline = System.currentTimeMillis() + 10_000
        while (!condition()) {
            check(System.currentTimeMillis() < deadline) { "timed out waiting for condition" }
            Thread.sleep(10)
        }
    }
}
