package io.github.risyadul.lionscope.probe

import android.app.Application
import android.content.Context
import android.content.ContextWrapper
import android.content.pm.ApplicationInfo
import io.github.risyadul.lionscope.DEVICE_PROTOCOL_V16
import io.github.risyadul.lionscope.FakeLink
import io.github.risyadul.lionscope.LionscopeRuntime
import io.github.risyadul.lionscope.ScreenKind
import io.github.risyadul.lionscope.ScreenRef
import io.github.risyadul.lionscope.TestJson
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.ByteArrayInputStream
import java.io.FileNotFoundException
import java.nio.charset.StandardCharsets
import java.util.concurrent.atomic.AtomicInteger

class AssetMethodLabelResolverTest {

    @Test
    fun loadsLazilyOnFirstResolveAndResolvesAppLibraryNegativeAndCollidingIds() {
        val opens = AtomicInteger(0)
        val tsv = """
            # lionscope-method-labels v1
            -2147483648	com.example.shop.MinHash.run()V	
            -42	okhttp3.RealCall.execute()Lokhttp3/Response;	com.squareup.okhttp3:okhttp
            42	com.example.shop.Alpha.work()V	
            42	com.example.shop.Beta.work()V	
            100	okhttp3.OkHttpClient.newCall()V	com.squareup.okhttp3:okhttp
            2147483647	com.example.shop.MaxHash.run()V	
        """.trimIndent() + "\n"
        val tsvBytes = tsv.toByteArray(StandardCharsets.UTF_8)

        val resolver = AssetMethodLabelResolver(
            appPackage = "com.example.shop",
            openStream = {
                opens.incrementAndGet()
                ByteArrayInputStream(tsvBytes)
            },
        )

        // Zero I/O on construction.
        assertFalse(resolver.isLoaded)
        assertEquals(0, opens.get())

        val minEntry = resolver.resolve(Int.MIN_VALUE)
        assertTrue(resolver.isLoaded)
        assertEquals(1, opens.get())
        assertEquals(ResolvedMethod("com.example.shop.MinHash.run()V", "com.example.shop"), minEntry)

        val ok1 = resolver.resolve(-42)
        val ok2 = resolver.resolve(100)
        assertEquals(ResolvedMethod("okhttp3.RealCall.execute()Lokhttp3/Response;", "com.squareup.okhttp3:okhttp"), ok1)
        assertEquals(ResolvedMethod("okhttp3.OkHttpClient.newCall()V", "com.squareup.okhttp3:okhttp"), ok2)
        assertSame("Expected interned library coordinate string", ok1!!.lib, ok2!!.lib)

        // Collision keeps the first deterministic row.
        assertEquals(ResolvedMethod("com.example.shop.Alpha.work()V", "com.example.shop"), resolver.resolve(42))
        assertEquals(ResolvedMethod("com.example.shop.MaxHash.run()V", "com.example.shop"), resolver.resolve(Int.MAX_VALUE))

        // Absent id returns null and does not re-open stream.
        assertNull(resolver.resolve(999_999))
        assertEquals(1, opens.get())
    }

    @Test
    fun handlesPlainUtf8TsvAssetStreamDirectly() {
        val tsv = """
            # lionscope-method-labels v1
            -5	com.example.lib.Api.fetch()V	com.example:api
            77	com.example.shop.CartVm.checkout()V	
        """.trimIndent() + "\n"

        val resolver = AssetMethodLabelResolver(
            appPackage = "com.example.shop",
            openStream = { ByteArrayInputStream(tsv.toByteArray(StandardCharsets.UTF_8)) },
        )

        assertEquals(ResolvedMethod("com.example.lib.Api.fetch()V", "com.example:api"), resolver.resolve(-5))
        assertEquals(ResolvedMethod("com.example.shop.CartVm.checkout()V", "com.example.shop"), resolver.resolve(77))
        assertNull(resolver.resolve(999))
    }

