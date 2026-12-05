package io.github.risyadul.lionscope

import com.example.shop.AppTokenRefreshInterceptor
import com.example.shop.FakeAppCatalogApi
import com.example.shop.FakeAppCatalogCaller
import com.vendor.analytics.FakeAnalyticsClient
import com.vendor.analytics.VendorAnalyticsInterceptor
import com.vendor.analytics.VendorAnalyticsOkHttpClient
import com.vendor.analytics2.SiblingAnalyticsOkHttpClient
import com.vendor.payments.FakeVendorPaymentsApi
import com.vendor.payments.VendorNestedCallInterceptor
import com.vendor.payments.VendorPaymentInterceptor
import io.github.risyadul.lionscope.hooks.OkHttpHooks
import okhttp3.Call
import okhttp3.Callback
import okhttp3.Interceptor
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.mockwebserver.MockResponse
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotSame
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Before
import org.junit.Test
import retrofit2.Invocation
import java.io.IOException
import java.lang.ref.WeakReference
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference

/**
 * Dedupe, ordering, caching, containment, and `lib` attribution matrix for automatic OkHttp capture (#77, ADR 0005).
 * Runs under both `testDebugUnitTest` (OkHttp 4.12) and `testOkHttp5` (OkHttp 5.x).
 */
class OkHttpAutoCaptureTest {

    private val net = NetworkHarness()
    private lateinit var auto: LionscopeOkHttpInterceptor
    private lateinit var manual: LionscopeOkHttpInterceptor

    @Before
    fun setUp() {
        OkHttpAutoCapture.clearCache()
        LibraryLookup.resolverForTest = null
        auto = LionscopeOkHttpInterceptor(net.capture, isAuto = true)
        manual = net.interceptor
        OkHttpAutoCapture.autoInterceptorOverride = auto
    }

    @After
    fun tearDown() {
        OkHttpAutoCapture.clearCache()
        LibraryLookup.resolverForTest = null
        net.close()
    }

    /** Simulates an OkHttpClient whose `interceptors()` getter runs through `OkHttpHooks.interceptors`. */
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
    fun plainOkHttpClientAppendsAutoInterceptorRecordsOnceAndAppliesMocks() {
        net.session(version = DEVICE_PROTOCOL_V16)
        val plain = OkHttpClient()
        val resolved = OkHttpHooks.interceptors(plain, plain.interceptors)
        assertEquals(listOf<Interceptor>(auto), resolved)

        net.server.enqueue(MockResponse().setBody("{\"ok\":true}").setHeader("Content-Type", "application/json"))
        hookedClient(plain).newCall(Request.Builder().url(net.url("/plain")).build()).execute().use {
            assertEquals("{\"ok\":true}", it.body!!.string())
        }
        assertEquals(1, net.messages("httpRequest").size)
        assertEquals(1, net.messages("httpResponse").size)

        // Mocks work through the auto-interceptor too.
        net.mocks(1, mockRule(url = net.base + "mocked", body = "{\"from\":\"mock\"}"))
        hookedClient(plain).newCall(Request.Builder().url(net.url("/mocked")).build()).execute().use {
            assertEquals("{\"from\":\"mock\"}", it.body!!.string())
        }
        assertEquals(1, net.server.requestCount)
        assertEquals("m1", net.messages("httpRequest").last()["mockId"])
    }

    @Test
    fun autoInterceptorRunsLastAfterAppInterceptorsAndMocksPassBackThroughThem() {
        net.session(version = DEVICE_PROTOCOL_V16)
        val order = CopyOnWriteArrayList<String>()
        val auth = Interceptor { chain ->
            order += "auth-before"
            val req = chain.request().newBuilder().header("X-Auth", "token-123").build()
            val resp = chain.proceed(req)
            order += "auth-after:${resp.code}"
            resp.newBuilder().header("X-Auth-Seen", "yes").build()
        }
        val logger = Interceptor { chain ->
            order += "logger-before"
            val resp = chain.proceed(chain.request())
            order += "logger-after"
            resp
        }

        val client = OkHttpClient.Builder().addInterceptor(auth).addInterceptor(logger).build()
        val resolved = OkHttpHooks.interceptors(client, client.interceptors)
        assertEquals(listOf<Interceptor>(auth, logger, auto), resolved)

        // Real call: auth -> logger -> auto (sees X-Auth header added by auth).
        net.server.enqueue(MockResponse().setResponseCode(201).setBody("created"))
        hookedClient(client).newCall(Request.Builder().url(net.url("/items")).build()).execute().use { resp ->
            assertEquals("yes", resp.header("X-Auth-Seen"))
            assertEquals("created", resp.body!!.string())
        }
        assertEquals(listOf("auth-before", "logger-before", "logger-after", "auth-after:201"), order)
        val headers = (net.request()["headers"] as List<*>).map { (it as List<*>)[0] to it[1] }
        assertTrue("auto-interceptor should see X-Auth added by app interceptor", headers.contains("X-Auth" to "token-123"))

        // Mocked call: mock answers at auto (last) and still flows back through logger -> auth.
        order.clear()
        net.mocks(1, mockRule(url = net.base + "items", status = 202, body = "mocked"))
        hookedClient(client).newCall(Request.Builder().url(net.url("/items")).build()).execute().use { resp ->
            assertEquals(202, resp.code)
            assertEquals("yes", resp.header("X-Auth-Seen"))
            assertEquals("mocked", resp.body!!.string())
        }
        assertEquals(listOf("auth-before", "logger-before", "logger-after", "auth-after:202"), order)
    }

