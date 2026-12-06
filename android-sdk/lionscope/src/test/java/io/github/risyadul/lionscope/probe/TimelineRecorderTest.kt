package io.github.risyadul.lionscope.probe

import io.github.risyadul.lionscope.DEVICE_PROTOCOL_V15
import io.github.risyadul.lionscope.DEVICE_PROTOCOL_V16
import io.github.risyadul.lionscope.FakeLink
import io.github.risyadul.lionscope.FakeScheduler
import io.github.risyadul.lionscope.MAX_DEVICE_LINE_BYTES
import io.github.risyadul.lionscope.ScreenKind
import io.github.risyadul.lionscope.ScreenRef
import io.github.risyadul.lionscope.ScreenTracker
import io.github.risyadul.lionscope.SpanKind
import io.github.risyadul.lionscope.TestJson
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.net.URL
import java.net.URLClassLoader
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference
import java.util.concurrent.locks.ReentrantLock

class TimelineRecorderTest {

    @Test
    fun eligibilityApi28MatchesMainProcessAndSkipsSecondaryWithoutAllocatingBuffers() {
        var mono = 1_000_000_000L
        val mainRecorder = TimelineRecorder(
            nanoTime = { mono },
            wallClock = { 1_792_516_397_000L },
            apiLevel = 28,
            readBuildInfoMainProcess = { "com.example.shop" },
            readApi28ProcessName = { "com.example.shop" },
            tableBits = 6,
            ringCapacity = 16,
            runSenderThread = false,
        )
        mainRecorder.bootstrap()
        assertEquals(TimelineRecorder.Eligibility.CONFIRMED_MAIN, mainRecorder.eligibility)
        assertEquals(TimelineRecorder.Mode.STARTUP_BUFFERING, mainRecorder.mode)
        assertNotNull(mainRecorder.methodTable())
        assertNotNull(mainRecorder.spanRing())

        val secondaryRecorder = TimelineRecorder(
            nanoTime = { mono },
            wallClock = { 1_792_516_397_000L },
            apiLevel = 28,
            readBuildInfoMainProcess = { "com.example.shop" },
            readApi28ProcessName = { "com.example.shop:worker" },
            tableBits = 6,
            ringCapacity = 16,
            runSenderThread = false,
        )
        secondaryRecorder.bootstrap()
        assertEquals(TimelineRecorder.Eligibility.INELIGIBLE, secondaryRecorder.eligibility)
        assertEquals(TimelineRecorder.Mode.OFF, secondaryRecorder.mode)
        assertNull(secondaryRecorder.methodTable())
        assertNull(secondaryRecorder.spanRing())

        // Even a verified v16 session cannot turn on an ineligible secondary process.
        val link = FakeLink()
        secondaryRecorder.attach(link)
        link.welcome(true, version = DEVICE_PROTOCOL_V16, proven = true)
        secondaryRecorder.pumpOnce()
        assertEquals(TimelineRecorder.Mode.OFF, secondaryRecorder.mode)
        assertNull(secondaryRecorder.methodTable())
    }

    @Test
    fun eligibilityApi23To27StartsProvisionallyAndDropsBufferInSecondaryProcessWhenWindowEnds() {
        var mono = 10_000_000_000L
        val secondary = TimelineRecorder(
            nanoTime = { mono },
            wallClock = { 1_792_516_397_000L },
            apiLevel = 26,
            readBuildInfoMainProcess = { "com.example.shop" },
            readApi28ProcessName = { error("must not call getProcessName on API 26") },
            startupWindowMs = 30_000L,
            tableBits = 6,
            ringCapacity = 16,
            runSenderThread = false,
            isMainThread = { true },
        )
        secondary.bootstrap()
        assertEquals(TimelineRecorder.Eligibility.PROVISIONAL, secondary.eligibility)
        assertEquals(TimelineRecorder.Mode.STARTUP_BUFFERING, secondary.mode)

        // Buffer some startup work while provisional.
        secondary.methodTable()!!.record(42, 3_000_000L)
        secondary.spanRing()!!.recordMethodSpan(42, mono, 3_000_000L)
        assertEquals(1, secondary.spanRing()!!.size())

        // 30 s startup window expires without LionscopeInitializer confirming the process -> drop buffer & turn off.
        mono += 30_000_000_000L
        secondary.pumpOnce()
        assertEquals(TimelineRecorder.Eligibility.INELIGIBLE, secondary.eligibility)
        assertEquals(TimelineRecorder.Mode.OFF, secondary.mode)
        assertNull(secondary.methodTable())
        assertNull(secondary.spanRing())
    }