    @Test
    fun handlesUnsortedInputAndBlankAppPackageFallback() {
        val tsv = """
            # lionscope-method-labels v1
            50	com.example.app.Zeta.run()V	
            -10	com.example.lib.Lib.call()V	com.example:lib
            50	com.example.app.Alpha.run()V	
            1	com.example.app.One.run()V	
        """.trimIndent() + "\n"

        val resolver = AssetMethodLabelResolver(
            appPackage = "  ",
            openStream = { ByteArrayInputStream(tsv.toByteArray(StandardCharsets.UTF_8)) },
        )

        assertEquals(ResolvedMethod("com.example.lib.Lib.call()V", "com.example:lib"), resolver.resolve(-10))
        assertEquals(ResolvedMethod("com.example.app.One.run()V", "app"), resolver.resolve(1))
        assertEquals(ResolvedMethod("com.example.app.Alpha.run()V", "app"), resolver.resolve(50))
    }

    @Test
    fun missingAssetStaysQuietAndPreservesAdrFallback() {
        val warnings = ArrayList<String>()
        val opens = AtomicInteger(0)
        val resolver = AssetMethodLabelResolver(
            appPackage = "com.example.shop",
            openStream = {
                opens.incrementAndGet()
                throw FileNotFoundException("lionscope/method-labels.tsv")
            },
            onWarning = { warnings.add(it) },
        )

        assertNull(resolver.resolve(1234))
        assertNull(resolver.resolve(-5678))
        assertEquals(1, opens.get())
        assertTrue("Missing asset should not spam warnings: $warnings", warnings.isEmpty())
    }

    @Test
    fun corruptAssetDegradesCleanlyToAdrFallbackWithoutRetrying() {
        val cases = listOf(
            "garbage-bytes" to "not a valid tsv".toByteArray(StandardCharsets.UTF_8),
            "wrong-header" to "# wrong-header v99\n1\tcom.example.A.f()V\t\n".toByteArray(StandardCharsets.UTF_8),
            "missing-tab" to "# lionscope-method-labels v1\n12345\n".toByteArray(StandardCharsets.UTF_8),
            "bad-id" to "# lionscope-method-labels v1\nnotAnInt\tcom.example.A.f()V\t\n".toByteArray(StandardCharsets.UTF_8),
            "empty-label" to "# lionscope-method-labels v1\n1\t\tcom.example:lib\n".toByteArray(StandardCharsets.UTF_8),
            "empty-payload" to ByteArray(0),
        )

        for ((name, payload) in cases) {
            val warnings = ArrayList<String>()
            val opens = AtomicInteger(0)
            val resolver = AssetMethodLabelResolver(
                appPackage = "com.example.shop",
                openStream = {
                    opens.incrementAndGet()
                    ByteArrayInputStream(payload)
                },
                onWarning = { warnings.add(it) },
            )

            assertNull("Case $name should degrade to null", resolver.resolve(1))
            assertNull("Case $name second call should stay null", resolver.resolve(1))
            assertEquals("Case $name should not retry after failure", 1, opens.get())
            assertEquals("Case $name should log once", 1, warnings.size)
        }
    }