    @Test
    fun newBuilderStripsCopiedAutoInterceptorAndReAppendsLast() {
        net.session(version = DEVICE_PROTOCOL_V16)
        val order = CopyOnWriteArrayList<String>()
        val auth = Interceptor { chain ->
            order += "auth"
            chain.proceed(chain.request().newBuilder().header("X-Step-1", "a").build())
        }
        val retry = Interceptor { chain ->
            order += "retry"
            chain.proceed(chain.request().newBuilder().header("X-Step-2", "b").build())
        }
        val extra = Interceptor { chain ->
            order += "extra"
            chain.proceed(chain.request().newBuilder().header("X-Step-3", "c").build())
        }

        // Simulate base.newBuilder() copying base.interceptors() (which already contains `auto`),
        // then adding `retry`.
        val base = OkHttpClient.Builder().addInterceptor(auth).build()
        val copiedFromBase = OkHttpHooks.interceptors(base, base.interceptors)
        assertEquals(listOf<Interceptor>(auth, auto), copiedFromBase)

        val derivedBuilder = OkHttpClient.Builder()
        copiedFromBase.forEach(derivedBuilder::addInterceptor)
        val derived = derivedBuilder.addInterceptor(retry).build()

        // Backing list has [auth, auto, retry]; hook must strip auto and append at end -> [auth, retry, auto].
        assertEquals(listOf<Interceptor>(auth, auto, retry), derived.interceptors)
        val resolvedDerived = OkHttpHooks.interceptors(derived, derived.interceptors)
        assertEquals(listOf<Interceptor>(auth, retry, auto), resolvedDerived)

        // Second chained newBuilder + duplicate auto entries: still strips all auto and leaves one at the end.
        val chainedBuilder = OkHttpClient.Builder()
        resolvedDerived.forEach(chainedBuilder::addInterceptor)
        chainedBuilder.addInterceptor(auto) // Simulated duplicate auto copy.
        val chained = chainedBuilder.addInterceptor(extra).build()
        val resolvedChained = OkHttpHooks.interceptors(chained, chained.interceptors)
        assertEquals(listOf<Interceptor>(auth, retry, extra, auto), resolvedChained)

        // Execute and verify every step header reached auto and request was recorded exactly once.
        net.server.enqueue(MockResponse().setBody("ok"))
        hookedClient(chained).newCall(Request.Builder().url(net.url("/derived")).build()).execute().use {
            assertEquals("ok", it.body!!.string())
        }
        assertEquals(listOf("auth", "retry", "extra"), order)
        assertEquals(1, net.messages("httpRequest").size)
        val headers = (net.request()["headers"] as List<*>).map { (it as List<*>)[0] to it[1] }
        assertTrue(headers.contains("X-Step-1" to "a"))
        assertTrue(headers.contains("X-Step-2" to "b"))
        assertTrue(headers.contains("X-Step-3" to "c"))
    }

    @Test
    fun manualApplicationInterceptorWinsPlacementAndNeverRecordsTwice() {
        net.session(version = DEVICE_PROTOCOL_V16)
        val before = Interceptor { chain -> chain.proceed(chain.request().newBuilder().header("X-Before", "1").build()) }
        val after = Interceptor { chain -> chain.proceed(chain.request().newBuilder().header("X-After", "1").build()) }

        // App explicitly places manual interceptor between `before` and `after`.
        val client = OkHttpClient.Builder()
            .addInterceptor(before)
            .addInterceptor(manual)
            .addInterceptor(after)
            .build()
        val resolved = OkHttpHooks.interceptors(client, client.interceptors)
        assertSame("No auto copy present; original list should be returned unchanged", client.interceptors, resolved)
        assertEquals(listOf<Interceptor>(before, manual, after), resolved)

        net.server.enqueue(MockResponse().setBody("ok"))
        hookedClient(client).newCall(Request.Builder().url(net.url("/manual")).build()).execute().close()
        assertEquals(1, net.messages("httpRequest").size)
        val headers = (net.request()["headers"] as List<*>).map { (it as List<*>)[0] to it[1] }
        assertTrue(headers.contains("X-Before" to "1"))
        assertFalse("Manual placement before `after` must be respected", headers.contains("X-After" to "1"))
    }

    @Test
    fun manualNetworkInterceptorSuppressesAutoAndRecordsOnceWithoutMocking() {
        net.session(version = DEVICE_PROTOCOL_V16)
        val auth = Interceptor { chain -> chain.proceed(chain.request()) }
        val client = OkHttpClient.Builder()
            .addInterceptor(auth)
            .addNetworkInterceptor(manual)
            .build()

        val resolved = OkHttpHooks.interceptors(client, client.interceptors)
        assertSame(client.interceptors, resolved)
        assertEquals(listOf<Interceptor>(auth), resolved)

        // Even with a matching mock rule, manual network interceptor records without mocking.
        net.mocks(1, mockRule(url = net.base + "net", body = "mocked"))
        net.server.enqueue(MockResponse().setBody("real-network"))
        hookedClient(client).newCall(Request.Builder().url(net.url("/net")).build()).execute().use {
            assertEquals("real-network", it.body!!.string())
        }
        assertEquals(1, net.server.requestCount)
        assertEquals(1, net.messages("httpRequest").size)
        assertNull(net.request()["mockId"])
    }

    @Test
    fun newBuilderAddingManualAppOrNetworkInterceptorStripsCopiedAutoInterceptor() {
        net.session(version = DEVICE_PROTOCOL_V16)
        val auth = Interceptor { chain -> chain.proceed(chain.request()) }
        val after = Interceptor { chain -> chain.proceed(chain.request()) }

        // Derived from an auto client, then manually adds `Lionscope.okHttpInterceptor()` as application interceptor.
        val derivedApp = OkHttpClient.Builder()
            .addInterceptor(auth)
            .addInterceptor(auto)
            .addInterceptor(manual)
            .addInterceptor(after)
            .build()
        val resolvedApp = OkHttpHooks.interceptors(derivedApp, derivedApp.interceptors)
        assertEquals(listOf<Interceptor>(auth, manual, after), resolvedApp)

        net.server.enqueue(MockResponse().setBody("ok"))
        hookedClient(derivedApp).newCall(Request.Builder().url(net.url("/derived-app")).build()).execute().close()
        assertEquals(1, net.messages("httpRequest").size)

        // Derived from an auto client, then manually adds `Lionscope.okHttpInterceptor()` as network interceptor.
        val derivedNet = OkHttpClient.Builder()
            .addInterceptor(auth)
            .addInterceptor(auto)
            .addNetworkInterceptor(manual)
            .build()
        val resolvedNet = OkHttpHooks.interceptors(derivedNet, derivedNet.interceptors)
        assertEquals(listOf<Interceptor>(auth), resolvedNet)

        net.server.enqueue(MockResponse().setBody("ok"))
        hookedClient(derivedNet).newCall(Request.Builder().url(net.url("/derived-net")).build()).execute().close()
        assertEquals(2, net.messages("httpRequest").size)
    }

