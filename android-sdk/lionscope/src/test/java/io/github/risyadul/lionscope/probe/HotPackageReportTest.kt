package io.github.risyadul.lionscope.probe

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class HotPackageReportTest {

    @Test
    fun extractsNormalizedPackageBucketsMatchingPluginAndSpikeConvention() {
        assertEquals(
            "com.contentsquare.core",
            HotPackageReport.extractPackageBucket("com.contentsquare.core.statemanager.SdkState.getMode()I"),
        )
        assertEquals(
            "com.contentsquare.core",
            HotPackageReport.extractPackageBucket("com.contentsquare.core.Foo\$Bar.<init>(I)V"),
        )
        assertEquals(
            "okhttp3.internal",
            HotPackageReport.extractPackageBucket("okhttp3.internal.http.BridgeInterceptor.intercept()V"),
        )
        assertEquals(
            "androidx.work.impl",
            HotPackageReport.extractPackageBucket("androidx.work.impl.WorkManagerInitializer.create(Landroid/content/Context;)Ljava/lang/Object;"),
        )
        assertEquals(
            "io.github.risyadul",
            HotPackageReport.extractPackageBucket("io.github.risyadul.lionscope.sample.MainActivity.onCreate()V"),
        )
        assertEquals(
            "com.google.android.material",
            HotPackageReport.extractPackageBucket("com.google.android.material.shape.MaterialShapeDrawable.draw()V"),
        )
        assertEquals(
            "com.vendor",
            HotPackageReport.extractPackageBucket("com.vendor.Sdk.init()V"),
        )
        assertEquals(
            HotPackageReport.DEFAULT_PACKAGE_BUCKET,
            HotPackageReport.extractPackageBucket("TopLevel.run()V"),
        )
        // Compact v2 labels without parameter descriptors also extract the exact same package bucket.
        assertEquals(
            "com.contentsquare.core",
            HotPackageReport.extractPackageBucket("com.contentsquare.core.statemanager.SdkState.getMode"),
        )
        assertEquals(
            "okhttp3.internal",
            HotPackageReport.extractPackageBucket("okhttp3.internal.http.BridgeInterceptor.intercept"),
        )
    }

    @Test
    fun ranksPackagesBoundsOutputSuggestsThirdPartyExcludesOnlyAndFormatsOverheadLowerBound() {
        val resolver = MethodLabelResolver { id ->
            when (id) {
                1 -> ResolvedMethod("com.example.shop.HomeActivity.render()V", "com.example.shop")
                2 -> ResolvedMethod("com.vendor.analytics.core.Tracker.event()V", "com.vendor:analytics")
                3 -> ResolvedMethod("com.vendor.proto.wire.Codec.read()V", "com.vendor:proto")
                4 -> ResolvedMethod("okhttp3.internal.http.Chain.proceed()V", "com.squareup.okhttp3:okhttp")
                else -> null
            }
        }
        val acc = HotPackageAccumulator()
        // App package has huge call count -> appears in topPackages as [app], NEVER in suggestedExcludes!
        acc.record(1, deltaCount = 5_000L, deltaTotalNs = 12_000_000L, resolver = resolver, appPackage = "com.example.shop")
        // Third-party package >= 1000 calls -> suggested for exclude.
        acc.record(2, deltaCount = 3_000L, deltaTotalNs = 25_000_000L, resolver = resolver, appPackage = "com.example.shop")
        // Third-party package >= 10% share (>= 500 total calls) -> suggested for exclude.
        acc.record(3, deltaCount = 1_200L, deltaTotalNs = 8_000_000L, resolver = resolver, appPackage = "com.example.shop")
        // Small third-party package below both 1000 calls and 10% share -> listed, NOT suggested.
        acc.record(4, deltaCount = 120L, deltaTotalNs = 500_000L, resolver = resolver, appPackage = "com.example.shop")
        // Unresolved method id and untracked table overflow.
        acc.record(999, deltaCount = 50L, deltaTotalNs = 100_000L, resolver = resolver, appPackage = "com.example.shop")
        acc.addUntracked(30L)

        val report = acc.buildReport(probeNsPerCall = 39.03, scopeName = "extended")
        assertNotNull(report)
        report!!

        assertEquals("extended", report.scopeName)
        assertEquals(9_400L, report.totalCalls)
        assertEquals(30L, report.untrackedCalls)
        assertEquals(50L, report.unresolvedCalls)
        assertEquals(39.03, report.probeNsPerCall!!, 0.001)
        assertEquals((9_400.0 * 39.03) / 1_000_000.0, report.overheadLowerBoundMs!!, 0.0001)

        assertEquals(4, report.topPackages.size)
        assertEquals("com.example.shop", report.topPackages[0].packagePrefix)
        assertTrue(report.topPackages[0].isApp)
        assertEquals("com.vendor.analytics", report.topPackages[1].packagePrefix)
        assertFalse(report.topPackages[1].isApp)
        assertEquals("com.vendor:analytics", report.topPackages[1].library)

        assertEquals(listOf("com.vendor.analytics", "com.vendor.proto"), report.suggestedExcludes)

        val lines = report.formatLines()
        val joined = lines.joinToString("\n")
        assertTrue("Expected 'at least' lower-bound wording in:\n$joined", joined.contains("at least"))
        assertTrue("Expected scope=extended in:\n$joined", joined.contains("scope=extended"))
        assertTrue("Expected untracked=30 in:\n$joined", joined.contains("untracked=30"))
        assertTrue("Expected unresolved=50 in:\n$joined", joined.contains("unresolved=50"))
        assertTrue("Expected exclude.add(\"com.vendor.analytics\") in:\n$joined",
            joined.contains("exclude.add(\"com.vendor.analytics\")"))
        assertFalse("App package must never be suggested for exclude:\n$joined",
            joined.contains("exclude.add(\"com.example.shop\")"))
    }

    @Test
    fun boundsTrackedPackagesTopPackagesAndSuggestedExcludes() {
        val acc = HotPackageAccumulator(maxTrackedPackages = 4)
        for (i in 1..20) {
            val id = i
            val resolver = MethodLabelResolver {
                ResolvedMethod("com.vendor$i.pkg.Worker.run()V", "com.vendor$i:lib")
            }
            acc.record(id, deltaCount = (2_000 + i).toLong(), deltaTotalNs = 1_000_000L, resolver = resolver, appPackage = "com.example.app")
        }

        val report = acc.buildReport(
            probeNsPerCall = 10.0,
            scopeName = "extended",
            maxReportPackages = 3,
            maxSuggestedExcludes = 2,
        )!!
        assertEquals(3, report.topPackages.size)
        assertEquals(2, report.suggestedExcludes.size)
        assertTrue(
            "Overflow packages should fold into <other> bucket",
            report.topPackages.any { it.packagePrefix == HotPackageReport.OTHER_BUCKET },
        )
        assertFalse("<other> must never be suggested as an exclude",
            report.suggestedExcludes.contains(HotPackageReport.OTHER_BUCKET))
    }

    @Test
    fun returnsNullWhenNoCallsWereRecorded() {
        val acc = HotPackageAccumulator()
        assertNull(acc.buildReport(probeNsPerCall = 10.0, scopeName = "extended"))
    }

    @Test
    fun generatedResourceClassDoesNotHijackLibraryBucketAttribution() {
        // Real Android builds emit R$styleable.<clinit> in library namespaces (e.g. com.google.android.material)
        // with app attribution; a single R class call must not erase the library's coordinate or suppress exclude suggestions.
        val resolver = MethodLabelResolver { id ->
            when (id) {
                1 -> ResolvedMethod(
                    "com.google.android.material.shape.MaterialShapeDrawable.setInterpolation(F)V",
                    "com.google.android.material:material",
                )
                2 -> ResolvedMethod(
                    "com.google.android.material.R\$styleable.<clinit>()V",
                    "io.github.risyadul.lionscope.sample",
                )
                else -> null
            }
        }
        val acc = HotPackageAccumulator()
        acc.record(1, deltaCount = 5_000L, deltaTotalNs = 15_000_000L, resolver = resolver, appPackage = "io.github.risyadul.lionscope.sample")
        acc.record(2, deltaCount = 1L, deltaTotalNs = 10_000L, resolver = resolver, appPackage = "io.github.risyadul.lionscope.sample")

        val report = acc.buildReport(probeNsPerCall = 39.0, scopeName = "extended")!!
        assertEquals(1, report.topPackages.size)
        val entry = report.topPackages[0]
        assertEquals("com.google.android.material", entry.packagePrefix)
        assertFalse("Library bucket must stay attributed to the library, not [app]", entry.isApp)
        assertEquals("com.google.android.material:material", entry.library)
        assertEquals(listOf("com.google.android.material"), report.suggestedExcludes)
    }

    @Test
    fun logToLogcatEmitsAllFormattedLinesUnderLionscopeTagAndContainsSinkFailures() {
        val resolver = MethodLabelResolver {
            ResolvedMethod("com.vendor.analytics.core.Tracker.event()V", "com.vendor:analytics")
        }
        val acc = HotPackageAccumulator()
        acc.record(1, deltaCount = 2_000L, deltaTotalNs = 10_000_000L, resolver = resolver, appPackage = "com.example.shop")
        val report = acc.buildReport(probeNsPerCall = 39.0, scopeName = "extended")!!
        val expectedLines = report.formatLines()
        assertTrue(expectedLines.isNotEmpty())

        val logged = ArrayList<Pair<String, String>>()
        val previousSink = HotPackageReport.logInfoSink
        try {
            HotPackageReport.logInfoSink = { tag, line ->
                logged.add(tag to line)
                0
            }
            HotPackageReport.logToLogcat(report)
        } finally {
            HotPackageReport.logInfoSink = previousSink
        }

        assertEquals(expectedLines.size, logged.size)
        assertTrue(logged.all { it.first == io.github.risyadul.lionscope.LOG_TAG })
        assertEquals(expectedLines, logged.map { it.second })

        // Failures from Log.i must be contained and never escape into the host app.
        HotPackageReport.logToLogcat(report) { _, _ -> throw RuntimeException("logcat unavailable") }
    }

    @Test
    fun flagsLabelTableTruncationInFormattedHeader() {
        val acc = HotPackageAccumulator()
        val resolver = MethodLabelResolver { id ->
            if (id == 1) ResolvedMethod("com.example.shop.HomeVm.load", "com.example.shop") else null
        }
        acc.record(1, deltaCount = 10L, deltaTotalNs = 1_000_000L, resolver = resolver, appPackage = "com.example.shop")
        acc.record(2, deltaCount = 5L, deltaTotalNs = 500_000L, resolver = resolver, appPackage = "com.example.shop")

        val untruncated = acc.buildReport(probeNsPerCall = 4.0, scopeName = "extended", labelTableTruncated = false)!!
        assertFalse(untruncated.labelTableTruncated)
        assertFalse(untruncated.formatLines().first().contains("labelTable=truncated"))

        val truncated = acc.buildReport(probeNsPerCall = 4.0, scopeName = "extended", labelTableTruncated = true)!!
        assertTrue(truncated.labelTableTruncated)
        val header = truncated.formatLines().first()
        assertTrue("Expected unresolved=5 in: $header", header.contains("unresolved=5"))
        assertTrue("Expected labelTable=truncated in: $header", header.contains("labelTable=truncated"))
    }
}