    @Test
    fun startupBufferNeverSendsToUnprovenInspectOrV15LinksAndFlushesOnceToVerifiedV16Session() {
        var mono = 1_000_000_000L
        var wall = 1_792_516_397_000L
        val recorder = TimelineRecorder(
            nanoTime = { mono },
            wallClock = { wall },
            apiLevel = 36,
            readBuildInfoMainProcess = { "com.example.shop" },
            readApi28ProcessName = { "com.example.shop" },
            startupWindowMs = 30_000L,
            tableBits = 6,
            ringCapacity = 16,
            calibrator = { CalibrationResult(coarseNsPerCall = 4.6, nanoNsPerCall = 26.0) },
            runSenderThread = false,
            isMainThread = { true },
        )
        recorder.labelResolver = MethodLabelResolver { id ->
            if (id == 77) ResolvedMethod("com.example.shop.Splash.init()V", "com.example.shop") else null
        }
        recorder.bootstrap()
        val link = FakeLink()
        recorder.attach(link)

        // Record startup visit 1 -> visit 2 transition and startup work during startup window.
        val splash = ScreenRef("SplashActivity", "com.example.shop.SplashActivity", ScreenKind.ACTIVITY)
        val home = ScreenRef("HomeActivity", "com.example.shop.HomeActivity", ScreenKind.ACTIVITY)
        recorder.onScreenTransition(wall, splash, visit = 1, monoNs = mono)
        mono += 5_000_000L
        wall += 5L
        recorder.methodTable()!!.record(77, 4_000_000L)
        recorder.spanRing()!!.recordMethodSpan(77, mono, 4_000_000L)
        mono += 10_000_000L
        wall += 10L
        recorder.onScreenTransition(wall, home, visit = 2, monoNs = mono)
        recorder.pumpOnce()

        // 1. Unproven v16 link: must NOT receive startup data.
        link.welcome(true, version = DEVICE_PROTOCOL_V16, inspectOnly = false, proven = false)
        recorder.pumpOnce()
        assertTrue(link.v16Lines.isEmpty())
        assertEquals(TimelineRecorder.Mode.STARTUP_BUFFERING, recorder.mode)

        // 2. Inspect-only v16 link: must NOT receive startup data.
        link.welcome(true, version = DEVICE_PROTOCOL_V16, inspectOnly = true, proven = true)
        recorder.pumpOnce()
        assertTrue(link.v16Lines.isEmpty())
        assertEquals(TimelineRecorder.Mode.STARTUP_BUFFERING, recorder.mode)

        // 3. Verified v15 session: must NOT receive startup data.
        link.welcome(true, version = DEVICE_PROTOCOL_V15, inspectOnly = false, proven = true)
        recorder.pumpOnce()
        assertTrue(link.v16Lines.isEmpty())
        assertEquals(TimelineRecorder.Mode.STARTUP_BUFFERING, recorder.mode)

        // 4. Verified v16 profiling session within 30 s: replays startup visits, startup spans, and startup methodStats!
        mono += 50_000_000L
        wall += 50L
        link.welcome(true, version = DEVICE_PROTOCOL_V16, inspectOnly = false, proven = true)
        recorder.pumpOnce()
        assertEquals(TimelineRecorder.Mode.SESSION_ACTIVE, recorder.mode)

        val parsed = link.v16Lines.map { TestJson.parse(it) as Map<*, *> }
        val types = parsed.map { it["type"] }
        assertEquals(listOf("screen", "screen", "spans", "methodStats"), types)

        assertEquals(1.0, parsed[0]["visit"])
        assertEquals(2.0, parsed[1]["visit"])

        val spans = parsed[2]["spans"] as List<*>
        assertEquals(1, spans.size)
        val span = spans.single() as Map<*, *>
        assertEquals(true, span["startup"])
        assertEquals("com.example.shop.Splash.init()V", span["name"])
        assertEquals("com.example.shop", span["lib"])

        assertEquals(1.0, parsed[3]["visit"])
        assertEquals(1.0, parsed[3]["calls"])
        assertEquals(26.0, parsed[3]["probeNsPerCall"])

        // Disconnecting and reconnecting a second verified v16 session does NOT re-send startup data.
        link.v16Lines.clear()
        link.welcome(false)
        assertEquals(TimelineRecorder.Mode.OFF, recorder.mode)
        link.welcome(true, version = DEVICE_PROTOCOL_V16, inspectOnly = false, proven = true)
        recorder.pumpOnce()
        assertTrue(link.v16Lines.isEmpty())
    }

    @Test
    fun expiredStartupWindowDropsBufferBeforeLaterSessionConnects() {
        var mono = 1_000_000_000L
        val recorder = TimelineRecorder(
            nanoTime = { mono },
            wallClock = { 1_792_516_397_000L },
            apiLevel = 36,
            readBuildInfoMainProcess = { "com.example.shop" },
            readApi28ProcessName = { "com.example.shop" },
            startupWindowMs = 30_000L,
            tableBits = 6,
            ringCapacity = 16,
            calibrator = { CalibrationResult(4.5, 25.0) },
            runSenderThread = false,
            isMainThread = { true },
        )
        recorder.bootstrap()
        recorder.spanRing()!!.recordMethodSpan(99, mono, 5_000_000L)
        recorder.onScreenTransition(1_792_516_397_000L, ScreenRef("A", "a.A", ScreenKind.ACTIVITY), 1, mono)
        recorder.pumpOnce()

        // Advance past 30 s window.
        mono += 31_000_000_000L
        recorder.pumpOnce()
        assertEquals(TimelineRecorder.Mode.OFF, recorder.mode)
        assertEquals(0, recorder.spanRing()!!.size())

        // Later verified v16 session gets NO stale startup data.
        val link = FakeLink()
        recorder.attach(link)
        link.welcome(true, version = DEVICE_PROTOCOL_V16, proven = true)
        recorder.pumpOnce()
        assertEquals(TimelineRecorder.Mode.SESSION_ACTIVE, recorder.mode)
        assertTrue(link.v16Lines.isEmpty())
    }

    @Test
    fun largeSpanBatchesChunkWithinWireLineLimitWithoutDropping() {
        var mono = 5_000_000_000L
        val recorder = TimelineRecorder(
            nanoTime = { mono },
            wallClock = { 1_792_516_400_000L },
            apiLevel = 36,
            readBuildInfoMainProcess = { "com.example.shop" },
            readApi28ProcessName = { "com.example.shop" },
            tableBits = 6,
            ringCapacity = 512,
            calibrator = { CalibrationResult(4.0, 20.0) },
            runSenderThread = false,
            isMainThread = { true },
        )
        recorder.bootstrap()
        recorder.confirmMainProcess()
        val link = FakeLink()
        recorder.attach(link)
        link.welcome(true, version = DEVICE_PROTOCOL_V16, proven = true)
        recorder.pumpOnce()

        val longName = "com.example.shop.VeryLongComponentName." + "x".repeat(180)
        for (i in 1..400) {
            recorder.semanticSpans.recordSpan(
                kind = SpanKind.CUSTOM,
                name = "$longName$i",
                startNs = mono + i * 1_000_000L,
                durNs = 2_000_000L,
                lib = "com.example.thirdparty:analytics-sdk",
            )
        }
        recorder.pumpOnce()

        assertTrue("expected multiple chunked spans lines", link.v16Lines.size >= 2)
        var totalSpans = 0
        for ((index, line) in link.v16Lines.withIndex()) {
            assertTrue("line $index exceeded 64 KiB", line.toByteArray(Charsets.UTF_8).size <= MAX_DEVICE_LINE_BYTES)
            val parsed = TestJson.parse(line) as Map<*, *>
            assertEquals("spans", parsed["type"])
            assertEquals((index + 1).toDouble(), parsed["seq"])
            assertEquals(0.0, parsed["dropped"])
            totalSpans += (parsed["spans"] as List<*>).size
        }
        assertEquals(400, totalSpans)
    }