    @Test
    fun sentrySagpRealCallInjectionRunsAfterAutoDedupesManualAndLetsMocksAnswerFirst() {
        net.session(version = DEVICE_PROTOCOL_V16)
        val order = CopyOnWriteArrayList<String>()
        val userAuth = Interceptor { chain ->
            order += "auth-before"
            val req = chain.request().newBuilder().header("X-Auth", "token-123").build()
            val resp = chain.proceed(req)
            order += "auth-after:${resp.code}"
            resp
        }
        val sentryRealCall = Interceptor { chain ->
            order += "sentry-before"
            val req = chain.request().newBuilder()
                .header("sentry-trace", "00-trace-id")
                .header("baggage", "sentry-env=debug")
                .build()
            val resp = chain.proceed(req)
            order += "sentry-after:${resp.code}"
            resp
        }

        // Model SAGP 6.28.0's ResponseWithInterceptorChainMethodVisitor:
        // RealCall first reads client.interceptors() (hooked by Lionscope -> [userAuth, auto])
        // and then appends SentryOkHttpInterceptor before RetryAndFollowUpInterceptor.
        val plainBase = OkHttpClient.Builder().addInterceptor(userAuth).build()
        val hookedFromClient = OkHttpHooks.interceptors(plainBase, plainBase.interceptors)
        assertEquals(listOf<Interceptor>(userAuth, auto), hookedFromClient)

        val sagpEffectiveClient = OkHttpClient.Builder()
            .readTimeout(5, TimeUnit.SECONDS)
            .apply {
                for (i in hookedFromClient) addInterceptor(i)
                addInterceptor(sentryRealCall)
            }
            .build()

        // 1. Live call: userAuth -> auto -> sentry -> server.
        //    Lionscope records once with X-Auth (before Sentry adds sentry-trace/baggage),
        //    while Sentry still runs and sends sentry-trace/baggage on the wire.
        net.server.enqueue(MockResponse().setBody("from-server"))
        sagpEffectiveClient.newCall(Request.Builder().url(net.url("/sagp")).build()).execute().use {
            assertEquals("from-server", it.body!!.string())
        }
        assertEquals(listOf("auth-before", "sentry-before", "sentry-after:200", "auth-after:200"), order)
        assertEquals(1, net.messages("httpRequest").size)
        val capturedHeaders = (net.request()["headers"] as List<*>).map { (it as List<*>)[0] to it[1] }
        assertTrue(capturedHeaders.contains("X-Auth" to "token-123"))
        assertFalse(
            "Under SAGP 6.28.0 RealCall injection, Lionscope auto runs before SentryOkHttpInterceptor",
            capturedHeaders.any { it.first == "sentry-trace" },
        )
        val recordedServerReq = net.server.takeRequest(5, TimeUnit.SECONDS)!!
        assertEquals("token-123", recordedServerReq.getHeader("X-Auth"))
        assertEquals("00-trace-id", recordedServerReq.getHeader("sentry-trace"))

        // 2. Mocked call: Lionscope auto answers before Sentry runs, and response flows back through userAuth.
        order.clear()
        net.mocks(1, mockRule(url = net.base + "sagp-mock", status = 202, body = "from-mock"))
        sagpEffectiveClient.newCall(Request.Builder().url(net.url("/sagp-mock")).build()).execute().use {
            assertEquals(202, it.code)
            assertEquals("from-mock", it.body!!.string())
        }
        assertEquals(listOf("auth-before", "auth-after:202"), order)
        assertEquals(1, net.server.requestCount)
        assertEquals("m1", net.messages("httpRequest").last()["mockId"])

        // 3. Manual Lionscope.okHttpInterceptor() + SAGP RealCall injection: auto is suppressed,
        //    effective chain is [userAuth, manual, sentry], still recorded once.
        order.clear()
        val manualBase = OkHttpClient.Builder()
            .addInterceptor(userAuth)
            .addInterceptor(manual)
            .build()
        val hookedManual = OkHttpHooks.interceptors(manualBase, manualBase.interceptors)
        assertEquals(listOf<Interceptor>(userAuth, manual), hookedManual)
        val sagpManualClient = OkHttpClient.Builder()
            .readTimeout(5, TimeUnit.SECONDS)
            .apply {
                for (i in hookedManual) addInterceptor(i)
                addInterceptor(sentryRealCall)
            }
            .build()
        net.server.enqueue(MockResponse().setBody("manual-ok"))
        sagpManualClient.newCall(Request.Builder().url(net.url("/sagp-manual")).build()).execute().use {
            assertEquals("manual-ok", it.body!!.string())
        }
        assertEquals(listOf("auth-before", "sentry-before", "sentry-after:200", "auth-after:200"), order)
        assertEquals(3, net.messages("httpRequest").size)
    }

    @Test
    fun manualBuilderSentryInterceptorAndKtorDerivedClientOrderBeforeAuto() {
        net.session(version = DEVICE_PROTOCOL_V16)
        val userAuth = Interceptor { chain -> chain.proceed(chain.request()) }
        val manualSentry = Interceptor { chain -> chain.proceed(chain.request()) }
        val ktorEngineLike = Interceptor { chain -> chain.proceed(chain.request()) }

        // Manual SentryOkHttpInterceptor added to OkHttpClient.Builder sits in client.interceptors(),
        // so Lionscope appends auto after it.
        val sentryClient = OkHttpClient.Builder()
            .addInterceptor(userAuth)
            .addInterceptor(manualSentry)
            .build()
        assertEquals(
            listOf<Interceptor>(userAuth, manualSentry, auto),
            OkHttpHooks.interceptors(sentryClient, sentryClient.interceptors),
        )

        // Ktor OkHttp engine pattern: preconfigured client.newBuilder().addInterceptor(engineInterceptor).build().
        val ktorDerived = OkHttpClient.Builder()
            .addInterceptor(userAuth)
            .addInterceptor(auto)
            .addInterceptor(ktorEngineLike)
            .build()
        assertEquals(
            listOf<Interceptor>(userAuth, ktorEngineLike, auto),
            OkHttpHooks.interceptors(ktorDerived, ktorDerived.interceptors),
        )
    }

    @Test
    fun cacheDoesNotRetainClientWhoseInterceptorReferencesIt() {
        val refs = populateSelfReferencingClientInCache()
        val clientRef = refs.first
        val interceptorRef = refs.second
        val sentinelRef = refs.third

        // Drive GC deterministically: if ClientListCache holds any strong reference to the result list
        // or interceptor (which strongly references client + sentinel), clientRef will never clear.
        var collected = false
        for (attempt in 0 until 40) {
            if (clientRef.get() == null && interceptorRef.get() == null && sentinelRef.get() == null) {
                collected = true
                break
            }
            @Suppress("UNUSED_VARIABLE")
            val pressure = ByteArray(1024 * 1024)
            System.gc()
            System.runFinalization()
            Thread.sleep(25)
        }
        assertTrue(
            "ClientListCache must not retain an OkHttpClient whose interceptor holds a strong reference to it",
            collected,
        )
    }

