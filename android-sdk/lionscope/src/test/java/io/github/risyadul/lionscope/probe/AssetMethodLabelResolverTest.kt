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
        val labelLen = 500_000
        val rowsNeeded = (AssetMethodLabelResolver.MAX_TOTAL_LABEL_CHARS / labelLen) + 5
        val base = "a".repeat(labelLen - 8)
        val sb = StringBuilder("# lionscope-method-labels v1\n")
        for (i in 1..rowsNeeded) {
            // Distinct labels so member interning does not collapse all rows into one retained string.
            sb.append(i).append('\t').append(base).append(String.format("%08d", i)).append('\t').append('\n')
        }
        val payload = sb.toString().toByteArray(StandardCharsets.UTF_8)
        val warnings = ArrayList<String>()
        val resolver = AssetMethodLabelResolver(
            appPackage = "com.example.shop",
            openStream = { ByteArrayInputStream(payload) },
            onWarning = { warnings.add(it) },
        )
        assertNotNull("Entries within budget should resolve", resolver.resolve(1))
        assertNull("Entries beyond MAX_TOTAL_LABEL_CHARS budget should be capped cleanly", resolver.resolve(rowsNeeded))
        assertTrue("Resolver must report truncated when char budget is exceeded", resolver.isTruncated())
        assertEquals("Expected exactly one truncation warning: $warnings", 1, warnings.size)
        assertTrue("Warning should mention truncation: ${warnings[0]}", warnings[0].contains("Truncated"))
    }

    @Test
    fun parsesCompactV2FormatWithInternedTablesOverloadsDefaultPackageAndCorruptRejection() {
        val v2 = """
            # lionscope-method-labels v2
            L	com.squareup.okhttp3:okhttp
            P	com.example.shop
            P	okhttp3
            C	0	TopLevel	0
            C	1	CatalogVm	0
            C	2	RealCall	1
            M	10	0	boot
            M	20	1	load(I)V
            M	30	1	load(Ljava/lang/String;)V
            M	40	1	refresh
            M	-900	2	execute	c
            M	-500	2	enqueue
        """.trimIndent() + "\n"

        val warnings = ArrayList<String>()
        val resolver = AssetMethodLabelResolver(
            appPackage = "com.example.shop",
            openStream = { ByteArrayInputStream(v2.toByteArray(StandardCharsets.UTF_8)) },
            onWarning = { warnings.add(it) },
        )

        assertEquals(ResolvedMethod("TopLevel.boot", "com.example.shop"), resolver.resolve(10))
        assertEquals(ResolvedMethod("com.example.shop.CatalogVm.load(I)V", "com.example.shop"), resolver.resolve(20))
        assertEquals(ResolvedMethod("com.example.shop.CatalogVm.load(Ljava/lang/String;)V", "com.example.shop"), resolver.resolve(30))
        assertEquals(ResolvedMethod("com.example.shop.CatalogVm.refresh", "com.example.shop"), resolver.resolve(40))
        val ok1 = resolver.resolve(-900)
        val ok2 = resolver.resolve(-500)
        assertEquals(ResolvedMethod("okhttp3.RealCall.execute", "com.squareup.okhttp3:okhttp"), ok1)
        assertEquals(ResolvedMethod("okhttp3.RealCall.enqueue", "com.squareup.okhttp3:okhttp"), ok2)
        assertSame("Expected interned library coordinate across v2 methods", ok1!!.lib, ok2!!.lib)
        assertEquals(6, resolver.entryCount)
        assertFalse(resolver.isTruncated())
        assertTrue("Valid v2 table must not warn: $warnings", warnings.isEmpty())

        // Malformed v2 records degrade cleanly with one warning each.
        val corruptV2Cases = listOf(
            "bad-pkg-idx" to "# lionscope-method-labels v2\nC\t9\tFoo\t0\n",
            "bad-lib-idx" to "# lionscope-method-labels v2\nC\t0\tFoo\t5\n",
            "bad-class-idx" to "# lionscope-method-labels v2\nM\t1\t0\trun\n",
            "empty-member" to "# lionscope-method-labels v2\nC\t0\tFoo\t0\nM\t1\t0\t\n",
            "unknown-flag" to "# lionscope-method-labels v2\nC\t0\tFoo\t0\nM\t1\t0\trun\tx\n",
            "unknown-tag" to "# lionscope-method-labels v2\nZ\tinvalid\n",
        )
        for ((name, payload) in corruptV2Cases) {
            val caseWarnings = ArrayList<String>()
            val corrupt = AssetMethodLabelResolver(
                appPackage = "com.example.shop",
                openStream = { ByteArrayInputStream(payload.toByteArray(StandardCharsets.UTF_8)) },
                onWarning = { caseWarnings.add(it) },
            )
            assertNull("Corrupt v2 case $name must degrade to null", corrupt.resolve(1))
            assertEquals("Corrupt v2 case $name must warn once", 1, caseWarnings.size)
        }
    }

    @Test
    fun dropsCoarseLibraryMethodsBeforeAppAndPreciseMethodsWhenTruncated() {
        // Deliberately place coarse library methods FIRST with the lowest ids so id-order truncation would drop app!
        val v2 = """
            # lionscope-method-labels v2
            L	com.vendor:sdk
            P	com.example.shop
            P	com.vendor.sdk
            C	1	AppScreen	0
            C	2	SdkBoundary	1
            C	2	SdkWorker	1
            M	-300	2	coarseA	c
            M	-200	2	coarseB	c
            M	-100	2	coarseC	c
            M	100	1	preciseBoundaryA
            M	200	1	preciseBoundaryB
            M	300	0	appMethodA
            M	400	0	appMethodB
        """.trimIndent() + "\n"

        // Cap at 5 entries: all 2 app + 2 precise library + 1 coarse library fit; 2 coarse library methods drop.
        val warnings = ArrayList<String>()
        val resolver = AssetMethodLabelResolver(
            appPackage = "com.example.shop",
            openStream = { ByteArrayInputStream(v2.toByteArray(StandardCharsets.UTF_8)) },
            onWarning = { warnings.add(it) },
            maxEntries = 5,
        )

        assertEquals(ResolvedMethod("com.example.shop.AppScreen.appMethodA", "com.example.shop"), resolver.resolve(300))
        assertEquals(ResolvedMethod("com.example.shop.AppScreen.appMethodB", "com.example.shop"), resolver.resolve(400))
        assertEquals(ResolvedMethod("com.vendor.sdk.SdkBoundary.preciseBoundaryA", "com.vendor:sdk"), resolver.resolve(100))
        assertEquals(ResolvedMethod("com.vendor.sdk.SdkBoundary.preciseBoundaryB", "com.vendor:sdk"), resolver.resolve(200))
        assertEquals(5, resolver.entryCount)
        assertTrue("Expected resolver.isTruncated() to be true", resolver.isTruncated())
        assertEquals("Expected exactly one truncation warning: $warnings", 1, warnings.size)
        val remainingCoarse = listOf(-300, -200, -100).count { resolver.resolve(it) != null }
        assertEquals("Only 1 coarse library method should remain when capped at 5", 1, remainingCoarse)

        // Even tighter cap (3 entries): both app methods + 1 precise library survive; all 3 coarse library methods drop.
        val tightWarnings = ArrayList<String>()
        val tight = AssetMethodLabelResolver(
            appPackage = "com.example.shop",
            openStream = { ByteArrayInputStream(v2.toByteArray(StandardCharsets.UTF_8)) },
            onWarning = { tightWarnings.add(it) },
            maxEntries = 3,
        )
        assertNotNull("App method A must survive tight cap", tight.resolve(300))
        assertNotNull("App method B must survive tight cap", tight.resolve(400))
        assertNull("Coarse method -300 must be dropped first", tight.resolve(-300))
        assertNull("Coarse method -200 must be dropped first", tight.resolve(-200))
        assertNull("Coarse method -100 must be dropped first", tight.resolve(-100))
        val survivingPrecise = listOf(100, 200).count { tight.resolve(it) != null }
        assertEquals("Exactly 1 precise library method should survive cap=3", 1, survivingPrecise)
        assertTrue(tight.isTruncated())
        assertEquals(1, tightWarnings.size)

        // Tight char budget also evicts coarse library methods before app methods.
        val charWarnings = ArrayList<String>()
        val charCapped = AssetMethodLabelResolver(
            appPackage = "com.example.shop",
            openStream = { ByteArrayInputStream(v2.toByteArray(StandardCharsets.UTF_8)) },
            onWarning = { charWarnings.add(it) },
            // App pkg (16) + AppScreen (9) + appMethodA (10) + appMethodB (10) = 45 chars;
            // tight budget 50 lets both app methods survive while evicting coarse/precise library methods.
            maxTotalLabelChars = 50L,
        )
        assertNotNull("App method A must survive char cap over coarse methods", charCapped.resolve(300))
        assertNotNull("App method B must survive char cap over coarse methods", charCapped.resolve(400))
        assertNull("Coarse method -300 must be evicted under tight char cap", charCapped.resolve(-300))
        assertNull("Coarse method -200 must be evicted under tight char cap", charCapped.resolve(-200))
        assertNull("Coarse method -100 must be evicted under tight char cap", charCapped.resolve(-100))
        assertTrue("Retained chars (${charCapped.retainedLabelChars}) must never exceed budget", charCapped.retainedLabelChars <= 50L)
        assertTrue(charCapped.isTruncated())
        assertEquals(1, charWarnings.size)
    }

    @Test
    fun charBudgetEvictionHonorsPriorityAcrossAuxOrderSharedMembersAndZeroOvershoot() {
        // 1. Coarse library class sorts alphabetically BEFORE app class in C table, and coarse aux alone exceeds cap.
        val auxOrderV2 = """
            # lionscope-method-labels v2
            L	androidx.vendor:huge-coarse-sdk
            P	androidx.vendor.coarse.pkg
            P	z.app
            C	1	AlphaCoarseWorker	1
            C	2	ZApp	0
            M	1	0	coarseRun	c
            M	2	1	appRun
        """.trimIndent() + "\n"
        val auxWarnings = ArrayList<String>()
        val auxResolver = AssetMethodLabelResolver(
            appPackage = "z.app",
            openStream = { ByteArrayInputStream(auxOrderV2.toByteArray(StandardCharsets.UTF_8)) },
            onWarning = { auxWarnings.add(it) },
            maxTotalLabelChars = 25L,
        )
        assertNull("Coarse method exceeding budget must not load", auxResolver.resolve(1))
        assertEquals(ResolvedMethod("z.app.ZApp.appRun", "z.app"), auxResolver.resolve(2))
        assertEquals(15L, auxResolver.retainedLabelChars) // z.app (5) + ZApp (4) + appRun (6)
        assertTrue(auxResolver.isTruncated())
        assertEquals(1, auxWarnings.size)

        // 2. Shared member across 2 coarse slots: evicting both frees the shared member + class/pkg/lib for app.
        val sharedCoarseV2 = """
            # lionscope-method-labels v2
            L	com.v:sdk
            P	com.v.c
            P	com.a
            C	1	CoarseCls	1
            C	2	AppCls	0
            M	1	0	sharedCoarseMemberName	c
            M	2	0	sharedCoarseMemberName	c
            M	3	1	appOnlyMemberName
        """.trimIndent() + "\n"
        // Coarse total: lib(9)+pkg(7)+cls(9)+member(22) = 47. App total: pkg(5)+cls(6)+member(17) = 28.
        val multiEvict = AssetMethodLabelResolver(
            appPackage = "com.a",
            openStream = { ByteArrayInputStream(sharedCoarseV2.toByteArray(StandardCharsets.UTF_8)) },
            onWarning = {},
            maxTotalLabelChars = 50L,
        )
        assertNull("Coarse slot 1 must be evicted to release shared member", multiEvict.resolve(1))
        assertNull("Coarse slot 2 must be evicted to release shared member", multiEvict.resolve(2))
        assertEquals(ResolvedMethod("com.a.AppCls.appOnlyMemberName", "com.a"), multiEvict.resolve(3))
        assertEquals(28L, multiEvict.retainedLabelChars)
        assertTrue(multiEvict.isTruncated())

        // 3. Oversized incoming entry sharing the same member name as a coarse slot is rejected by the
        //    single-entry oversize guard (62 > 55) before eviction, keeping coarse untouched without overshoot.
        val overshootV2 = """
            # lionscope-method-labels v2
            L	c:s
            P	c
            P	com.example.longapppackage
            C	1	C	1
            C	2	LongAppClassName	0
            M	1	0	commonLongMethodName	c
            M	2	1	commonLongMethodName
        """.trimIndent() + "\n"
        // Coarse total: lib(3)+pkg(1)+cls(1)+member(20) = 25.
        // App alone needs pkg(26)+cls(16)+member(20) = 62 > 55, so the oversize guard rejects it without evicting coarse.
        val noOvershoot = AssetMethodLabelResolver(
            appPackage = "com.example.longapppackage",
            openStream = { ByteArrayInputStream(overshootV2.toByteArray(StandardCharsets.UTF_8)) },
            onWarning = {},
            maxTotalLabelChars = 55L,
        )
        assertEquals(ResolvedMethod("c.C.commonLongMethodName", "c:s"), noOvershoot.resolve(1))
        assertNull("Oversized app entry must be rejected without evicting coarse or overshooting budget", noOvershoot.resolve(2))
        assertEquals(25L, noOvershoot.retainedLabelChars)
        assertTrue(noOvershoot.retainedLabelChars <= 55L)
        assertTrue(noOvershoot.isTruncated())
    }

    @Test
    fun failedDryRunEvictsNothingWhenIncomingFitsAloneButNotWithExistingAppEntries() {
        // Incoming app entry fits on its own (pkg(1)+Other(5)+appTwoLongName(14) = 20 <= 25), so it reaches
        // tryEvictFor, but still cannot fit alongside appOne (10 chars) even after evicting the coarse entry (7 chars).
        val v2 = """
            # lionscope-method-labels v2
            L	l:x
            P	p
            P	a
            C	1	C	1
            C	2	Big	0
            C	2	Other	0
            M	1	1	appOne
            M	2	0	co	c
            M	3	2	appTwoLongName
        """.trimIndent() + "\n"
        val resolver = AssetMethodLabelResolver(
            appPackage = "a",
            openStream = { ByteArrayInputStream(v2.toByteArray(StandardCharsets.UTF_8)) },
            onWarning = {},
            maxTotalLabelChars = 25L,
        )
        assertNotNull(resolver.resolve(1))
        assertNotNull("Coarse entry must survive a failed dry run", resolver.resolve(2))
        assertNull(resolver.resolve(3))
        assertEquals(17L, resolver.retainedLabelChars)
        assertTrue(resolver.isTruncated())
    }

    @Test
    fun sharedMemberRequiresEvictingBothCoarseSlotsWithoutBudgetOvershoot() {
        // Two coarse slots share "shared": evicting only the second slot frees BBBBBBBBBB (10) but not "shared" (6),
        // leaving 22 chars (> 21) if appmember were inserted; both coarse slots must be evicted to stay within 21.
        val v2 = """
            # lionscope-method-labels v2
            L	l:x
            P	p
            P	a
            C	1	A	1
            C	1	BBBBBBBBBB	1
            C	2	Z	0
            M	1	0	shared	c
            M	2	1	shared	c
            M	3	2	appmember
        """.trimIndent() + "\n"
        val resolver = AssetMethodLabelResolver(
            appPackage = "a",
            openStream = { ByteArrayInputStream(v2.toByteArray(StandardCharsets.UTF_8)) },
            onWarning = {},
            maxTotalLabelChars = 21L,
        )
        assertNotNull(resolver.resolve(3))
        assertNull("First coarse sharer must be evicted to free shared member", resolver.resolve(1))
        assertNull("Second coarse sharer must be evicted to free shared member", resolver.resolve(2))
        assertEquals(11L, resolver.retainedLabelChars)
        assertTrue(resolver.isTruncated())
    }

    @Test
    fun loadsSynthetic250kMethodTableFullyAndResolvesEndOfIdOrder() {
        val totalMethods = AssetMethodLabelResolver.MAX_ENTRIES
        val numLibs = 50
        val numPackages = 2_500
        val numClasses = 25_000 // 10 methods per class

        val sb = StringBuilder(totalMethods * 32)
        sb.append("# lionscope-method-labels v2\n")
        var expectedRetainedChars = 0L
        for (l in 1..numLibs) {
            val lib = "com.vendor.sdk$l:runtime-core"
            expectedRetainedChars += lib.length
            sb.append("L\t").append(lib).append('\n')
        }
        for (p in 1..numPackages) {
            val pkg = "com.example.synthetic.module${p % 250}.subpkg$p"
            expectedRetainedChars += pkg.length
            sb.append("P\t").append(pkg).append('\n')
        }
        for (c in 0 until numClasses) {
            val pkgIdx = (c % numPackages) + 1
            val libIdx = if (c % 10 == 0) 0 else ((c - c / 10) % numLibs) + 1
            val simpleClass = "ServiceComponent$c"
            expectedRetainedChars += simpleClass.length
            sb.append("C\t").append(pkgIdx).append('\t').append(simpleClass).append('\t').append(libIdx).append('\n')
        }
        val uniqueMembers = listOf(
            "overloaded(I)V",
            "overloaded(Ljava/lang/String;)Ljava/lang/String;",
            "executeOperation2",
            "executeOperation3",
            "executeOperation4",
            "executeOperation5",
            "executeOperation6",
            "executeOperation7",
            "executeOperation8",
            "executeOperation9",
        )
        for (m in uniqueMembers) {
            expectedRetainedChars += m.length
        }

        // Write app rows first, then precise library, then coarse library (matching plugin v2 priority order).
        val idFor = { index: Int -> -1_000_000_000 + index * 8_000 }
        val writeMethod = { index: Int ->
            val clsIdx = index / 10
            val m = index % 10
            val libIdx = if (clsIdx % 10 == 0) 0 else (clsIdx % numLibs) + 1
            sb.append("M\t").append(idFor(index)).append('\t').append(clsIdx).append('\t').append(uniqueMembers[m])
            if (libIdx != 0 && m >= 2) {
                sb.append("\tc")
            }
            sb.append('\n')
        }
        // Tier 0: app
        for (i in 0 until totalMethods) {
            if ((i / 10) % 10 == 0) writeMethod(i)
        }
        // Tier 1: precise library
        for (i in 0 until totalMethods) {
            if ((i / 10) % 10 != 0 && (i % 10) < 2) writeMethod(i)
        }
        // Tier 2: coarse library
        for (i in 0 until totalMethods) {
            if ((i / 10) % 10 != 0 && (i % 10) >= 2) writeMethod(i)
        }

        val payload = sb.toString().toByteArray(StandardCharsets.UTF_8)
        val warnings = ArrayList<String>()
        val resolver = AssetMethodLabelResolver(
            appPackage = "com.example.synthetic",
            openStream = { ByteArrayInputStream(payload) },
            onWarning = { warnings.add(it) },
        )

        // Resolve ids across start, middle, and the very end of the 32-bit id order.
        val sampleIndices = listOf(0, 1, 125_000, 200_000, totalMethods - 3, totalMethods - 2, totalMethods - 1)
        for (idx in sampleIndices) {
            val resolved = resolver.resolve(idFor(idx))
            assertNotNull("Expected index $idx (id=${idFor(idx)}) to resolve", resolved)
        }
        assertEquals("All 250k methods must load without truncation", totalMethods, resolver.entryCount)
        assertFalse("250k table must not be marked truncated", resolver.isTruncated())
        assertTrue("250k table must not warn about truncation: $warnings", warnings.isEmpty())
        assertEquals(
            "Retained label chars must equal exact interned L+P+C+unique-member total",
            expectedRetainedChars,
            resolver.retainedLabelChars,
        )

        // Verify overloads at the end of the table are distinguished.
        val lastClassBase = totalMethods - 10
        assertTrue(resolver.resolve(idFor(lastClassBase))!!.label.endsWith(".overloaded(I)V"))
        assertTrue(resolver.resolve(idFor(lastClassBase + 1))!!.label.endsWith(".overloaded(Ljava/lang/String;)Ljava/lang/String;"))
        assertTrue(resolver.resolve(idFor(lastClassBase + 9))!!.label.endsWith(".executeOperation9"))
    }

    @Test
    fun loads250kTableExceedingLegacy16MCharCapWithoutTruncation() {
        val totalMethods = AssetMethodLabelResolver.MAX_ENTRIES
        val numClasses = 2_500
        val memberSuffix = "(Landroid/content/Context;Ljava/lang/String;Ljava/util/Map;)Ljava/lang/Object;"
        // 250,000 unique ~86-char overloaded members -> ~21.5M unique retained chars (> 16 MiB legacy cap, < 32 MiB cap).
        val sb = StringBuilder(totalMethods * 96)
        sb.append("# lionscope-method-labels v2\n")
        sb.append("L\tcom.vendor:heavy-sdk\n")
        sb.append("P\tcom.vendor.heavy\n")
        for (c in 0 until numClasses) {
            sb.append("C\t1\tHeavyClass").append(c).append('\t').append(if (c % 10 == 0) 0 else 1).append('\n')
        }
        val idFor = { i: Int -> -1_000_000_000 + i * 8_000 }
        for (i in 0 until totalMethods) {
            sb.append("M\t").append(idFor(i)).append('\t').append(i % numClasses)
                .append("\thandle").append(i).append(memberSuffix).append('\n')
        }

        val payload = sb.toString().toByteArray(StandardCharsets.UTF_8)
        val warnings = ArrayList<String>()
        val resolver = AssetMethodLabelResolver(
            appPackage = "com.example.synthetic",
            openStream = { ByteArrayInputStream(payload) },
            onWarning = { warnings.add(it) },
        )

        val lastId = idFor(totalMethods - 1)
        assertNotNull("End-of-table id must resolve when unique retained chars exceed 16 MiB", resolver.resolve(lastId))
        assertEquals(totalMethods, resolver.entryCount)
        assertFalse("250k table exceeding 16 MiB must not truncate under 32 MiB cap", resolver.isTruncated())
        assertTrue("Expected no truncation warnings: $warnings", warnings.isEmpty())
        assertTrue(
            "Expected unique retained chars (${resolver.retainedLabelChars}) > 16 MiB",
            resolver.retainedLabelChars > 16L * 1024L * 1024L,
        )
    }

    @Test
    fun timelineRecorderHotPackageReportFlagsTruncatedLabelTable() {
        val v2 = """
            # lionscope-method-labels v2
            L	com.vendor:sdk
            P	com.example.shop
            P	com.vendor.sdk
            C	1	HomeVm	0
            C	2	SdkWorker	1
            M	100	0	load
            M	200	1	work	c
        """.trimIndent() + "\n"

        val warnings = ArrayList<String>()
        val truncatedResolver = AssetMethodLabelResolver(
            appPackage = "com.example.shop",
            openStream = { ByteArrayInputStream(v2.toByteArray(StandardCharsets.UTF_8)) },
            onWarning = { warnings.add(it) },
            maxEntries = 1,
        )

        val reports = ArrayList<HotPackageReport>()
        var mono = 1_000_000_000L
        val recorder = TimelineRecorder(
            nanoTime = { mono },
            wallClock = { 1_792_516_397_000L },
            apiLevel = 36,
            readBuildInfoMainProcess = { "com.example.shop" },
            readApi28ProcessName = { "com.example.shop" },
            tableBits = 6,
            ringCapacity = 32,
            calibrator = { CalibrationResult(coarseNsPerCall = 4.0, nanoNsPerCall = 4.0) },
            runSenderThread = false,
            isMainThread = { true },
            currentTid = { 1 },
            onHotPackageReport = { reports.add(it) },
        )
        recorder.labelResolver = truncatedResolver
        recorder.bootstrap()

        val link = FakeLink()
        recorder.attach(link)
        link.welcome(true, version = DEVICE_PROTOCOL_V16, inspectOnly = false, proven = true)
        recorder.onScreenTransition(
            ts = 1_792_516_397_100L,
            screen = ScreenRef("home", "com.example.shop.HomeActivity", ScreenKind.ACTIVITY),
            visit = 1,
            monoNs = mono,
        )
        recorder.methodTable()!!.record(100, 1_000_000L)
        recorder.methodTable()!!.record(200, 2_000_000L)
        mono += 20_000_000L
        recorder.pumpOnce()
        link.welcome(false)
        recorder.pumpOnce()

        assertEquals(1, reports.size)
        val report = reports[0]
        assertTrue("Hot-package report must flag labelTableTruncated", report.labelTableTruncated)
        assertEquals(1L, report.unresolvedCalls)
        val header = report.formatLines().first()
        assertTrue("Expected unresolved=1 in header: $header", header.contains("unresolved=1"))
        assertTrue("Expected labelTable=truncated in header: $header", header.contains("labelTable=truncated"))
        assertEquals(1, warnings.size)
    }
}