    @Test
    fun screenTrackerEmitsMonotonicVisitIdsAndMonoNsAcrossTransitions() {
        var wall = 1_792_516_397_000L
        var mono = 100_000_000_000L
        val link = FakeLink()
        val main = FakeScheduler()
        val observed = ArrayList<Triple<ScreenRef?, Int?, Long>>()
        val tracker = ScreenTracker(
            link = link,
            main = main,
            hooksFactory = { null },
            clock = { wall },
            nanoTime = { mono },
            onVisitChanged = { _, screen, visit, m -> observed += Triple(screen, visit, m) },
        )

        val a1 = io.github.risyadul.lionscope.PlainTestActivity()
        val a2 = io.github.risyadul.lionscope.AliasTestActivity()

        tracker.onActivityCreated(a1, null)
        tracker.onActivityStarted(a1)
        tracker.onActivityResumed(a1)
        main.runPosted()

        wall += 500L
        mono += 500_000_000L
        tracker.onActivityPaused(a1)
        tracker.onActivityCreated(a2, null)
        tracker.onActivityStarted(a2)
        tracker.onActivityResumed(a2)
        tracker.onActivityStopped(a1)
        main.runPosted()

        wall += 500L
        mono += 500_000_000L
        tracker.onActivityPaused(a2)
        tracker.onActivityStopped(a2)
        main.runPosted()

        wall += 500L
        mono += 500_000_000L
        tracker.onActivityStarted(a2)
        tracker.onActivityResumed(a2)
        main.runPosted()

        assertEquals(listOf(1, 2, null, 3), link.screenEvents.map { it.visit })
        assertEquals(
            listOf(100_000_000_000L, 100_500_000_000L, 101_000_000_000L, 101_500_000_000L),
            link.screenEvents.map { it.monoNs },
        )
        assertEquals(listOf(1, 2, null, 3), observed.map { it.second })
        assertEquals(3, tracker.currentVisitId)
    }

    @Test
    fun probeCalibratorMeasuresWarmJitBoundsWithoutPollutingAppTable() {
        val result = ProbeCalibrator.calibrate(warmupIterations = 1_000, measureIterations = 10_000, rounds = 2)
        assertTrue(result.coarseNsPerCall >= 0.0)
        assertTrue(result.nanoNsPerCall >= 0.0)
        assertEquals(minOf(result.coarseNsPerCall, result.nanoNsPerCall), result.effectiveNsPerCall(true), 0.001)
        assertEquals(result.nanoNsPerCall, result.effectiveNsPerCall(false), 0.001)
    }

    @Test
    fun confirmMainProcessBeforeBootstrapStartsStartupBufferingOnApi28AndApi26() {
        for (api in listOf(28, 26)) {
            var mono = 1_000_000_000L
            var wall = 1_792_516_397_000L
            val recorder = TimelineRecorder(
                nanoTime = { mono },
                wallClock = { wall },
                apiLevel = api,
                readBuildInfoMainProcess = { "com.example.shop" },
                readApi28ProcessName = { "com.example.shop" },
                startupWindowMs = 30_000L,
                tableBits = 6,
                ringCapacity = 16,
                calibrator = { CalibrationResult(4.5, 25.0) },
                runSenderThread = false,
                isMainThread = { true },
            )
            // Usual Android order: LionscopeInitializer calls confirmMainProcess() before any instrumented method.
            recorder.confirmMainProcess()
            assertEquals("api=$api", TimelineRecorder.Eligibility.CONFIRMED_MAIN, recorder.eligibility)
            assertEquals("api=$api", TimelineRecorder.Mode.STARTUP_BUFFERING, recorder.mode)
            assertNotNull(recorder.methodTable())
            assertNotNull(recorder.spanRing())

            // Later, first instrumented method triggers bootstrap(): buffering stays active seamlessly.
            recorder.bootstrap()
            assertEquals(TimelineRecorder.Mode.STARTUP_BUFFERING, recorder.mode)

            val splash = ScreenRef("SplashActivity", "com.example.shop.SplashActivity", ScreenKind.ACTIVITY)
            recorder.onScreenTransition(wall, splash, visit = 1, monoNs = mono)
            recorder.methodTable()!!.record(77, 4_000_000L)
            recorder.spanRing()!!.recordMethodSpan(77, mono, 4_000_000L)

            val link = FakeLink()
            recorder.attach(link)
            link.welcome(true, version = DEVICE_PROTOCOL_V16, inspectOnly = false, proven = true)
            recorder.pumpOnce()

            val types = link.v16Lines.map { (TestJson.parse(it) as Map<*, *>)["type"] }
            assertEquals("api=$api startup replay should include screen and spans", listOf("screen", "spans"), types)
        }
    }