    /** Creates the self-referencing client in its own stack frame so no local variable pins it during GC. */
    private fun populateSelfReferencingClientInCache(): Triple<WeakReference<OkHttpClient>, WeakReference<Interceptor>, WeakReference<Any>> {
        val sentinel = Any()
        val clientHolder = AtomicReference<OkHttpClient?>()
        val selfReferencingInterceptor = Interceptor { chain ->
            // Reference both sentinel and clientHolder so the interceptor closure strongly pins both.
            val pinned = clientHolder.get()
            chain.proceed(
                chain.request().newBuilder()
                    .header("X-Self", "${sentinel.hashCode()}:${pinned?.hashCode() ?: 0}")
                    .build(),
            )
        }
        val client = OkHttpClient.Builder().addInterceptor(selfReferencingInterceptor).build()
        clientHolder.set(client)

        val resolved = OkHttpHooks.interceptors(client, client.interceptors)
        assertEquals(2, resolved.size)
        assertSame(selfReferencingInterceptor, resolved[0])
        assertSame(auto, resolved[1])

        return Triple(WeakReference(client), WeakReference(selfReferencingInterceptor), WeakReference(sentinel))
    }

    @Test
    fun cacheIsKeyedByClientIdentitySoSharedEmptyListOnOkHttp5NeverCollides() {
        val manualNet = OkHttpClient.Builder().addNetworkInterceptor(manual).build()
        val plain = OkHttpClient()

        // On OkHttp 5, manualNet.interceptors and plain.interceptors are the exact same EmptyList singleton.
        val manualResolved = OkHttpHooks.interceptors(manualNet, manualNet.interceptors)
        val plainResolved = OkHttpHooks.interceptors(plain, plain.interceptors)

        assertTrue("Manual network-interceptor client must not get auto interceptor", manualResolved.isEmpty())
        assertEquals(listOf<Interceptor>(auto), plainResolved)

        // Repeated calls hit the per-client cache and return the exact same list reference.
        assertSame(manualResolved, OkHttpHooks.interceptors(manualNet, manualNet.interceptors))
        assertSame(plainResolved, OkHttpHooks.interceptors(plain, plain.interceptors))

        // Returned list is unmodifiable.
        try {
            (plainResolved as MutableList<Interceptor>).add(manual)
            fail("Expected UnsupportedOperationException for unmodifiable cached interceptor list")
        } catch (_: UnsupportedOperationException) {
            // Expected.
        }
    }

    @Test
    fun hookContainsNonFatalFailuresReturnsUnchangedForNonClientAndRethrowsVirtualMachineError() {
        val list = listOf("a", "b")
        assertSame(list, OkHttpHooks.interceptors(null, list))
        assertNull(OkHttpHooks.interceptors<Interceptor>(OkHttpClient(), null))
        assertSame(list, OkHttpHooks.interceptors(Any(), list))

        val client = OkHttpClient()
        OkHttpAutoCapture.failureForTest = IllegalStateException("simulated hook bug")
        assertSame(client.interceptors, OkHttpHooks.interceptors(client, client.interceptors))

        // VirtualMachineError must propagate per ADR 0005.
        OkHttpAutoCapture.failureForTest = StackOverflowError("simulated vm error")
        try {
            OkHttpHooks.interceptors(client, client.interceptors)
            fail("Expected VirtualMachineError to propagate")
        } catch (e: StackOverflowError) {
            assertEquals("simulated vm error", e.message)
        } finally {
            OkHttpAutoCapture.failureForTest = null
        }

        // After clearing the simulated failure, normal hooking succeeds.
        val normal = OkHttpHooks.interceptors(client, client.interceptors)
        assertNotSame(client.interceptors, normal)
        assertEquals(listOf<Interceptor>(auto), normal)
    }

    @Test
    fun libAttributionPrefersRetrofitInvocationTagForThirdPartyAndAppInterfaces() {
        net.session(version = DEVICE_PROTOCOL_V16)
        LibraryLookup.resolverForTest = { className ->
            when {
                className.startsWith("com.vendor.payments.") -> "com.vendor.payments:sdk"
                className.startsWith("com.unrelated.di.") -> "com.unrelated.di:runtime"
                else -> null
            }
        }

        val vendorMethod = FakeVendorPaymentsApi::class.java.getMethod("charge")
        val appMethod = FakeAppCatalogApi::class.java.getMethod("list")

        // Retrofit tag pointing to a third-party library interface -> attributed to that library.
        val vendorReq = Request.Builder()
            .url("https://api.example.test/charge")
            .tag(Invocation::class.java, Invocation(vendorMethod))
            .build()
        assertEquals("com.vendor.payments:sdk", OkHttpLibResolver.resolve(vendorReq))

        // Retrofit tag pointing to an app interface -> authoritative null (must NOT fall through to stack!).
        val appReq = Request.Builder()
            .url("https://api.example.test/items")
            .tag(Invocation::class.java, Invocation(appMethod))
            .build()
        val stackWithUnrelatedLib = arrayOf(
            StackTraceElement("okhttp3.internal.connection.RealCall", "execute", "RealCall.kt", 154),
            StackTraceElement("com.unrelated.di.Container", "invoke", "Container.kt", 42),
        )
        assertNull(
            "App Retrofit interface must be authoritative and not fall through to stack frames",
            OkHttpLibResolver.resolve(appReq, stackProvider = { stackWithUnrelatedLib }),
        )

        // End-to-end through LionscopeOkHttpInterceptor on Protocol 16: httpRequest wire line carries `lib`.
        net.server.enqueue(MockResponse().setBody("{\"ok\":true}"))
        val wireReq = Request.Builder()
            .url(net.url("/charge"))
            .tag(Invocation::class.java, Invocation(vendorMethod))
            .build()
        OkHttpClient.Builder().addInterceptor(auto).build().newCall(wireReq).execute().close()
        assertEquals("com.vendor.payments:sdk", net.request()["lib"])
    }