    @Test
    fun timelineRecorderResolvesOnSenderThreadAndFallsBackOnUnknownOrCorruptAsset() {
        val tsv = """
            # lionscope-method-labels v1
            -900	okhttp3.RealCall.execute()V	com.squareup.okhttp3:okhttp
            700	com.example.shop.HomeVm.load()V	
        """.trimIndent() + "\n"
        val tsvBytes = tsv.toByteArray(StandardCharsets.UTF_8)
        val opens = AtomicInteger(0)

        val assetResolver = AssetMethodLabelResolver(
            appPackage = "com.example.shop",
            openStream = {
                opens.incrementAndGet()
                ByteArrayInputStream(tsvBytes)
            },
        )

        var mono = 5_000_000_000L
        val recorder = TimelineRecorder(
            nanoTime = { mono },
            wallClock = { 1_792_516_397_000L },
            apiLevel = 36,
            readBuildInfoMainProcess = { "com.example.shop" },
            readApi28ProcessName = { "com.example.shop" },
            tableBits = 6,
            ringCapacity = 32,
            calibrator = { CalibrationResult(coarseNsPerCall = 4.5, nanoNsPerCall = 4.5) },
            runSenderThread = false,
            isMainThread = { true },
            currentTid = { 1 },
        )
        recorder.labelResolver = assetResolver
        recorder.bootstrap()

        val link = FakeLink()
        recorder.attach(link)
        link.welcome(true, version = DEVICE_PROTOCOL_V16, inspectOnly = false, proven = true)

        val home = ScreenRef("home", "com.example.shop.HomeActivity", ScreenKind.ACTIVITY)
        val detail = ScreenRef("detail", "com.example.shop.DetailActivity", ScreenKind.ACTIVITY)
        recorder.onScreenTransition(ts = 1_792_516_397_100L, screen = home, visit = 1, monoNs = mono)

        // Probe recording never opens the asset.
        recorder.methodTable()!!.record(700, 5_000_000L)
        recorder.spanRing()!!.recordMethodSpan(700, mono, 5_000_000L)
        recorder.methodTable()!!.record(-900, 18_000_000L)
        recorder.spanRing()!!.recordMethodSpan(-900, mono + 1_000_000L, 18_000_000L)
        recorder.methodTable()!!.record(-12345, 7_000_000L)
        recorder.spanRing()!!.recordMethodSpan(-12345, mono + 2_000_000L, 7_000_000L)
        assertEquals("Asset must remain unloaded before sender pumpOnce()", 0, opens.get())

        mono += 30_000_000L
        recorder.onScreenTransition(ts = 1_792_516_397_130L, screen = detail, visit = 2, monoNs = mono)
        recorder.pumpOnce()
        assertEquals("Asset must load exactly once on sender pumpOnce()", 1, opens.get())

        val spansMsg = link.v16Lines
            .map { TestJson.parse(it) as Map<*, *> }
            .firstOrNull { it["type"] == "spans" }
        assertNotNull("Expected spans message", spansMsg)
        @Suppress("UNCHECKED_CAST")
        val spans = spansMsg!!["spans"] as List<Map<String, Any?>>
        val spanByName = spans.associateBy { it["name"] as String }
        assertEquals("com.example.shop", spanByName["com.example.shop.HomeVm.load()V"]!!["lib"])
        assertEquals("com.squareup.okhttp3:okhttp", spanByName["okhttp3.RealCall.execute()V"]!!["lib"])
        assertTrue("Unknown id span must use #<signed-int>", spanByName.containsKey("#-12345"))
        assertNull("Unknown id span must omit lib", spanByName["#-12345"]!!["lib"])

        val statsMsg = link.v16Lines
            .map { TestJson.parse(it) as Map<*, *> }
            .firstOrNull { it["type"] == "methodStats" }
        assertNotNull("Expected methodStats message", statsMsg)
        @Suppress("UNCHECKED_CAST")
        val rows = statsMsg!!["rows"] as List<Map<String, Any?>>
        val rowByMethod = rows.associateBy { it["method"] as String }
        assertEquals("com.example.shop", rowByMethod["com.example.shop.HomeVm.load()V"]!!["lib"])
        assertEquals("com.squareup.okhttp3:okhttp", rowByMethod["okhttp3.RealCall.execute()V"]!!["lib"])
        assertEquals(MethodLabelResolver.UNKNOWN_LIBRARY, rowByMethod["#-12345"]!!["lib"])

        // Corrupt asset produces the exact same ADR fallback on a fresh visit.
        recorder.labelResolver = AssetMethodLabelResolver(
            appPackage = "com.example.shop",
            openStream = { ByteArrayInputStream("corrupt".toByteArray(StandardCharsets.UTF_8)) },
            onWarning = {},
        )
        recorder.methodTable()!!.record(700, 6_000_000L)
        recorder.spanRing()!!.recordMethodSpan(700, mono + 5_000_000L, 6_000_000L)
        mono += 40_000_000L
        recorder.onScreenTransition(ts = 1_792_516_397_170L, screen = null, visit = null, monoNs = mono)
        recorder.pumpOnce()

        val lastStats = link.v16Lines
            .map { TestJson.parse(it) as Map<*, *> }
            .last { it["type"] == "methodStats" }
        @Suppress("UNCHECKED_CAST")
        val fallbackRows = lastStats["rows"] as List<Map<String, Any?>>
        val fallbackRow = fallbackRows.first { it["method"] == "#700" }
        assertEquals(MethodLabelResolver.UNKNOWN_LIBRARY, fallbackRow["lib"])
    }