    @Test(timeout = 15_000)
    fun probeClassInitDoesNotAcquireRecorderStateLock() {
        // Load Probe and TimelineRecorder from scratch in an isolated child-first classloader so Probe.<clinit>
        // actually executes during this test. Hold TimelineRecorder.shared's stateLock on the test thread while a
        // daemon thread triggers Probe.<clinit>: if Probe.<clinit> ever acquires stateLock again (finding 2 / m2),
        // the daemon thread blocks until timeout, we release stateLock in finally so nothing hangs, and the test fails.
        val urls = collectLionscopeClassUrls()
        val childFirst = object : URLClassLoader(urls, TimelineRecorderTest::class.java.classLoader) {
            override fun loadClass(name: String, resolve: Boolean): Class<*> {
                if (name.startsWith("io.github.risyadul.lionscope.")) {
                    synchronized(this) {
                        var loaded = findLoadedClass(name)
                        if (loaded == null) {
                            loaded = findClass(name)
                        }
                        if (resolve) resolveClass(loaded)
                        return loaded
                    }
                }
                return super.loadClass(name, resolve)
            }
        }
        childFirst.use { loader ->
            val recorderClass = Class.forName("io.github.risyadul.lionscope.probe.TimelineRecorder", true, loader)
            val companion = recorderClass.getField("Companion").get(null)
            val sharedRecorder = companion.javaClass.getMethod("getShared").invoke(companion)
            val stateLockField = recorderClass.getDeclaredField("stateLock").apply { isAccessible = true }
            val stateLock = stateLockField.get(sharedRecorder) as ReentrantLock

            val clinitDone = CountDownLatch(1)
            val clinitError = AtomicReference<Throwable?>()
            val initThread = Thread({
                try {
                    Class.forName("io.github.risyadul.lionscope.probe.Probe", true, loader)
                } catch (t: Throwable) {
                    clinitError.set(t)
                } finally {
                    clinitDone.countDown()
                }
            }, "probe-clinit-test").apply { isDaemon = true }

            val finished: Boolean
            stateLock.lock()
            try {
                initThread.start()
                finished = clinitDone.await(1_500L, TimeUnit.MILLISECONDS)
            } finally {
                // Always release stateLock before asserting so a failing/mutated run unblocks initThread cleanly.
                stateLock.unlock()
            }
            initThread.join(2_000L)
            assertNull("Probe.<clinit> threw unexpectedly: ${clinitError.get()}", clinitError.get())
            assertTrue(
                "Probe.<clinit> blocked while TimelineRecorder.stateLock was held (class-init deadlock hazard)",
                finished,
            )
        }
    }

    @Test(timeout = 15_000)
    fun recorderNeverHoldsStateLockWhileCallingProbe() {
        // Verifies the other half of the finding 2 cycle: while another thread holds Probe.CLOCK_LOCK, a recorder
        // transition (confirmMainProcess / markIneligible) blocks entering Probe ONLY AFTER releasing stateLock.
        Probe.resetForTest()
        try {
            val recorder = TimelineRecorder(
                apiLevel = 36,
                readBuildInfoMainProcess = { "com.example.shop" },
                readApi28ProcessName = { "com.example.shop" },
                tableBits = 6,
                ringCapacity = 16,
                calibrator = { CalibrationResult(4.0, 20.0) },
                bindToProbe = true,
                runSenderThread = false,
                isMainThread = { true },
            )
            val stateLockField = TimelineRecorder::class.java.getDeclaredField("stateLock").apply { isAccessible = true }
            val stateLock = stateLockField.get(recorder) as ReentrantLock
            val clockLockField = Probe::class.java.getDeclaredField("CLOCK_LOCK").apply { isAccessible = true }
            val clockLock = checkNotNull(clockLockField.get(null))

            val workerStarted = CountDownLatch(1)
            val worker = Thread({
                workerStarted.countDown()
                recorder.confirmMainProcess()
            }, "recorder-probe-handoff-test").apply { isDaemon = true }

            var lockFreeWhileEnteringProbe = false
            synchronized(clockLock) {
                worker.start()
                assertTrue(workerStarted.await(2, TimeUnit.SECONDS))
                val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(2)
                while (worker.state != Thread.State.BLOCKED && System.nanoTime() < deadline) {
                    Thread.sleep(2)
                }
                assertEquals(
                    "worker should block on Probe.CLOCK_LOCK when applying Probe state",
                    Thread.State.BLOCKED,
                    worker.state,
                )
                lockFreeWhileEnteringProbe = stateLock.tryLock()
                if (lockFreeWhileEnteringProbe) {
                    stateLock.unlock()
                }
            }
            worker.join(2_000L)
            assertFalse(worker.isAlive)
            assertTrue(
                "TimelineRecorder must release stateLock before calling Probe.* (lock-order cycle)",
                lockFreeWhileEnteringProbe,
            )
            recorder.shutdown()
        } finally {
            Probe.resetForTest()
        }
    }

    private fun collectLionscopeClassUrls(): Array<URL> {
        val urls = LinkedHashSet<URL>()
        Probe::class.java.protectionDomain?.codeSource?.location?.let { urls += it }
        TimelineRecorder::class.java.protectionDomain?.codeSource?.location?.let { urls += it }
        val cp = System.getProperty("java.class.path") ?: ""
        for (entry in cp.split(File.pathSeparator)) {
            if (entry.isBlank()) continue
            val file = File(entry)
            if (file.exists()) {
                urls += file.toURI().toURL()
            }
        }
        return urls.toTypedArray()
    }