    @Test
    fun libAttributionWalksStackPastRealCallSkipsInfraAndApmAndNeverGuessesOnAsync() {
        LibraryLookup.resolverForTest = { className ->
            when {
                className.startsWith("com.vendor.analytics.") -> "com.vendor.analytics:sdk"
                className.startsWith("io.sentry.") -> "io.sentry:sentry-okhttp"
                className.startsWith("com.google.firebase.perf.") -> "com.google.firebase:firebase-perf"
                className.startsWith("io.ktor.") -> "io.ktor:ktor-client-okhttp"
                else -> null
            }
        }

        val req = Request.Builder().url("https://api.example.test/events").build()

        // 1. Third-party SDK synchronous call with Sentry interceptor in the chain above RealCall:
        //    must skip Sentry above RealCall and attribute to the caller below RealCall.
        val vendorSyncStack = arrayOf(
            StackTraceElement("java.lang.Thread", "getStackTrace", "Thread.java", 1600),
            StackTraceElement("io.github.risyadul.lionscope.OkHttpLibResolver", "resolve", "OkHttpAutoCapture.kt", 120),
            StackTraceElement("io.github.risyadul.lionscope.LionscopeOkHttpInterceptor", "intercept", "LionscopeOkHttpInterceptor.kt", 45),
            StackTraceElement("okhttp3.internal.http.RealInterceptorChain", "proceed", "RealInterceptorChain.kt", 109),
            StackTraceElement("io.sentry.android.okhttp.SentryOkHttpInterceptor", "intercept", "SentryOkHttpInterceptor.kt", 60),
            StackTraceElement("okhttp3.internal.http.RealInterceptorChain", "proceed", "RealInterceptorChain.kt", 109),
            StackTraceElement("okhttp3.internal.connection.RealCall", "getResponseWithInterceptorChain\$okhttp", "RealCall.kt", 201),
            StackTraceElement("okhttp3.internal.connection.RealCall", "execute", "RealCall.kt", 154),
            StackTraceElement("com.vendor.analytics.AnalyticsUploader", "flush", "AnalyticsUploader.kt", 88),
            StackTraceElement("com.example.shop.MainActivity", "onCreate", "MainActivity.kt", 30),
        )
        assertEquals(
            "com.vendor.analytics:sdk",
            OkHttpLibResolver.resolve(req, stackProvider = { vendorSyncStack }),
        )

        // 2. App synchronous call with Sentry interceptor above RealCall and Firebase Perf wrapper below RealCall:
        //    must skip both Sentry and Firebase Perf and resolve to null (app-owned).
        val appSyncStack = arrayOf(
            StackTraceElement("io.sentry.android.okhttp.SentryOkHttpInterceptor", "intercept", "SentryOkHttpInterceptor.kt", 60),
            StackTraceElement("okhttp3.internal.connection.RealCall", "getResponseWithInterceptorChain\$okhttp", "RealCall.kt", 201),
            StackTraceElement("okhttp3.internal.connection.RealCall", "execute", "RealCall.kt", 154),
            StackTraceElement("com.google.firebase.perf.network.FirebasePerfOkHttpClient", "execute", "FirebasePerfOkHttpClient.java", 45),
            StackTraceElement("io.ktor.client.engine.okhttp.OkHttpEngine", "execute", "OkHttpEngine.kt", 72),
            StackTraceElement("com.example.shop.CatalogRepo", "load", "CatalogRepo.kt", 24),
            StackTraceElement("com.vendor.analytics.Wrapper", "run", "Wrapper.kt", 12),
        )
        assertNull(
            "First non-infra frame is app code; must return null and not blame deeper libraries",
            OkHttpLibResolver.resolve(req, stackProvider = { appSyncStack }),
        )

        // 3. Async enqueue() call on OkHttp Dispatcher thread (no non-infra caller on stack): must return null.
        val asyncDispatcherStack = arrayOf(
            StackTraceElement("io.sentry.android.okhttp.SentryOkHttpInterceptor", "intercept", "SentryOkHttpInterceptor.kt", 60),
            StackTraceElement("okhttp3.internal.connection.RealCall", "getResponseWithInterceptorChain\$okhttp", "RealCall.kt", 201),
            StackTraceElement("okhttp3.internal.connection.RealCall\$AsyncCall", "run", "RealCall.kt", 519),
            StackTraceElement("java.util.concurrent.ThreadPoolExecutor", "runWorker", "ThreadPoolExecutor.java", 1136),
            StackTraceElement("java.lang.Thread", "run", "Thread.java", 833),
        )
        assertNull(
            "Async dispatcher thread has no caller frame; must return null rather than guessing",
            OkHttpLibResolver.resolve(req, stackProvider = { asyncDispatcherStack }),
        )

        // 4. Bounded stack walk: a library buried beyond MAX_CALLER_FRAMES (32) infra frames is not walked.
        val deepInfraStack = Array(40) { idx ->
            when (idx) {
                0 -> StackTraceElement("okhttp3.internal.connection.RealCall", "execute", "RealCall.kt", 154)
                in 1..34 -> StackTraceElement("kotlin.coroutines.jvm.internal.BaseContinuationImpl", "resumeWith", "ContinuationImpl.kt", idx)
                else -> StackTraceElement("com.vendor.analytics.DeepCaller", "send", "DeepCaller.kt", 10)
            }
        }
        assertNull(
            "Stack walk must stay bounded and stop after 32 caller frames",
            OkHttpLibResolver.resolve(req, stackProvider = { deepInfraStack }),
        )

        // 5. Missing RealCall (e.g. R8-obfuscated OkHttp or direct intercept call): must return null, never guess!
        val noRealCallStack = arrayOf(
            StackTraceElement("java.lang.Thread", "getStackTrace", "Thread.java", 1600),
            StackTraceElement("io.github.risyadul.lionscope.OkHttpLibResolver", "resolve", "OkHttpAutoCapture.kt", 150),
            StackTraceElement("io.github.risyadul.lionscope.LionscopeOkHttpInterceptor", "intercept", "LionscopeOkHttpInterceptor.kt", 45),
            StackTraceElement("com.vendor.analytics.VendorAnalyticsInterceptor", "intercept", "FakeAnalyticsClient.kt", 15),
            StackTraceElement("a.b.c", "getResponseWithInterceptorChain", "SourceFile", 12),
            StackTraceElement("com.example.shop.CatalogRepo", "load", "CatalogRepo.kt", 24),
        )
        assertNull(
            "When RealCall is absent from the stack, resolver must return null rather than blaming interceptor frames",
            OkHttpLibResolver.resolve(req, stackProvider = { noRealCallStack }),
        )
    }