    @Test
    fun lionscopeRuntimeInstallsAssetResolverOnlyWhenUnset() {
        val fakeContext = object : ContextWrapper(null) {
            override fun getApplicationContext(): Context = this
            override fun getPackageName(): String = "com.example.shop"
        }
        val recorder = TimelineRecorder(
            runSenderThread = false,
            tableBits = 4,
            ringCapacity = 8,
        )
        assertNull(recorder.labelResolver)

        // When unset, LionscopeRuntime installs a lazy AssetMethodLabelResolver with zero I/O.
        LionscopeRuntime.installDefaultLabelResolverIfUnset(fakeContext, recorder)
        val installed = recorder.labelResolver
        assertTrue("Expected AssetMethodLabelResolver when unset", installed is AssetMethodLabelResolver)
        assertFalse("Resolver must stay lazy on install", (installed as AssetMethodLabelResolver).isLoaded)

        // When a host or test resolver is already set, LionscopeRuntime must NOT overwrite it.
        val customResolver = MethodLabelResolver { ResolvedMethod("custom.Method.run()V", "com.example.shop") }
        recorder.labelResolver = customResolver
        LionscopeRuntime.installDefaultLabelResolverIfUnset(fakeContext, recorder)
        assertSame("Existing labelResolver must not be overwritten", customResolver, recorder.labelResolver)
    }

    @Test
    fun lionscopeRuntimeInstallCallSitePreservesExistingSharedLabelResolver() {
        val fakeApp = object : Application() {
            override fun getApplicationContext(): Context = this
            override fun getApplicationInfo() = ApplicationInfo().apply { flags = ApplicationInfo.FLAG_DEBUGGABLE }
            override fun getPackageName(): String = "com.example.shop"
        }
        val previousResolver = TimelineRecorder.shared.labelResolver
        try {
            LionscopeRuntime.resetForTesting()
            TimelineRecorder.shared.labelResolver = null
            LionscopeRuntime.install(app = fakeApp, startLink = {})
            val installed = TimelineRecorder.shared.labelResolver
            assertTrue("Expected install() to wire AssetMethodLabelResolver when unset", installed is AssetMethodLabelResolver)
            assertFalse("Wired resolver must stay lazy on install()", (installed as AssetMethodLabelResolver).isLoaded)

            LionscopeRuntime.resetForTesting()
            val customResolver = MethodLabelResolver { ResolvedMethod("custom.Shared.run()V", "com.example.shop") }
            TimelineRecorder.shared.labelResolver = customResolver
            LionscopeRuntime.install(app = fakeApp, startLink = {})
            assertSame(
                "LionscopeRuntime.install() call site must not overwrite an existing TimelineRecorder.shared.labelResolver",
                customResolver,
                TimelineRecorder.shared.labelResolver,
            )
        } finally {
            TimelineRecorder.shared.labelResolver = previousResolver
            LionscopeRuntime.resetForTesting()
        }
    }

    @Test
    fun stopsLoadingCleanlyAndWarnsOnceWhenLabelCharBudgetIsExceeded() {
        val giantLabel = "a".repeat(500_000)
        val sb = StringBuilder("# lionscope-method-labels v1\n")
        for (i in 1..40) {
            sb.append(i).append('\t').append(giantLabel).append('\t').append('\n')
        }
        val payload = sb.toString().toByteArray(StandardCharsets.UTF_8)
        val warnings = ArrayList<String>()
        val resolver = AssetMethodLabelResolver(
            appPackage = "com.example.shop",
            openStream = { ByteArrayInputStream(payload) },
            onWarning = { warnings.add(it) },
        )
        assertNotNull("Entries within budget should resolve", resolver.resolve(1))
        assertNull("Entries beyond MAX_TOTAL_LABEL_CHARS budget should be capped cleanly", resolver.resolve(40))
        assertEquals("Expected exactly one truncation warning: $warnings", 1, warnings.size)
        assertTrue("Warning should mention truncation: ${warnings[0]}", warnings[0].contains("Truncated"))
    }
}