    @Test(timeout = 10_000)
    fun mainThreadScreenTransitionNeverBlocksOnSenderMethodTableWalk() {
        var mono = 1_000_000_000L
        var wall = 1_792_516_397_000L
        val recorder = TimelineRecorder(
            nanoTime = { mono },
            wallClock = { wall },
            apiLevel = 36,
            readBuildInfoMainProcess = { "com.example.shop" },
            readApi28ProcessName = { "com.example.shop" },
            tableBits = 6,
            ringCapacity = 16,
            calibrator = { CalibrationResult(4.0, 20.0) },
            runSenderThread = false,
            isMainThread = { true },
        )
        val resolverEntered = CountDownLatch(1)
        val releaseResolver = CountDownLatch(1)
        recorder.labelResolver = MethodLabelResolver { id ->
            resolverEntered.countDown()
            releaseResolver.await(5, TimeUnit.SECONDS)
            ResolvedMethod("com.example.shop.Work.m$id()V", "com.example.shop")
        }

        recorder.confirmMainProcess()
        val link = FakeLink()
        recorder.attach(link)
        link.welcome(true, version = DEVICE_PROTOCOL_V16, proven = true)
        recorder.pumpOnce()

        // Trigger visit 1 -> visit 2 with recorded method data so pumpOnce() enters labelResolver during walk.
        recorder.onScreenTransition(wall, ScreenRef("A", "a.A", ScreenKind.ACTIVITY), visit = 1, monoNs = mono)
        recorder.methodTable()!!.record(42, 1_500_000L)
        mono += 10_000_000L
        wall += 10L
        recorder.onScreenTransition(wall, ScreenRef("B", "a.B", ScreenKind.ACTIVITY), visit = 2, monoNs = mono)

        val sender = Thread { recorder.pumpOnce() }
        sender.start()
        assertTrue("sender should reach labelResolver during method-table walk", resolverEntered.await(5, TimeUnit.SECONDS))

        // While sender is mid-walk inside labelResolver, main thread calls onScreenTransition: must NOT block.
        val t0 = System.nanoTime()
        recorder.onScreenTransition(wall + 20L, ScreenRef("C", "a.C", ScreenKind.ACTIVITY), visit = 3, monoNs = mono + 20_000_000L)
        val elapsedMs = (System.nanoTime() - t0) / 1_000_000L
        assertEquals(3, recorder.currentVisitId)
        assertTrue("onScreenTransition blocked for ${elapsedMs}ms during sender walk", elapsedMs < 500L)

        releaseResolver.countDown()
        sender.join(5_000L)
        assertFalse(sender.isAlive)
    }

    @Test
    fun sessionEndClearsStartupBuffersAndPreventsStaleReplayOrMissingScreen() {
        var mono = 1_000_000_000L
        var wall = 1_792_516_397_000L
        val recorder = TimelineRecorder(
            nanoTime = { mono },
            wallClock = { wall },
            apiLevel = 36,
            readBuildInfoMainProcess = { "com.example.shop" },
            readApi28ProcessName = { "com.example.shop" },
            startupWindowMs = 30_000L,
            tableBits = 6,
            ringCapacity = 16,
            calibrator = { CalibrationResult(4.5, 25.0) },
            runSenderThread = false,
            isMainThread = { true },
        )
        recorder.confirmMainProcess()
        val link = FakeLink()
        recorder.attach(link)

        val splash = ScreenRef("SplashActivity", "com.example.shop.SplashActivity", ScreenKind.ACTIVITY)
        val home = ScreenRef("HomeActivity", "com.example.shop.HomeActivity", ScreenKind.ACTIVITY)
        recorder.onScreenTransition(wall, splash, visit = 1, monoNs = mono)
        recorder.methodTable()!!.record(77, 4_000_000L)
        recorder.spanRing()!!.recordMethodSpan(77, mono, 4_000_000L)
        mono += 5_000_000L
        wall += 5L
        recorder.onScreenTransition(wall, home, visit = 2, monoNs = mono)
        recorder.pumpOnce()
        assertTrue(recorder.hasPendingStartupScreenVisits())

        // Session 1 connects and disconnects BEFORE pumpOnce() flushes startup spans/methodStats.
        link.welcome(true, version = DEVICE_PROTOCOL_V16, inspectOnly = false, proven = true)
        link.welcome(false)
        assertEquals(TimelineRecorder.Mode.OFF, recorder.mode)
        assertFalse("startup visits must not survive session end", recorder.hasPendingStartupScreenVisits())
        assertEquals(0, recorder.spanRing()!!.size())

        // Session 2 connects minutes later: must receive NO stale startup replay at all.
        link.v16Lines.clear()
        mono += 120_000_000_000L
        wall += 120_000L
        link.welcome(true, version = DEVICE_PROTOCOL_V16, inspectOnly = false, proven = true)
        recorder.pumpOnce()
        assertTrue("stale startup data must not replay into later session", link.v16Lines.isEmpty())

        // Also test expiry right between suppressV16ScreenResend() and onSessionStateChanged(true):
        // the link must be asked to resend the current screen so it never goes missing.
        var mono2 = 1_000_000_000L
        val recorder2 = TimelineRecorder(
            nanoTime = { mono2 },
            wallClock = { wall },
            apiLevel = 36,
            readBuildInfoMainProcess = { "com.example.shop" },
            readApi28ProcessName = { "com.example.shop" },
            startupWindowMs = 30_000L,
            tableBits = 6,
            ringCapacity = 16,
            calibrator = { CalibrationResult(4.5, 25.0) },
            runSenderThread = false,
            isMainThread = { true },
        )
        recorder2.confirmMainProcess()
        val link2 = FakeLink()
        recorder2.attach(link2)
        recorder2.onScreenTransition(wall, home, visit = 1, monoNs = mono2)
        // DeviceLink.onWelcome checks hasPendingStartupScreenVisits() -> true (defers screen resend).
        assertTrue(recorder2.hasPendingStartupScreenVisits())
        // Startup deadline elapses right before setSession(true) fires.
        mono2 += 31_000_000_000L
        link2.welcome(true, version = DEVICE_PROTOCOL_V16, inspectOnly = false, proven = true)
        assertEquals("deferred current screen must be resent when startup expires", 1, link2.currentScreenResends)
    }