    @Test
    fun libAttributionSkipsStackWalkWhenLibrariesUnavailableOrProtocolBelow16() {
        val stackWalks = AtomicInteger(0)
        val req = Request.Builder().url("https://api.example.test/ping").build()

        // No LionscopeLibraries available -> zero stack walks.
        LibraryLookup.resolverForTest = null
        assertNull(
            OkHttpLibResolver.resolve(
                req,
                isLookupAvailable = { false },
                stackProvider = {
                    stackWalks.incrementAndGet()
                    emptyArray()
                },
            ),
        )
        assertEquals(0, stackWalks.get())

        // Protocol 15 link -> interceptor does not invoke libResolver at all and omits `lib` on wire.
        net.session(version = DEVICE_PROTOCOL_V15)
        val resolverCalls = AtomicInteger(0)
        val countingInterceptor = LionscopeOkHttpInterceptor(
            net.capture,
            isAuto = true,
            libResolver = {
                resolverCalls.incrementAndGet()
                "com.vendor.analytics:sdk"
            },
        )
        net.server.enqueue(MockResponse().setBody("ok"))
        OkHttpClient.Builder().addInterceptor(countingInterceptor).build()
            .newCall(Request.Builder().url(net.url("/v15")).build())
            .execute()
            .close()
        assertEquals(0, resolverCalls.get())
        assertFalse(net.request().containsKey("lib"))

        // Async real OkHttp enqueue() on Protocol 16 with real LibraryLookup enabled -> completes with null `lib`.
        net.endSession()
        net.session(version = DEVICE_PROTOCOL_V16)
        LibraryLookup.resolverForTest = { cls ->
            if (cls.startsWith("com.vendor.analytics.")) "com.vendor.analytics:sdk" else null
        }
        net.server.enqueue(MockResponse().setBody("async-ok"))
        val latch = CountDownLatch(1)
        var asyncBody: String? = null
        var asyncFailure: Throwable? = null
        OkHttpClient.Builder().addInterceptor(auto).build()
            .newCall(Request.Builder().url(net.url("/async")).build())
            .enqueue(object : Callback {
                override fun onFailure(call: Call, e: IOException) {
                    asyncFailure = e
                    latch.countDown()
                }

                override fun onResponse(call: Call, response: Response) {
                    try {
                        asyncBody = response.use { it.body!!.string() }
                    } catch (t: Throwable) {
                        asyncFailure = t
                    } finally {
                        latch.countDown()
                    }
                }
            })
        assertTrue(latch.await(5, TimeUnit.SECONDS))
        assertNull(asyncFailure)
        assertEquals("async-ok", asyncBody)
        assertNull(net.messages("httpRequest").last()["lib"])
    }

    @Test
    fun liveOkHttpSyncCallsAttributeThirdPartyLibraryAndLeaveAppCallsNull() {
        net.session(version = DEVICE_PROTOCOL_V16)
        LibraryLookup.resolverForTest = { cls ->
            when {
                cls.startsWith("com.vendor.analytics.") -> "com.vendor.analytics:sdk"
                else -> null
            }
        }
        val client = OkHttpClient.Builder().addInterceptor(auto).build()

        // 1. Live sync call from third-party package -> attributed to `com.vendor.analytics:sdk`.
        net.server.enqueue(MockResponse().setBody("sent"))
        assertEquals("sent", FakeAnalyticsClient.flush(client, net.url("/analytics").toString()))
        assertEquals("com.vendor.analytics:sdk", net.messages("httpRequest").last()["lib"])

        // 2. Live sync call from app package -> `lib` is null (omitted on wire).
        net.server.enqueue(MockResponse().setBody("items"))
        assertEquals("items", FakeAppCatalogCaller.fetch(client, net.url("/catalog").toString()))
        assertFalse(net.messages("httpRequest").last().containsKey("lib"))
    }

    @Test
    fun liveOkHttpSyncCallsIgnoreThirdPartyInterceptorsAboveRealCallEvenInDeepChains() {
        net.session(version = DEVICE_PROTOCOL_V16)
        LibraryLookup.resolverForTest = { cls ->
            when {
                cls.startsWith("com.vendor.analytics.") -> "com.vendor.analytics:sdk"
                cls.startsWith("com.vendor.payments.") -> "com.vendor.payments:sdk"
                else -> null
            }
        }

        // 1. Short chain with non-infrastructure third-party interceptors above auto, called from app code:
        //    must NOT attribute to VendorAnalyticsInterceptor (kills fallback-to-frame-0 mutant).
        val shortVendorChainClient = OkHttpClient.Builder()
            .addInterceptor(VendorAnalyticsInterceptor("v1"))
            .addInterceptor(VendorAnalyticsInterceptor("v2"))
            .addInterceptor(auto)
            .build()
        net.server.enqueue(MockResponse().setBody("short-app"))
        assertEquals("short-app", FakeAppCatalogCaller.fetch(shortVendorChainClient, net.url("/short-app").toString()))
        assertFalse(
            "Third-party interceptor above RealCall must never be blamed for an app call",
            net.messages("httpRequest").last().containsKey("lib"),
        )

        // 2. Deep chain (28 third-party interceptors -> >56 stack frames above RealCall), called from app code:
        //    full stack scan still locates RealCall and sees app caller -> `lib` must stay null.
        val deepChainBuilder = OkHttpClient.Builder()
        for (i in 0 until 28) {
            deepChainBuilder.addInterceptor(VendorPaymentInterceptor(i))
        }
        val deepChainClient = deepChainBuilder.addInterceptor(auto).build()

        net.server.enqueue(MockResponse().setBody("deep-app"))
        assertEquals("deep-app", FakeAppCatalogCaller.fetch(deepChainClient, net.url("/deep-app").toString()))
        assertFalse(
            "Deep interceptor chain (>48 frames) must still locate RealCall and leave app call unattributed",
            net.messages("httpRequest").last().containsKey("lib"),
        )

        // 3. Same deep chain (28 com.vendor.payments interceptors above RealCall), called from com.vendor.analytics:
        //    must skip every payment interceptor above RealCall and attribute to com.vendor.analytics:sdk.
        net.server.enqueue(MockResponse().setBody("deep-vendor"))
        assertEquals("deep-vendor", FakeAnalyticsClient.flush(deepChainClient, net.url("/deep-vendor").toString()))
        assertEquals("com.vendor.analytics:sdk", net.messages("httpRequest").last()["lib"])
    }