    @Test
    fun startupScreenReplayIsQueuedBeforeCalibrationSoItCannotTrailLiveScreens() {
        var mono = 1_000_000_000L
        var wall = 1_792_516_397_000L
        val link = FakeLink()
        val screensSentBeforeCalibration = AtomicInteger(-1)
        val recorder = TimelineRecorder(
            nanoTime = { mono },
            wallClock = { wall },
            apiLevel = 36,
            readBuildInfoMainProcess = { "com.example.shop" },
            readApi28ProcessName = { "com.example.shop" },
            startupWindowMs = 30_000L,
            tableBits = 6,
            ringCapacity = 16,
            calibrator = {
                screensSentBeforeCalibration.set(
                    link.v16Lines.count { (TestJson.parse(it) as Map<*, *>)["type"] == "screen" },
                )
                CalibrationResult(4.5, 25.0)
            },
            runSenderThread = false,
            isMainThread = { true },
        )
        recorder.confirmMainProcess()
        recorder.attach(link)

        recorder.onScreenTransition(wall, ScreenRef("Cart", "a.Cart", ScreenKind.ACTIVITY), visit = 1, monoNs = mono)
        mono += 5_000_000L
        wall += 5L
        recorder.onScreenTransition(wall, ScreenRef("Checkout", "a.Checkout", ScreenKind.ACTIVITY), visit = 2, monoNs = mono)
        recorder.spanRing()!!.recordMethodSpan(77, mono, 4_000_000L)

        link.welcome(true, version = DEVICE_PROTOCOL_V16, inspectOnly = false, proven = true)
        recorder.pumpOnce()

        assertEquals(
            "both startup screen visits must already be queued before calibration starts",
            2,
            screensSentBeforeCalibration.get(),
        )
    }

    @Test
    fun liveScreenSentDuringStartupReplayStopsRemainingOlderStartupScreens() {
        var mono = 1_000_000_000L
        var wall = 1_792_516_397_000L
        val link = FakeLink()
        val recorder = TimelineRecorder(
            nanoTime = { mono },
            wallClock = { wall },
            apiLevel = 36,
            readBuildInfoMainProcess = { "com.example.shop" },
            readApi28ProcessName = { "com.example.shop" },
            startupWindowMs = 30_000L,
            tableBits = 6,
            ringCapacity = 16,
            calibrator = { CalibrationResult(4.5, 25.0) },
            runSenderThread = false,
            isMainThread = { true },
        )
        recorder.confirmMainProcess()
        recorder.attach(link)

        // Buffer two startup visits (visit 1 = Splash, visit 2 = Cart).
        recorder.onScreenTransition(wall, ScreenRef("Splash", "a.Splash", ScreenKind.ACTIVITY), visit = 1, monoNs = mono)
        mono += 5_000_000L
        wall += 5L
        recorder.onScreenTransition(wall, ScreenRef("Cart", "a.Cart", ScreenKind.ACTIVITY), visit = 2, monoNs = mono)

        // Simulate a live screen (visit 3 = Checkout) arriving right after the first startup screen is dispatched.
        val injectedLive = AtomicBoolean(false)
        link.onV16Line = {
            if (injectedLive.compareAndSet(false, true)) {
                recorder.onScreenTransition(
                    wall + 10L,
                    ScreenRef("Checkout", "a.Checkout", ScreenKind.ACTIVITY),
                    visit = 3,
                    monoNs = mono + 10_000_000L,
                )
            }
        }

        link.welcome(true, version = DEVICE_PROTOCOL_V16, inspectOnly = false, proven = true)

        val replayedVisits = link.v16Lines
            .map { TestJson.parse(it) as Map<*, *> }
            .filter { it["type"] == "screen" }
            .map { it["visit"] }
        assertEquals(
            "once a live screen has been sent, remaining older startup screens must be skipped",
            listOf(1.0),
            replayedVisits,
        )
    }

    @Test
    fun appWithoutBuildInfoLeavesRecorderOffDuringV16Session() {
        var mono = 1_000_000_000L
        var wall = 1_792_516_397_000L
        var calibrationCalls = 0
        val recorder = TimelineRecorder(
            nanoTime = { mono },
            wallClock = { wall },
            apiLevel = 36,
            readBuildInfoMainProcess = { null },
            readApi28ProcessName = { "com.example.manual" },
            tableBits = 6,
            ringCapacity = 16,
            calibrator = {
                calibrationCalls++
                CalibrationResult(4.5, 25.0)
            },
            runSenderThread = false,
            isMainThread = { true },
        )
        recorder.confirmMainProcess()
        assertEquals(TimelineRecorder.Eligibility.NO_BUILD_INFO, recorder.eligibility)
        assertEquals(TimelineRecorder.Mode.OFF, recorder.mode)
        assertNull(recorder.methodTable())
        assertNull(recorder.spanRing())

        val link = FakeLink()
        recorder.attach(link)
        link.welcome(true, version = DEVICE_PROTOCOL_V16, inspectOnly = false, proven = true)
        recorder.onScreenTransition(wall, ScreenRef("Home", "a.Home", ScreenKind.ACTIVITY), visit = 1, monoNs = mono)
        mono += 10_000_000L
        wall += 10L
        recorder.onScreenTransition(wall, ScreenRef("Detail", "a.Detail", ScreenKind.ACTIVITY), visit = 2, monoNs = mono)
        recorder.pumpOnce()

        assertEquals(TimelineRecorder.Mode.OFF, recorder.mode)
        assertNull(recorder.methodTable())
        assertNull(recorder.spanRing())
        assertEquals(0, calibrationCalls)
        assertTrue("uninstrumented builds must emit no spans or methodStats", link.v16Lines.isEmpty())
    }