    @Test
    fun liveNestedSyncRequestsAttributeInnerAndOuterCallersIndependently() {
        net.session(version = DEVICE_PROTOCOL_V16)
        LibraryLookup.resolverForTest = { cls ->
            when {
                cls.startsWith("com.vendor.analytics.") -> "com.vendor.analytics:sdk"
                cls.startsWith("com.vendor.payments.") -> "com.vendor.payments:sdk"
                else -> null
            }
        }

        // 1. Vendor SDK outer call goes through an app token-refresh interceptor that runs a nested sync call.
        //    The inner token request is app-owned (lib must be null, NOT the outer vendor SDK);
        //    the outer analytics request is still attributed to com.vendor.analytics:sdk.
        val tokenClient = OkHttpClient.Builder().addInterceptor(auto).build()
        val vendorOuterClient = OkHttpClient.Builder()
            .addInterceptor(AppTokenRefreshInterceptor(tokenClient, net.url("/token-refresh").toString()))
            .addInterceptor(auto)
            .build()

        net.server.enqueue(MockResponse().setBody("fresh-token"))
        net.server.enqueue(MockResponse().setBody("analytics-ok"))
        assertEquals("analytics-ok", FakeAnalyticsClient.flush(vendorOuterClient, net.url("/analytics").toString()))

        val requests = net.messages("httpRequest")
        assertEquals(2, requests.size)
        val tokenReq = requests.first { (it["url"] as String).endsWith("/token-refresh") }
        val analyticsReq = requests.first { (it["url"] as String).endsWith("/analytics") }
        assertFalse(
            "Nested app token-refresh request must NOT inherit outer vendor SDK lib",
            tokenReq.containsKey("lib"),
        )
        assertEquals("com.vendor.analytics:sdk", analyticsReq["lib"])

        // 2. Reverse case: app outer call goes through a vendor interceptor that runs a nested sync call.
        //    The inner request is issued by com.vendor.payments (lib = com.vendor.payments:sdk);
        //    the outer catalog request stays app-owned (lib omitted).
        val vendorInnerClient = OkHttpClient.Builder().addInterceptor(auto).build()
        val appOuterClient = OkHttpClient.Builder()
            .addInterceptor(VendorNestedCallInterceptor(vendorInnerClient, net.url("/payments-check").toString()))
            .addInterceptor(auto)
            .build()

        net.server.enqueue(MockResponse().setBody("pay-ok"))
        net.server.enqueue(MockResponse().setBody("catalog-ok"))
        assertEquals("catalog-ok", FakeAppCatalogCaller.fetch(appOuterClient, net.url("/catalog").toString()))

        val allRequests = net.messages("httpRequest")
        assertEquals(4, allRequests.size)
        val payCheckReq = allRequests.first { (it["url"] as String).endsWith("/payments-check") }
        val catalogReq = allRequests.first { (it["url"] as String).endsWith("/catalog") }
        assertEquals("com.vendor.payments:sdk", payCheckReq["lib"])
        assertFalse("Outer app catalog request must stay unattributed", catalogReq.containsKey("lib"))
    }

    @Test
    fun excludedPackageClientSkipsHookForSyncAsyncEnqueueAndExplicitRetrofitWhileAppAndDefaultRetrofitCapture() {
        net.session(version = DEVICE_PROTOCOL_V16)
        LibraryLookup.resolverForTest = { cls ->
            if (cls.startsWith("com.vendor.payments.")) "com.vendor.payments:sdk" else null
        }

        // 1. Marked excluded client (simulating call-site OkHttpHooks.markExcluded inside excluded package):
        //    interceptors() returns the original list unchanged without appending auto.
        val vendorInterceptor = VendorAnalyticsInterceptor("excluded")
        val excludedClient = OkHttpClient.Builder().addInterceptor(vendorInterceptor).build()
        OkHttpHooks.markExcluded(excludedClient)
        val excludedInterceptors = OkHttpHooks.interceptors(excludedClient, excludedClient.interceptors)
        assertSame(excludedClient.interceptors, excludedInterceptors)
        assertEquals(listOf<Interceptor>(vendorInterceptor), excludedInterceptors)

        // Sync call on excluded client -> zero captured requests.
        net.server.enqueue(MockResponse().setBody("excluded-sync"))
        hookedClient(excludedClient).newCall(Request.Builder().url(net.url("/excluded-sync")).build()).execute().use {
            assertEquals("excluded-sync", it.body!!.string())
        }
        assertEquals(0, net.messages("httpRequest").size)

        // Async enqueue() on excluded client -> zero captured requests (identity mark does not rely on thread stack).
        net.server.enqueue(MockResponse().setBody("excluded-async"))
        val latch = CountDownLatch(1)
        var asyncBody: String? = null
        var asyncError: Throwable? = null
        hookedClient(excludedClient).newCall(Request.Builder().url(net.url("/excluded-async")).build())
            .enqueue(object : Callback {
                override fun onFailure(call: Call, e: IOException) {
                    asyncError = e
                    latch.countDown()
                }

                override fun onResponse(call: Call, response: Response) {
                    try {
                        asyncBody = response.use { it.body!!.string() }
                    } catch (t: Throwable) {
                        asyncError = t
                    } finally {
                        latch.countDown()
                    }
                }
            })
        assertTrue(latch.await(5, TimeUnit.SECONDS))
        assertNull(asyncError)
        assertEquals("excluded-async", asyncBody)
        assertEquals(0, net.messages("httpRequest").size)

        // Retrofit with explicit excluded OkHttpClient (Invocation tag present) -> zero captured requests.
        val vendorMethod = FakeVendorPaymentsApi::class.java.getMethod("charge")
        net.server.enqueue(MockResponse().setBody("retrofit-excluded"))
        val retrofitExcludedReq = Request.Builder()
            .url(net.url("/retrofit-excluded"))
            .tag(Invocation::class.java, Invocation(vendorMethod))
            .build()
        hookedClient(excludedClient).newCall(retrofitExcludedReq).execute().use {
            assertEquals("retrofit-excluded", it.body!!.string())
        }
        assertEquals(0, net.messages("httpRequest").size)

        // Retrofit default client (created inside retrofit2, NOT marked excluded) -> captured (documented gap).
        val retrofitDefaultClient = OkHttpClient()
        net.server.enqueue(MockResponse().setBody("retrofit-default"))
        val retrofitDefaultReq = Request.Builder()
            .url(net.url("/retrofit-default"))
            .tag(Invocation::class.java, Invocation(vendorMethod))
            .build()
        hookedClient(retrofitDefaultClient).newCall(retrofitDefaultReq).execute().use {
            assertEquals("retrofit-default", it.body!!.string())
        }
        assertEquals(1, net.messages("httpRequest").size)
        assertEquals("com.vendor.payments:sdk", net.messages("httpRequest").last()["lib"])

        // Normal app client stays hooked and captured.
        val appClient = OkHttpClient.Builder().build()
        net.server.enqueue(MockResponse().setBody("app-ok"))
        hookedClient(appClient).newCall(Request.Builder().url(net.url("/app-ok")).build()).execute().use {
            assertEquals("app-ok", it.body!!.string())
        }
        assertEquals(2, net.messages("httpRequest").size)

        // Exclusion check runs BEFORE ClientListCache lookup: marking an already-cached client excludes it immediately.
        OkHttpHooks.markExcluded(appClient)
        assertSame(appClient.interceptors, OkHttpHooks.interceptors(appClient, appClient.interceptors))
    }