    @Test(timeout = 10_000)
    fun closingLinkWithPendingTransitionsParksAwaitNextCycleInsteadOfBusySpinning() {
        var mono = 1_000_000_000L
        val wall = 1_792_516_397_000L
        val recorder = TimelineRecorder(
            nanoTime = { mono },
            wallClock = { wall },
            apiLevel = 36,
            readBuildInfoMainProcess = { "com.example.shop" },
            readApi28ProcessName = { "com.example.shop" },
            flushIntervalMs = 2_000L,
            tableBits = 6,
            ringCapacity = 16,
            calibrator = { CalibrationResult(4.5, 25.0) },
            runSenderThread = false,
            isMainThread = { true },
        )
        recorder.confirmMainProcess()
        val link = FakeLink()
        recorder.attach(link)
        link.welcome(true, version = DEVICE_PROTOCOL_V16, inspectOnly = false, proven = true)
        recorder.pumpOnce()

        recorder.onScreenTransition(wall, ScreenRef("A", "a.A", ScreenKind.ACTIVITY), visit = 1, monoNs = mono)

        // While the link is still verified v16, awaitNextCycle returns immediately to process the queued transition.
        val t0 = System.nanoTime()
        recorder.awaitNextCycle()
        val activeElapsedMs = (System.nanoTime() - t0) / 1_000_000L
        assertTrue("expected immediate wakeup on active link, took ${activeElapsedMs}ms", activeElapsedMs < 200L)

        // Simulate DeviceLink clearing isWelcomed/isServerVerified right before setSession(false):
        // awaitNextCycle MUST park (TIMED_WAITING) instead of returning immediately in a busy-spin loop.
        link.clearVerificationBeforeSessionEnd()
        recorder.pumpOnce()
        val returnedEarly = AtomicBoolean(false)
        val sleeper = Thread({
            recorder.awaitNextCycle()
            returnedEarly.set(true)
        }, "await-next-cycle-test").apply { isDaemon = true }
        sleeper.start()
        val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(1)
        while (sleeper.state != Thread.State.TIMED_WAITING && sleeper.isAlive && System.nanoTime() < deadline) {
            Thread.sleep(2)
        }
        val parked = sleeper.state == Thread.State.TIMED_WAITING && !returnedEarly.get()
        sleeper.interrupt()
        sleeper.join(2_000L)
        assertTrue("awaitNextCycle must park instead of busy-spinning while link lost verification", parked)
    }

    @Test
    fun appliesBuildInfoThresholdsOnBootstrapAndEmitsSessionEndHotPackageReportAcrossVisitsAndFinalVisit() {
        var mono = 1_000_000_000L
        var wall = 1_792_516_397_000L
        val appliedThresholds = ArrayList<TimelineRecorder.BuildThresholds>()
        val emittedReports = ArrayList<HotPackageReport>()

        val recorder = TimelineRecorder(
            nanoTime = { mono },
            wallClock = { wall },
            apiLevel = 36,
            readBuildInfoMainProcess = { "com.example.shop" },
            readApi28ProcessName = { "com.example.shop" },
            readBuildInfoThresholds = {
                TimelineRecorder.BuildThresholds(
                    appThresholdMs = 5L,
                    deepThresholdMs = 24L,
                    semanticThresholdMs = 3L,
                    methodScope = "extended",
                )
            },
            applyThresholds = { appliedThresholds.add(it) },
            readBuildInfoAppPackage = { "com.example.shop" },
            onHotPackageReport = { emittedReports.add(it) },
            tableBits = 6,
            ringCapacity = 16,
            calibrator = { CalibrationResult(coarseNsPerCall = 39.0, nanoNsPerCall = 382.5) },
            runSenderThread = false,
            isMainThread = { true },
        )
        recorder.labelResolver = MethodLabelResolver { id ->
            when (id) {
                10 -> ResolvedMethod("com.example.shop.HomeActivity.onCreate()V", "com.example.shop")
                20 -> ResolvedMethod("com.vendor.analytics.core.Tracker.flush()V", "com.vendor:analytics")
                30 -> ResolvedMethod("com.vendor.ads.engine.Banner.render()V", "com.vendor:ads")
                else -> null
            }
        }

        recorder.bootstrap()
        assertEquals(1, appliedThresholds.size)
        assertEquals(5L, appliedThresholds[0].appThresholdMs)
        assertEquals(24L, appliedThresholds[0].deepThresholdMs)
        assertEquals(3L, appliedThresholds[0].semanticThresholdMs)
        assertEquals("extended", appliedThresholds[0].methodScope)

        // Startup visit 1 -> transition to visit 2 during startup buffering.
        recorder.onScreenTransition(wall, ScreenRef("Home", "com.example.shop.HomeActivity", ScreenKind.ACTIVITY), visit = 1, monoNs = mono)
        repeat(400) { recorder.methodTable()!!.record(20, 50_000L) }
        mono += 5_000_000L
        wall += 5L
        recorder.onScreenTransition(wall, ScreenRef("List", "com.example.shop.ListActivity", ScreenKind.ACTIVITY), visit = 2, monoNs = mono)
        recorder.pumpOnce()
        assertTrue("No hot-package report before a session ends", emittedReports.isEmpty())

        // Verified v16 session starts while still inside startup window -> merges startup calls.
        val link = FakeLink()
        recorder.attach(link)
        link.welcome(true, version = DEVICE_PROTOCOL_V16, inspectOnly = false, proven = true)
        recorder.pumpOnce()

        // Visit 2 live work, then transition to visit 3.
        repeat(800) { recorder.methodTable()!!.record(20, 60_000L) }
        repeat(1500) { recorder.methodTable()!!.record(10, 40_000L) }
        mono += 10_000_000L
        wall += 10L
        recorder.onScreenTransition(wall, ScreenRef("Detail", "com.example.shop.DetailActivity", ScreenKind.ACTIVITY), visit = 3, monoNs = mono)
        recorder.pumpOnce()

        // Final visit 3 work WITHOUT another screen transition before session end!
        repeat(300) { recorder.methodTable()!!.record(30, 70_000L) }

        // Session ends -> next pumpOnce emits the complete session-wide hot-package report.
        link.welcome(false)
        recorder.pumpOnce()

        assertEquals(1, emittedReports.size)
        val report = emittedReports[0]
        assertEquals(report, recorder.lastHotPackageReport)
        assertEquals("extended", report.scopeName)
        // 400 (startup) + 800 (visit 2) + 1500 (visit 2 app) + 300 (final visit 3) = 3000 calls.
        assertEquals(3_000L, report.totalCalls)
        assertEquals("com.example.shop", report.topPackages[0].packagePrefix)
        assertEquals(1_500L, report.topPackages[0].calls)
        assertEquals("com.vendor.analytics", report.topPackages[1].packagePrefix)
        assertEquals(1_200L, report.topPackages[1].calls)
        assertEquals("com.vendor.ads", report.topPackages[2].packagePrefix)
        assertEquals(300L, report.topPackages[2].calls)
        // com.vendor.analytics (1200 >= 1000) and com.vendor.ads (300/3000 = 10%) suggested; app never suggested.
        assertEquals(listOf("com.vendor.analytics", "com.vendor.ads"), report.suggestedExcludes)
        assertNotNull("Expected warm-JIT lower-bound overhead in session-end report", report.overheadLowerBoundMs)

        // Second session starts clean without carrying over counts from session 1.
        link.welcome(true, version = DEVICE_PROTOCOL_V16, inspectOnly = false, proven = true)
        recorder.pumpOnce()
        repeat(50) { recorder.methodTable()!!.record(30, 10_000L) }
        link.welcome(false)
        recorder.pumpOnce()

        assertEquals(2, emittedReports.size)
        assertEquals(50L, emittedReports[1].totalCalls)
        assertEquals("com.vendor.ads", emittedReports[1].topPackages[0].packagePrefix)
    }