    @Test
    fun newBuilderPropagationPreservesExclusionFromAppAndReverseStripsCopiedAutoInterceptor() {
        net.session(version = DEVICE_PROTOCOL_V16)
        val auth = Interceptor { chain -> chain.proceed(chain.request()) }

        // Direction 1: excludedClient.newBuilder().build() called from app code stays excluded.
        val excludedBase = OkHttpClient.Builder().addInterceptor(auth).build()
        OkHttpHooks.markExcluded(excludedBase)

        val derivedBuilder = excludedBase.newBuilder()
        OkHttpHooks.onNewBuilder(excludedBase, derivedBuilder)
        val derivedFromExcluded = derivedBuilder.build()
        OkHttpHooks.onBuild(derivedBuilder, derivedFromExcluded)

        assertSame(
            derivedFromExcluded.interceptors,
            OkHttpHooks.interceptors(derivedFromExcluded, derivedFromExcluded.interceptors),
        )
        net.server.enqueue(MockResponse().setBody("derived-excluded"))
        hookedClient(derivedFromExcluded).newCall(Request.Builder().url(net.url("/derived-excluded")).build()).execute().use {
            assertEquals("derived-excluded", it.body!!.string())
        }
        assertEquals(0, net.messages("httpRequest").size)

        // Direction 2 (reverse): appClient.newBuilder().build() called inside an excluded package.
        // OkHttp's newBuilder() copies appClient.interceptors() which includes `auto`; call-site markExcluded
        // marks the derived client, and interceptors() strips the copied `auto` while keeping appClient captured.
        val appClient = OkHttpClient.Builder().addInterceptor(auth).build()
        val appHookedList = OkHttpHooks.interceptors(appClient, appClient.interceptors)
        assertEquals(listOf<Interceptor>(auth, auto), appHookedList)

        val reverseBuilder = OkHttpClient.Builder()
        appHookedList.forEach(reverseBuilder::addInterceptor)
        OkHttpHooks.onNewBuilder(appClient, reverseBuilder) // appClient is NOT excluded, so builder is unmarked
        val derivedInExcludedPkg = reverseBuilder.build()
        OkHttpHooks.onBuild(reverseBuilder, derivedInExcludedPkg)
        OkHttpHooks.markExcluded(derivedInExcludedPkg) // Call-site mark inside excluded package

        val resolvedReverse = OkHttpHooks.interceptors(derivedInExcludedPkg, derivedInExcludedPkg.interceptors)
        assertEquals(listOf<Interceptor>(auth), resolvedReverse)

        net.server.enqueue(MockResponse().setBody("reverse-excluded"))
        hookedClient(derivedInExcludedPkg).newCall(Request.Builder().url(net.url("/reverse-excluded")).build()).execute().use {
            assertEquals("reverse-excluded", it.body!!.string())
        }
        assertEquals(0, net.messages("httpRequest").size)

        // Original appClient still captures normally.
        net.server.enqueue(MockResponse().setBody("app-still-captured"))
        hookedClient(appClient).newCall(Request.Builder().url(net.url("/app-still-captured")).build()).execute().use {
            assertEquals("app-still-captured", it.body!!.string())
        }
        assertEquals(1, net.messages("httpRequest").size)
    }

    @Test
    fun excludedPackageOkHttpSubclassRespectsPrefixBoundaryAndPropagatesAcrossNewBuilder() {
        net.session(version = DEVICE_PROTOCOL_V16)
        ExcludedOkHttpClients.excludedPackagesOverride = setOf("com.vendor.analytics")

        // Subclass inside com.vendor.analytics is excluded without rewriting super().
        val excludedSub = VendorAnalyticsOkHttpClient()
        assertSame(excludedSub.interceptors, OkHttpHooks.interceptors(excludedSub, excludedSub.interceptors))

        // Derived plain OkHttpClient from excludedSub.newBuilder().build() stays excluded too!
        val subBuilder = excludedSub.newBuilder()
        OkHttpHooks.onNewBuilder(excludedSub, subBuilder)
        val derivedFromSub = subBuilder.build()
        OkHttpHooks.onBuild(subBuilder, derivedFromSub)
        assertSame(derivedFromSub.interceptors, OkHttpHooks.interceptors(derivedFromSub, derivedFromSub.interceptors))

        // Prefix boundary: com.vendor.analytics2 is NOT excluded.
        val siblingSub = SiblingAnalyticsOkHttpClient()
        assertEquals(listOf<Interceptor>(auto), OkHttpHooks.interceptors(siblingSub, siblingSub.interceptors))
    }

    @Test
    fun excludedRegistryDoesNotRetainClientsAndHooksContainFailures() {
        val clientRef = markEphemeralClientForGc()
        var collected = false
        for (attempt in 0 until 40) {
            if (clientRef.get() == null) {
                collected = true
                break
            }
            @Suppress("UNUSED_VARIABLE")
            val pressure = ByteArray(1024 * 1024)
            System.gc()
            System.runFinalization()
            Thread.sleep(25)
        }
        assertTrue("ExcludedOkHttpClients must not strongly retain marked OkHttpClient instances", collected)

        // Null safety and failure containment.
        OkHttpHooks.markExcluded(null)
        OkHttpHooks.onNewBuilder(null, null)
        OkHttpHooks.onBuild(null, null)

        val client = OkHttpClient()
        val builder = client.newBuilder()
        ExcludedOkHttpClients.failureForTest = IllegalStateException("simulated exclusion bug")
        OkHttpHooks.markExcluded(client)
        OkHttpHooks.onNewBuilder(client, builder)
        OkHttpHooks.onBuild(builder, client)
        assertFalse(ExcludedOkHttpClients.isMarkedForTest(client))

        // VirtualMachineError must propagate.
        ExcludedOkHttpClients.failureForTest = StackOverflowError("simulated vm error")
        try {
            OkHttpHooks.markExcluded(client)
            fail("Expected VirtualMachineError to propagate from markExcluded")
        } catch (e: StackOverflowError) {
            assertEquals("simulated vm error", e.message)
        } finally {
            ExcludedOkHttpClients.failureForTest = null
        }

        // Verify NetworkExclusions delegates library resolution to shared LibraryLookup.
        LibraryLookup.resolverForTest = { cls ->
            if (cls == "com.vendor.analytics.Test") "com.vendor.analytics:sdk" else null
        }
        assertEquals("com.vendor.analytics:sdk", NetworkExclusions.resolveLibraryForClass("com.vendor.analytics.Test"))
    }

    private fun markEphemeralClientForGc(): WeakReference<OkHttpClient> {
        val client = OkHttpClient.Builder().build()
        OkHttpHooks.markExcluded(client)
        assertTrue(ExcludedOkHttpClients.isMarkedForTest(client))
        return WeakReference(client)
    }
}