    @Test
    fun expiredStartupWindowClearsStartupHotPackagesWithoutEmittingReport() {
        var mono = 1_000_000_000L
        var wall = 1_792_516_397_000L
        val emittedReports = ArrayList<HotPackageReport>()
        val recorder = TimelineRecorder(
            nanoTime = { mono },
            wallClock = { wall },
            apiLevel = 36,
            readBuildInfoMainProcess = { "com.example.shop" },
            readApi28ProcessName = { "com.example.shop" },
            startupWindowMs = 30_000L,
            onHotPackageReport = { emittedReports.add(it) },
            tableBits = 6,
            ringCapacity = 16,
            runSenderThread = false,
            isMainThread = { true },
        )
        recorder.labelResolver = MethodLabelResolver {
            ResolvedMethod("com.vendor.analytics.Tracker.init()V", "com.vendor:analytics")
        }
        recorder.bootstrap()
        recorder.onScreenTransition(wall, ScreenRef("Home", "a.Home", ScreenKind.ACTIVITY), visit = 1, monoNs = mono)
        repeat(200) { recorder.methodTable()!!.record(1, 10_000L) }
        mono += 5_000_000L
        wall += 5L
        recorder.onScreenTransition(wall, ScreenRef("Next", "a.Next", ScreenKind.ACTIVITY), visit = 2, monoNs = mono)
        recorder.pumpOnce()

        // Expire startup window with no session.
        mono += 35_000_000_000L
        recorder.pumpOnce()
        assertTrue("Expired startup window must not emit a session-end report", emittedReports.isEmpty())
        assertNull(recorder.lastHotPackageReport)
    }

    @Test
    fun configureThresholdsSaturatesVeryLargeValuesInsteadOfOverflowingToZero() {
        try {
            RecorderConfig.configureThresholds(
                appThresholdMs = Long.MAX_VALUE,
                deepThresholdMs = RecorderConfig.MAX_THRESHOLD_MS + 1L,
                semanticThresholdMs = Long.MAX_VALUE,
            )
            assertEquals(Long.MAX_VALUE, RecorderConfig.appThresholdNs)
            assertEquals(Long.MAX_VALUE, RecorderConfig.deepThresholdNs)
            assertEquals(Long.MAX_VALUE, RecorderConfig.semanticThresholdNs)
            assertEquals(Long.MAX_VALUE, Probe.appThresholdNs)
            assertEquals(Long.MAX_VALUE, Probe.deepThresholdNs)

            RecorderConfig.configureThresholds(
                appThresholdMs = -5L,
                deepThresholdMs = 0L,
                semanticThresholdMs = -1L,
            )
            assertEquals(0L, RecorderConfig.appThresholdNs)
            assertEquals(0L, RecorderConfig.deepThresholdNs)
            assertEquals(0L, RecorderConfig.semanticThresholdNs)
            assertEquals(0L, Probe.appThresholdNs)
            assertEquals(0L, Probe.deepThresholdNs)
        } finally {
            RecorderConfig.resetDefaults()
        }
    }

    @Test
    fun defaultSessionEndHotPackageReportReachesLogInfoSinkUnderLionscopeTag() {
        var mono = 1_000_000_000L
        val wall = 1_792_516_397_000L
        val logged = ArrayList<Pair<String, String>>()
        val previousSink = HotPackageReport.logInfoSink
        try {
            HotPackageReport.logInfoSink = { tag, line ->
                logged.add(tag to line)
                0
            }
            val recorder = TimelineRecorder(
                nanoTime = { mono },
                wallClock = { wall },
                apiLevel = 36,
                readBuildInfoMainProcess = { "com.example.shop" },
                readApi28ProcessName = { "com.example.shop" },
                readBuildInfoAppPackage = { "com.example.shop" },
                tableBits = 6,
                ringCapacity = 16,
                calibrator = { CalibrationResult(4.5, 25.0) },
                runSenderThread = false,
                isMainThread = { true },
            )
            recorder.labelResolver = MethodLabelResolver {
                ResolvedMethod("com.vendor.analytics.Tracker.track()V", "com.vendor:analytics")
            }
            recorder.bootstrap()
            val link = FakeLink()
            recorder.attach(link)
            link.welcome(true, version = DEVICE_PROTOCOL_V16, inspectOnly = false, proven = true)
            recorder.pumpOnce()
            repeat(1_200) { recorder.methodTable()!!.record(1, 50_000L) }
            link.welcome(false)
            recorder.pumpOnce()
        } finally {
            HotPackageReport.logInfoSink = previousSink
        }

        assertTrue("Expected default session-end hot-package report to emit via Log.i", logged.isNotEmpty())
        assertTrue(logged.all { it.first == io.github.risyadul.lionscope.LOG_TAG })
        val joined = logged.joinToString("\n") { it.second }
        assertTrue(joined.contains("Hot-package report"))
        assertTrue(joined.contains("com.vendor.analytics"))
        assertTrue(joined.contains("exclude.add(\"com.vendor.analytics\")"))
    }
}
