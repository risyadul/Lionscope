package io.github.risyadul.lionscope

import android.app.Activity
import android.content.Context
import android.view.View
import android.view.ViewTreeObserver
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.concurrent.Executor

class StartupTrackerTest {

    private open class FakeActivity : Activity() {
        var changingConfigs = false
        override fun isChangingConfigurations(): Boolean = changingConfigs
    }

    private class SplashActivity : FakeActivity()
    private class MainActivity : FakeActivity()

    /** Mirrors AndroidX `FullyDrawnReporter`: invokes newly added listeners immediately when already reported. */
    private class FakeFullyDrawnReporter(private var reported: Boolean = false) {
        private val listeners = ArrayList<Function0<Unit>>()

        @Suppress("unused")
        fun isFullyDrawnReported(): Boolean = reported

        @Suppress("unused")
        fun addOnReportDrawnListener(callback: Function0<Unit>) {
            if (reported) {
                callback.invoke()
            } else {
                listeners.add(callback)
            }
        }

        fun report() {
            reported = true
            for (listener in listeners.toList()) listener.invoke()
            listeners.clear()
        }
    }

    private class FakeComponentActivity(private val reporter: FakeFullyDrawnReporter) : FakeActivity() {
        @Suppress("unused")
        fun getFullyDrawnReporter(): FakeFullyDrawnReporter = reporter
    }

    private class FakeDrawObserver : DrawObserverPort {
        val listeners = ArrayList<ViewTreeObserver.OnDrawListener>()
        var addCount = 0
        var removeCount = 0

        override fun addOnDrawListener(listener: ViewTreeObserver.OnDrawListener) {
            addCount += 1
            listeners.add(listener)
        }

        override fun removeOnDrawListener(listener: ViewTreeObserver.OnDrawListener) {
            removeCount += 1
            listeners.remove(listener)
        }

        fun dispatchDraw() {
            for (listener in listeners.toList()) listener.onDraw()
        }
    }

    private class FakeDecorView(attached: Boolean) : View(null) {
        private var attachedState = attached
        private val attachListeners = ArrayList<OnAttachStateChangeListener>()
        val preAttachObserver = FakeDrawObserver()
        val attachedObserver = FakeDrawObserver()

        override fun isAttachedToWindow(): Boolean = attachedState

        override fun addOnAttachStateChangeListener(listener: OnAttachStateChangeListener) {
            attachListeners.add(listener)
        }

        override fun removeOnAttachStateChangeListener(listener: OnAttachStateChangeListener) {
            attachListeners.remove(listener)
        }

        fun currentObserver(): FakeDrawObserver = if (attachedState) attachedObserver else preAttachObserver

        fun simulateAttachToWindow() {
            attachedState = true
            for (listener in attachListeners.toList()) {
                listener.onViewAttachedToWindow(this)
            }
        }
    }

    @Test
    fun capturesColdStartPhasesReplaysOnV15WelcomeAndUpdatesOnReportFullyDrawn() {
        val link = FakeLink()
        val main = FakeScheduler()
        var uptime = 1060L
        var wall = 1_792_516_374_860L
        val firstFrameCallbacks = ArrayList<() -> Unit>()
        var fullyDrawnCallback: (() -> Unit)? = null

        val tracker = StartupTracker(
            link = link,
            main = main,
            initializerUptimeMs = 1060L,
            initializerWallMs = 1_792_516_374_860L,
            processStartUptimeMs = 1000L,
            apiLevel = 34,
            uptimeClock = { uptime },
            wallClock = { wall },
            onFirstFrameHook = { _, cb -> firstFrameCallbacks += cb },
            onFullyDrawnHook = { _, cb -> fullyDrawnCallback = cb },
            isForegroundProcessStart = { true },
        )

        // Post-bind runnable executes right after Application.onCreate() finishes.
        uptime = 1180L
        wall = 1_792_516_374_980L
        main.runPosted()

        val activity = FakeActivity()
        uptime = 1210L
        wall = 1_792_516_375_010L
        tracker.onActivityPreCreated(activity, null)

        uptime = 1320L
        tracker.onActivityPostCreated(activity, null)
        tracker.onActivityStarted(activity)
        tracker.onActivityResumed(activity)
        assertEquals(1, firstFrameCallbacks.size)

        // First frame draws BEFORE the TCP link welcomes the SDK.
        uptime = 1410L
        firstFrameCallbacks.removeAt(0)()
        assertTrue("Nothing sent before welcome", link.v15Lines.isEmpty())
        assertEquals(1, tracker.retainedLaunches().size)

        // Older v14 server connects: must NOT send v15 appStartup.
        link.welcome(true, DEVICE_PROTOCOL_V14)
        main.runPosted()
        assertTrue(link.v15Lines.isEmpty())

        // v15 inspect-only link: must NOT send appStartup.
        link.welcome(true, DEVICE_PROTOCOL_V15, inspectOnly = true)
        main.runPosted()
        assertTrue(link.v15Lines.isEmpty())

        // v15 session link connects: replays the completed cold start!
        link.welcome(true, DEVICE_PROTOCOL_V15, inspectOnly = false)
        main.runPosted()
        assertEquals(1, link.v15Lines.size)

        val cold = TestJson.parse(link.v15Lines[0]) as Map<*, *>
        assertEquals("appStartup", cold["type"])
        assertEquals(1.0, cold["runId"])
        assertEquals(1_792_516_374_800.0, cold["ts"])
        assertEquals("cold", cold["launchType"])
        assertEquals("sdk_lifecycle", cold["classificationSource"])
        assertEquals(410.0, cold["ttidMs"])
        assertNull(cold["ttfdMs"])

        val phases = (cold["phases"] as List<*>).map { (it as Map<*, *>)["kind"] }
        assertEquals(
            listOf("process_init", "providers_and_app", "activity_launch", "activity_on_create", "first_frame"),
            phases,
        )

        // Later reportFullyDrawn() (via FullyDrawnReporter callback) sends updated runId=1 with TTFD.
        uptime = 1850L
        fullyDrawnCallback!!.invoke()
        main.runPosted()
        assertEquals(2, link.v15Lines.size)
        val updated = TestJson.parse(link.v15Lines[1]) as Map<*, *>
        assertEquals(1.0, updated["runId"])
        assertEquals(410.0, updated["ttidMs"])
        assertEquals(850.0, updated["ttfdMs"])
        val updatedPhases = (updated["phases"] as List<*>).map { (it as Map<*, *>)["kind"] }
        assertTrue(updatedPhases.contains("to_fully_drawn"))
    }

    @Test
    fun defersFirstFrameDrawListenerUntilDecorViewAttachesOnApi23To25() {
        val link = FakeLink()
        val main = FakeScheduler()
        var uptime = 1050L
        val wall = 1_792_516_375_050L
        val decor = FakeDecorView(attached = false)
        val frontQueue = ArrayList<Runnable>()

        val tracker = StartupTracker(
            link = link,
            main = main,
            initializerUptimeMs = 1050L,
            initializerWallMs = wall,
            processStartUptimeMs = 1000L,
            apiLevel = 23,
            uptimeClock = { uptime },
            wallClock = { wall },
            onFirstFrameHook = { _, onDrawn ->
                AndroidFirstFrameHook.attachToView(
                    decor = decor,
                    onDrawn = onDrawn,
                    observerOf = { decor.currentObserver() },
                    postAtFront = { frontQueue.add(it) },
                )
            },
            onFullyDrawnHook = { _, _ -> },
            isForegroundProcessStart = { true },
        )
        link.welcome(true, DEVICE_PROTOCOL_V15)
        uptime = 1120L
        main.runPosted()

        val activity = FakeActivity()
        uptime = 1150L
        tracker.onActivityCreated(activity, null)
        uptime = 1230L
        tracker.onActivityStarted(activity)
        tracker.onActivityResumed(activity)

        // Pre-attach observer must NOT receive the OnDrawListener (API 23-25 discards it on attach).
        assertEquals(0, decor.preAttachObserver.addCount)
        assertEquals(0, decor.attachedObserver.addCount)

        // Decor view attaches (swapping observers); listener registers on the attached observer.
        decor.simulateAttachToWindow()
        assertEquals(0, decor.preAttachObserver.addCount)
        assertEquals(1, decor.attachedObserver.addCount)

        // First draw fires on the attached observer and posts at front of queue.
        uptime = 1340L
        decor.attachedObserver.dispatchDraw()
        assertEquals(1, frontQueue.size)
        frontQueue.removeAt(0).run()
        assertEquals(1, decor.attachedObserver.removeCount)

        assertEquals(1, link.v15Lines.size)
        val cold = TestJson.parse(link.v15Lines[0]) as Map<*, *>
        assertEquals("cold", cold["launchType"])
        assertEquals(340.0, cold["ttidMs"])
    }

    @Test
    fun usesSingleOsMonotonicOriginForAllMilestonesAndEmittedEpochOnApi35() {
        val link = FakeLink()
        val main = FakeScheduler()
        // Distinct START_TIMESTAMP_LAUNCH (1920) vs Process.getStartUptimeMillis() (2000).
        var uptime = 2050L
        val wall = 1_792_516_375_050L
        val firstFrameCallbacks = ArrayList<() -> Unit>()

        val tracker = StartupTracker(
            link = link,
            main = main,
            initializerUptimeMs = 2050L,
            initializerWallMs = wall,
            processStartUptimeMs = 2000L,
            apiLevel = 35,
            uptimeClock = { uptime },
            wallClock = { wall },
            onFirstFrameHook = { _, cb -> firstFrameCallbacks += cb },
            onFullyDrawnHook = { _, _ -> },
            isForegroundProcessStart = { true },
        )
        link.welcome(true, DEVICE_PROTOCOL_V15)
        uptime = 2190L
        main.runPosted()

        val activity = FakeActivity()
        uptime = 2210L
        tracker.onActivityPreCreated(activity, null)
        uptime = 2260L
        tracker.markMilestone("di_ready")
        main.runPosted()
        uptime = 2310L
        tracker.onActivityPostCreated(activity, null)
        tracker.onActivityStarted(activity)
        tracker.onActivityResumed(activity)
        uptime = 2400L
        firstFrameCallbacks.removeAt(0)()

        tracker.applyOsStartInfo(
            OsStartInfo(
                startType = AppStartupType.COLD,
                originUptimeMs = 1920L,
                bindApplicationMs = 100.0, // uptime 2020
                appOnCreateMs = 180.0,     // uptime 2100
                firstFrameMs = 478.0,      // uptime 2398
                fullyDrawnMs = 820.0,      // uptime 2740
            ),
        )

        val latest = TestJson.parse(link.v15Lines.last()) as Map<*, *>
        assertEquals("application_start_info", latest["classificationSource"])
        // Epoch timestamp is shifted to START_TIMESTAMP_LAUNCH (1920 = 2050 - 130 -> wall - 130).
        assertEquals(1_792_516_374_920.0, latest["ts"])
        assertEquals(478.0, latest["ttidMs"])
        assertEquals(820.0, latest["ttfdMs"])

        val kinds = (latest["phases"] as List<*>).map { (it as Map<*, *>)["kind"] }
        assertTrue(kinds.contains("content_providers"))
        assertTrue(kinds.contains("application_on_create"))
        assertFalse(kinds.contains("providers_and_app"))

        val milestones = (latest["milestones"] as List<*>).associate {
            val m = it as Map<*, *>
            m["name"] as String to m["offsetMs"] as Double
        }
        // Every in-app milestone is relative to 1920 (NOT 2000!), including process_start (+80 ms).
        assertEquals(80.0, milestones["process_start"]!!, 0.01)              // 2000 - 1920
        assertEquals(270.0, milestones["application_on_create_end"]!!, 0.01) // 2190 - 1920
        assertEquals(290.0, milestones["activity_on_create_start"]!!, 0.01)  // 2210 - 1920
        assertEquals(340.0, milestones["di_ready"]!!, 0.01)                  // 2260 - 1920
        assertEquals(390.0, milestones["activity_on_create_end"]!!, 0.01)    // 2310 - 1920
        assertEquals(478.0, milestones["first_frame"]!!, 0.01)
        assertEquals(820.0, milestones["fully_drawn"]!!, 0.01)

        // OS-enriched HOT launch must also rebase activity_restart to OS launch origin.
        tracker.onActivityStopped(activity)
        uptime = 5000L
        tracker.onActivityStarted(activity)
        tracker.onActivityResumed(activity)
        uptime = 5060L
        firstFrameCallbacks.removeAt(0)()
        tracker.applyOsStartInfo(
            OsStartInfo(
                startType = AppStartupType.HOT,
                originUptimeMs = 4950L,
                bindApplicationMs = null,
                appOnCreateMs = null,
                firstFrameMs = 110.0,
                fullyDrawnMs = null,
            ),
        )
        val hotLatest = TestJson.parse(link.v15Lines.last()) as Map<*, *>
        val hotMilestones = (hotLatest["milestones"] as List<*>).associate {
            val m = it as Map<*, *>
            m["name"] as String to m["offsetMs"] as Double
        }
        assertEquals(50.0, hotMilestones["activity_restart"]!!, 0.01) // 5000 - 4950
        assertEquals(110.0, hotMilestones["first_frame"]!!, 0.01)
    }

    @Test
    fun preservesLaunchOriginAcrossRedirectingLauncherActivity() {
        val link = FakeLink()
        val main = FakeScheduler()
        var uptime = 1040L
        var wall = 1_792_516_375_040L
        val firstFrameByActivity = LinkedHashMap<Activity, () -> Unit>()

        val tracker = StartupTracker(
            link = link,
            main = main,
            initializerUptimeMs = 1040L,
            initializerWallMs = wall,
            processStartUptimeMs = 1000L,
            apiLevel = 34,
            uptimeClock = { uptime },
            wallClock = { wall },
            onFirstFrameHook = { act, cb -> firstFrameByActivity[act] = cb },
            onFullyDrawnHook = { _, _ -> },
            isForegroundProcessStart = { true },
        )
        link.welcome(true, DEVICE_PROTOCOL_V15)
        uptime = 1120L
        main.runPosted()

        // SplashActivity starts, redirects to MainActivity, and finishes in onCreate without drawing.
        val splash = SplashActivity()
        uptime = 1150L
        wall = 1_792_516_375_150L
        tracker.onActivityPreCreated(splash, null)
        uptime = 1180L
        tracker.onActivityPostCreated(splash, null)
        tracker.onActivityDestroyed(splash)

        // MainActivity is created, resumed, and draws the first frame.
        val mainAct = MainActivity()
        uptime = 1210L
        wall = 1_792_516_375_210L
        tracker.onActivityPreCreated(mainAct, null)
        uptime = 1310L
        tracker.onActivityPostCreated(mainAct, null)
        tracker.onActivityStarted(mainAct)
        tracker.onActivityResumed(mainAct)
        assertTrue(firstFrameByActivity.containsKey(mainAct))

        uptime = 1420L
        firstFrameByActivity[mainAct]!!.invoke()

        assertEquals(1, link.v15Lines.size)
        val cold = TestJson.parse(link.v15Lines[0]) as Map<*, *>
        assertEquals("cold", cold["launchType"])
        assertEquals(MainActivity::class.java.name, cold["activity"])
        assertEquals(1_792_516_375_000.0, cold["ts"])
        assertEquals(420.0, cold["ttidMs"])
    }

    @Test
    fun backgroundProcessStartExcludesIdleTimeAndReportsInAppIntervalOnly() {
        val link = FakeLink()
        val main = FakeScheduler()
        var uptime = 1050L
        var wall = 1_792_516_375_050L
        val firstFrameCallbacks = ArrayList<() -> Unit>()
        var importanceCalls = 0

        val tracker = StartupTracker(
            link = link,
            main = main,
            initializerUptimeMs = 1050L,
            initializerWallMs = wall,
            processStartUptimeMs = 1000L,
            apiLevel = 34,
            uptimeClock = { uptime },
            wallClock = { wall },
            onFirstFrameHook = { _, cb -> firstFrameCallbacks += cb },
            onFullyDrawnHook = { _, _ -> },
            isForegroundProcessStart = {
                importanceCalls += 1
                false // Started by a background Service.
            },
        )
        // Constructor must NOT perform synchronous Binder IPC on the initializer thread.
        assertEquals(0, importanceCalls)

        // Probe runs asynchronously on the background executor and delivers its advisory result via main.
        val bgTasks = ArrayList<Runnable>()
        tracker.probeProcessImportance(Executor { bgTasks.add(it) })
        assertEquals(1, bgTasks.size)
        assertEquals(0, importanceCalls)
        bgTasks.removeAt(0).run()
        assertEquals(1, importanceCalls)

        link.welcome(true, DEVICE_PROTOCOL_V15)
        uptime = 1120L
        main.runPosted()

        // User opens the app 30 seconds later.
        val activity = MainActivity()
        uptime = 31_000L
        wall = 1_792_516_405_000L
        tracker.onActivityPreCreated(activity, null)
        uptime = 31_120L
        tracker.onActivityPostCreated(activity, null)
        tracker.onActivityStarted(activity)
        tracker.onActivityResumed(activity)
        uptime = 31_210L
        firstFrameCallbacks.removeAt(0)()

        assertEquals(1, link.v15Lines.size)
        val run = TestJson.parse(link.v15Lines[0]) as Map<*, *>
        assertEquals("warm", run["launchType"])
        // Without a foreground OS launch origin, ttidMs stays null so server preserves system Displayed TTID.
        assertNull(run["ttidMs"])
        assertNull(run["ttfdMs"])
        assertEquals(1_792_516_405_000.0, run["ts"])
        val phases = (run["phases"] as List<*>).map { it as Map<*, *> }
        assertEquals(listOf("activity_on_create", "first_frame"), phases.map { it["kind"] })
        assertEquals(120.0, phases[0]["durationMs"] as Double, 0.01)
        assertEquals(90.0, phases[1]["durationMs"] as Double, 0.01)

        // Original timestamps are preserved: if a matching OS COLD record arrives, it corrects the provisional warm.
        tracker.applyOsStartInfo(
            OsStartInfo(
                startType = AppStartupType.COLD,
                originUptimeMs = 950L,
                bindApplicationMs = 70.0,
                appOnCreateMs = 110.0,
                firstFrameMs = 30_260.0,
                fullyDrawnMs = null,
            ),
        )
        val corrected = TestJson.parse(link.v15Lines.last()) as Map<*, *>
        assertEquals("cold", corrected["launchType"])
        assertEquals("application_start_info", corrected["classificationSource"])
        assertEquals(30_260.0, corrected["ttidMs"])
        val correctedKinds = (corrected["phases"] as List<*>).map { (it as Map<*, *>)["kind"] }
        assertTrue(correctedKinds.contains("process_init"))
        assertTrue(correctedKinds.contains("content_providers"))
        assertTrue(correctedKinds.contains("application_on_create"))
    }

    @Test
    fun foregroundStartWithSlowMainThreadOverTwoSecondsStaysCold() {
        val link = FakeLink()
        val main = FakeScheduler()
        var uptime = 1050L
        var wall = 1_792_516_375_050L
        val firstFrameCallbacks = ArrayList<() -> Unit>()

        val tracker = StartupTracker(
            link = link,
            main = main,
            initializerUptimeMs = 1050L,
            initializerWallMs = wall,
            processStartUptimeMs = 1000L,
            apiLevel = 34,
            uptimeClock = { uptime },
            wallClock = { wall },
            onFirstFrameHook = { _, cb -> firstFrameCallbacks += cb },
            onFullyDrawnHook = { _, _ -> },
            isForegroundProcessStart = { true },
        )
        tracker.probeProcessImportance(Executor { it.run() })
        link.welcome(true, DEVICE_PROTOCOL_V15)
        uptime = 1150L
        main.runPosted()

        // Heavy queued main-thread work delays Activity.onCreate by 3.5 seconds (> 2 s) on a foreground cold start.
        val activity = MainActivity()
        uptime = 4650L
        wall = 1_792_516_378_650L
        tracker.onActivityPreCreated(activity, null)
        uptime = 4800L
        tracker.onActivityPostCreated(activity, null)
        tracker.onActivityStarted(activity)
        tracker.onActivityResumed(activity)
        uptime = 4920L
        firstFrameCallbacks.removeAt(0)()

        assertEquals(1, link.v15Lines.size)
        val cold = TestJson.parse(link.v15Lines[0]) as Map<*, *>
        assertEquals("cold", cold["launchType"])
        assertEquals(3920.0, cold["ttidMs"])
        assertEquals(1_792_516_375_000.0, cold["ts"])
    }

    @Test
    fun endsAbandonedLaunchOnBackgroundAndIgnoresOldActivityPreDrawReadinessOnRedirect() {
        val link = FakeLink()
        val main = FakeScheduler()
        var uptime = 1040L
        var wall = 1_792_516_375_040L
        val firstFrameByActivity = LinkedHashMap<Activity, () -> Unit>()

        val tracker = StartupTracker(
            link = link,
            main = main,
            initializerUptimeMs = 1040L,
            initializerWallMs = wall,
            processStartUptimeMs = 1000L,
            apiLevel = 34,
            uptimeClock = { uptime },
            wallClock = { wall },
            onFirstFrameHook = { act, cb -> firstFrameByActivity[act] = cb },
            onFullyDrawnHook = ReflectiveFullyDrawnHook::attach,
            isForegroundProcessStart = { true },
        )
        link.welcome(true, DEVICE_PROTOCOL_V15)
        uptime = 1100L
        main.runPosted()

        // Part 1: Activity A starts cold launch, never draws, and app goes to background (abandoned).
        val abandoned = SplashActivity()
        uptime = 1150L
        tracker.onActivityPreCreated(abandoned, null)
        tracker.onActivityPostCreated(abandoned, null)
        tracker.onActivityStarted(abandoned)
        tracker.onActivityResumed(abandoned)
        uptime = 1200L
        tracker.onActivityStopped(abandoned)
        assertTrue("Abandoned undrawn launch must not publish", link.v15Lines.isEmpty())

        // Later foreground entry creates Activity B -> must be a fresh WARM run, not absorbed into the abandoned cold run.
        val reporterB = FakeFullyDrawnReporter(reported = false)
        val splashB = FakeComponentActivity(reporterB)
        uptime = 8000L
        wall = 1_792_516_382_000L
        tracker.onActivityPreCreated(splashB, null)
        uptime = 8040L
        tracker.onActivityPostCreated(splashB, null)
        tracker.onActivityStarted(splashB)
        tracker.onActivityResumed(splashB)

        // Part 2: Redirect where old Activity's FullyDrawnReporter fires BEFORE destination Activity draws!
        uptime = 8050L
        reporterB.report()
        main.runPosted()

        val dest = MainActivity()
        uptime = 8080L
        tracker.onActivityPreCreated(dest, null)
        uptime = 8130L
        tracker.onActivityPostCreated(dest, null)
        tracker.onActivityStarted(dest)
        tracker.onActivityResumed(dest)
        uptime = 8210L
        firstFrameByActivity[dest]!!.invoke()

        assertEquals(1, link.v15Lines.size)
        val warm = TestJson.parse(link.v15Lines[0]) as Map<*, *>
        assertEquals("warm", warm["launchType"])
        assertEquals(MainActivity::class.java.name, warm["activity"])
        assertEquals(1_792_516_382_000.0, warm["ts"])
        assertEquals(210.0, warm["ttidMs"])
        assertNull("Pre-draw FullyDrawn from redirecting Activity must not apply to destination Activity", warm["ttfdMs"])
    }

    @Test
    fun capturesLatePlatformOnlyReportFullyDrawnViaPostFrameBackoffRefresh() {
        val link = FakeLink()
        val main = FakeScheduler()
        var uptime = 1000L
        val wall = 1_792_516_375_000L
        val firstFrameCallbacks = ArrayList<() -> Unit>()
        val bgExecutorQueue = ArrayList<Runnable>()
        var platformFullyDrawnMs: Double? = null
        var fetchExecutions = 0

        lateinit var tracker: StartupTracker
        tracker = StartupTracker(
            link = link,
            main = main,
            initializerUptimeMs = 1000L,
            initializerWallMs = wall,
            processStartUptimeMs = 1000L,
            apiLevel = 35,
            uptimeClock = { uptime },
            wallClock = { wall },
            onFirstFrameHook = { _, cb -> firstFrameCallbacks += cb },
            onFullyDrawnHook = { _, _ -> },
            onRequestOsStartInfoRefresh = {
                // Simulates Api35StartInfo.fetchRecent executing on the background executor and posting back to main.
                bgExecutorQueue.add(Runnable {
                    fetchExecutions += 1
                    val snapshot = OsStartInfo(
                        startType = AppStartupType.COLD,
                        originUptimeMs = 980L,
                        bindApplicationMs = 40.0,
                        appOnCreateMs = 80.0,
                        firstFrameMs = 270.0,
                        fullyDrawnMs = platformFullyDrawnMs,
                    )
                    main.post(Runnable { tracker.applyOsStartInfo(snapshot) })
                })
            },
        )
        link.welcome(true, DEVICE_PROTOCOL_V15)
        main.runPosted()

        val activity = MainActivity()
        tracker.onActivityPreCreated(activity, null)
        uptime = 1100L
        tracker.onActivityPostCreated(activity, null)
        tracker.onActivityStarted(activity)
        tracker.onActivityResumed(activity)
        uptime = 1250L
        firstFrameCallbacks.removeAt(0)()

        // Initial post-frame fetch executes before plain Activity.reportFullyDrawn() has run -> ttfdMs is still null.
        assertEquals(1, bgExecutorQueue.size)
        bgExecutorQueue.removeAt(0).run()
        main.runPosted()
        assertEquals(1, fetchExecutions)
        assertNull((TestJson.parse(link.v15Lines.last()) as Map<*, *>)["ttfdMs"])
        assertEquals(1, main.delayed.size)

        // Plain Activity.reportFullyDrawn() runs 1 s later (no FullyDrawnReporter / Lionscope.reportFullyDrawn hook).
        platformFullyDrawnMs = 1480.0
        main.runDelayed()
        assertEquals(1, bgExecutorQueue.size)
        bgExecutorQueue.removeAt(0).run()
        main.runPosted()

        assertEquals(2, fetchExecutions)
        val updated = TestJson.parse(link.v15Lines.last()) as Map<*, *>
        assertEquals(1480.0, updated["ttfdMs"])

        // Once TTFD is captured, the next delayed tick stops scheduling further refreshes.
        main.runDelayed()
        assertEquals(0, bgExecutorQueue.size)
        assertEquals(0, main.delayed.size)
        assertEquals(2, fetchExecutions)
    }

    @Test
    fun ignoresAlreadyReportedFullyDrawnAndStaleCallbacksFromOlderActivities() {
        val link = FakeLink()
        val main = FakeScheduler()
        var uptime = 1000L
        var wall = 1_792_516_375_000L
        val firstFrameCallbacks = ArrayList<() -> Unit>()

        val tracker = StartupTracker(
            link = link,
            main = main,
            initializerUptimeMs = 1000L,
            initializerWallMs = wall,
            processStartUptimeMs = 1000L,
            apiLevel = 34,
            uptimeClock = { uptime },
            wallClock = { wall },
            onFirstFrameHook = { _, cb -> firstFrameCallbacks += cb },
            // Exercise the real ReflectiveFullyDrawnHook against FakeComponentActivity!
            onFullyDrawnHook = ReflectiveFullyDrawnHook::attach,
            isForegroundProcessStart = { true },
        )
        link.welcome(true, DEVICE_PROTOCOL_V15)
        main.runPosted()

        // Cold start on Activity A: reports fully drawn during run 1.
        val reporterA = FakeFullyDrawnReporter(reported = false)
        val activityA = FakeComponentActivity(reporterA)
        tracker.onActivityPreCreated(activityA, null)
        uptime = 1100L
        tracker.onActivityPostCreated(activityA, null)
        tracker.onActivityStarted(activityA)
        tracker.onActivityResumed(activityA)
        uptime = 1200L
        firstFrameCallbacks.removeAt(0)()
        uptime = 1500L
        reporterA.report()
        main.runPosted()

        val cold = TestJson.parse(link.v15Lines.last()) as Map<*, *>
        assertEquals(1.0, cold["runId"])
        assertEquals(500.0, cold["ttfdMs"])

        // Background and return to the SAME Activity A (HOT start): reporterA already reported -> must NOT manufacture TTFD.
        tracker.onActivityStopped(activityA)
        uptime = 5000L
        wall = 1_792_516_379_000L
        tracker.onActivityStarted(activityA)
        tracker.onActivityResumed(activityA)
        main.runPosted()
        uptime = 5060L
        firstFrameCallbacks.removeAt(0)()
        main.runPosted()

        val hot = TestJson.parse(link.v15Lines.last()) as Map<*, *>
        assertEquals(2.0, hot["runId"])
        assertEquals("hot", hot["launchType"])
        assertEquals(60.0, hot["ttidMs"])
        assertNull("Already-reported FullyDrawnReporter must not manufacture TTFD on hot start", hot["ttfdMs"])

        // Delayed callback from an older Activity B must NOT corrupt a newer run C.
        tracker.onActivityStopped(activityA)
        val reporterB = FakeFullyDrawnReporter(reported = false)
        val activityB = FakeComponentActivity(reporterB)
        uptime = 8000L
        wall = 1_792_516_382_000L
        tracker.onActivityPreCreated(activityB, null)
        uptime = 8050L
        tracker.onActivityPostCreated(activityB, null)
        tracker.onActivityStarted(activityB)
        tracker.onActivityResumed(activityB)
        uptime = 8100L
        firstFrameCallbacks.removeAt(0)()

        // Background and start a brand-new WARM launch on Activity C (reporterC never reports).
        tracker.onActivityStopped(activityB)
        val reporterC = FakeFullyDrawnReporter(reported = false)
        val activityC = FakeComponentActivity(reporterC)
        uptime = 12_000L
        wall = 1_792_516_386_000L
        tracker.onActivityPreCreated(activityC, null)
        uptime = 12_080L
        tracker.onActivityPostCreated(activityC, null)
        tracker.onActivityStarted(activityC)
        tracker.onActivityResumed(activityC)
        uptime = 12_150L
        firstFrameCallbacks.removeAt(0)()

        // Old Activity B fires a delayed reportFullyDrawn now!
        uptime = 12_500L
        reporterB.report()
        main.runPosted()

        val warmC = TestJson.parse(link.v15Lines.last()) as Map<*, *>
        assertEquals(4.0, warmC["runId"])
        assertNull("Delayed callback from older Activity must not attach TTFD to current run", warmC["ttfdMs"])
    }

    @Test
    fun matchesApi35OsStartInfoAcrossWarmLaunchesRefreshesAfterReadyAndRunsOffMainThread() {
        val link = FakeLink()
        val main = FakeScheduler()
        var uptime = 1000L
        var wall = 1_792_516_375_000L
        val firstFrameCallbacks = ArrayList<() -> Unit>()
        var refreshRequests = 0

        val tracker = StartupTracker(
            link = link,
            main = main,
            initializerUptimeMs = 1000L,
            initializerWallMs = wall,
            processStartUptimeMs = 1000L,
            apiLevel = 35,
            uptimeClock = { uptime },
            wallClock = { wall },
            onFirstFrameHook = { _, cb -> firstFrameCallbacks += cb },
            onFullyDrawnHook = { _, _ -> },
            isForegroundProcessStart = { true },
            onRequestOsStartInfoRefresh = { refreshRequests += 1 },
        )
        link.welcome(true, DEVICE_PROTOCOL_V15)
        main.runPosted()

        // Run 1: COLD launch.
        val first = MainActivity()
        tracker.onActivityPreCreated(first, null)
        uptime = 1100L
        tracker.onActivityPostCreated(first, null)
        tracker.onActivityStarted(first)
        tracker.onActivityResumed(first)
        uptime = 1250L
        firstFrameCallbacks.removeAt(0)()
        assertEquals(1, refreshRequests)
        tracker.applyOsStartInfo(
            OsStartInfo(
                startType = AppStartupType.COLD,
                originUptimeMs = 980L,
                bindApplicationMs = 40.0,
                appOnCreateMs = 80.0,
                firstFrameMs = 270.0,
                fullyDrawnMs = null,
            ),
        )

        // Background, destroy, then Run 2: WARM launch.
        tracker.onActivityStopped(first)
        tracker.onActivityDestroyed(first)
        val second = MainActivity()
        uptime = 9000L
        wall = 1_792_516_383_000L
        tracker.onActivityPreCreated(second, null)
        uptime = 9100L
        tracker.onActivityPostCreated(second, null)
        tracker.onActivityStarted(second)
        tracker.onActivityResumed(second)
        uptime = 9200L
        firstFrameCallbacks.removeAt(0)()
        assertEquals(2, refreshRequests)

        // OS StartInfo for Run 2 (WARM) arrives and must bind to runId=2 (not be ignored as non-run-1).
        tracker.applyOsStartInfo(
            OsStartInfo(
                startType = AppStartupType.WARM,
                originUptimeMs = 8950L,
                bindApplicationMs = null,
                appOnCreateMs = null,
                firstFrameMs = 250.0,
                fullyDrawnMs = null,
            ),
        )
        val warmWithOs = TestJson.parse(link.v15Lines.last()) as Map<*, *>
        assertEquals(2.0, warmWithOs["runId"])
        assertEquals("application_start_info", warmWithOs["classificationSource"])
        assertEquals(250.0, warmWithOs["ttidMs"])
        assertEquals(1_792_516_382_950.0, warmWithOs["ts"])

        // Late reportFullyDrawn triggers OS refresh, and refreshed OS record updates runId=2 with fullyDrawnMs.
        uptime = 9650L
        tracker.reportFullyDrawn()
        main.runPosted()
        assertEquals(3, refreshRequests)
        tracker.applyOsStartInfo(
            OsStartInfo(
                startType = AppStartupType.WARM,
                originUptimeMs = 8950L,
                bindApplicationMs = null,
                appOnCreateMs = null,
                firstFrameMs = 250.0,
                fullyDrawnMs = 705.0,
            ),
        )
        val warmRefreshed = TestJson.parse(link.v15Lines.last()) as Map<*, *>
        assertEquals(2.0, warmRefreshed["runId"])
        assertEquals(705.0, warmRefreshed["ttfdMs"])

        // observeSystemStartInfo dispatches to the background executor rather than running synchronously on caller thread.
        val queued = ArrayList<Runnable>()
        val deferredExecutor = Executor { runnable -> queued.add(runnable) }
        val dummyContext = MainActivity() as Context
        tracker.observeSystemStartInfo(dummyContext, deferredExecutor)
        assertEquals("ActivityManager history/listener registration must run on background executor", 1, queued.size)
    }

    @Test
    fun classifiesWarmAndHotLaunchesAfterBackgroundTransition() {
        val link = FakeLink()
        val main = FakeScheduler()
        var uptime = 1000L
        var wall = 1_792_516_375_000L
        val firstFrameCallbacks = ArrayList<() -> Unit>()

        val tracker = StartupTracker(
            link = link,
            main = main,
            initializerUptimeMs = 1000L,
            initializerWallMs = wall,
            processStartUptimeMs = 1000L,
            apiLevel = 34,
            uptimeClock = { uptime },
            wallClock = { wall },
            onFirstFrameHook = { _, cb -> firstFrameCallbacks += cb },
            onFullyDrawnHook = { _, _ -> },
            isForegroundProcessStart = { true },
        )
        link.welcome(true, DEVICE_PROTOCOL_V15)
        main.runPosted()

        // Cold start completes.
        val first = FakeActivity()
        tracker.onActivityPreCreated(first, null)
        uptime = 1100L
        tracker.onActivityPostCreated(first, null)
        tracker.onActivityStarted(first)
        tracker.onActivityResumed(first)
        uptime = 1200L
        firstFrameCallbacks.removeAt(0)()
        assertEquals("cold", (TestJson.parse(link.v15Lines.last()) as Map<*, *>)["launchType"])

        // Configuration change (rotation) must NOT enter background or trigger a warm/hot startup.
        first.changingConfigs = true
        tracker.onActivityStopped(first)
        val rotated = FakeActivity()
        tracker.onActivityPreCreated(rotated, null)
        tracker.onActivityPostCreated(rotated, null)
        tracker.onActivityStarted(rotated)
        tracker.onActivityResumed(rotated)
        assertEquals(0, firstFrameCallbacks.size)

        // Go to background (not a config change), then return to existing Activity -> HOT start.
        rotated.changingConfigs = false
        tracker.onActivityStopped(rotated)
        uptime = 5000L
        wall = 1_792_516_379_000L
        tracker.onActivityStarted(rotated)
        tracker.onActivityResumed(rotated)
        assertEquals(1, firstFrameCallbacks.size)
        uptime = 5055L
        firstFrameCallbacks.removeAt(0)()
        val hot = TestJson.parse(link.v15Lines.last()) as Map<*, *>
        assertEquals("hot", hot["launchType"])
        assertEquals(55.0, hot["ttidMs"])

        // Go to background again, destroy Activity, then create a new Activity -> WARM start.
        tracker.onActivityStopped(rotated)
        tracker.onActivityDestroyed(rotated)
        val recreated = FakeActivity()
        uptime = 9000L
        wall = 1_792_516_383_000L
        tracker.onActivityPreCreated(recreated, null)
        uptime = 9110L
        tracker.onActivityPostCreated(recreated, null)
        tracker.onActivityStarted(recreated)
        tracker.onActivityResumed(recreated)
        assertEquals(1, firstFrameCallbacks.size)
        uptime = 9190L
        firstFrameCallbacks.removeAt(0)()
        val warm = TestJson.parse(link.v15Lines.last()) as Map<*, *>
        assertEquals("warm", warm["launchType"])
        assertEquals(190.0, warm["ttidMs"])
        assertEquals(listOf("activity_on_create", "first_frame"), (warm["phases"] as List<*>).map { (it as Map<*, *>)["kind"] })
    }

    @Test
    fun abandonedLaunchDrawListenerDoesNotPublishAfterBackgroundTransition() {
        val link = FakeLink()
        val main = FakeScheduler()
        var uptime = 1000L
        var wall = 1_792_516_375_000L
        val firstFrameCallbacks = ArrayList<() -> Unit>()

        val tracker = StartupTracker(
            link = link,
            main = main,
            initializerUptimeMs = 1000L,
            initializerWallMs = wall,
            processStartUptimeMs = 1000L,
            apiLevel = 34,
            uptimeClock = { uptime },
            wallClock = { wall },
            onFirstFrameHook = { _, cb -> firstFrameCallbacks += cb },
            onFullyDrawnHook = { _, _ -> },
            isForegroundProcessStart = { true },
        )
        link.welcome(true, DEVICE_PROTOCOL_V15)
        main.runPosted()

        // Launch 1 hooks a first-frame listener on Activity A, then goes to background before drawing.
        val activityA = MainActivity()
        tracker.onActivityPreCreated(activityA, null)
        uptime = 1100L
        tracker.onActivityPostCreated(activityA, null)
        tracker.onActivityStarted(activityA)
        tracker.onActivityResumed(activityA)
        assertEquals(1, firstFrameCallbacks.size)
        val abandonedDrawCallback = firstFrameCallbacks.removeAt(0)

        tracker.onActivityStopped(activityA)

        // User returns to Activity A -> starts HOT launch (runId = 2) and hooks a second listener.
        uptime = 5000L
        wall = 1_792_516_379_000L
        tracker.onActivityStarted(activityA)
        tracker.onActivityResumed(activityA)
        assertEquals(1, firstFrameCallbacks.size)
        val returningDrawCallback = firstFrameCallbacks.removeAt(0)

        // Both the stale abandoned listener AND the returning listener fire on the next draw.
        uptime = 5045L
        abandonedDrawCallback()
        returningDrawCallback()
        main.runPosted()

        assertEquals(1, link.v15Lines.size)
        val published = TestJson.parse(link.v15Lines.single()) as Map<*, *>
        assertEquals(2.0, published["runId"])
        assertEquals("hot", published["launchType"])
        assertEquals(45.0, published["ttidMs"])
    }

    @Test
    fun lateBackgroundImportanceSampleCapturedBeforeActivityCreateReclassifiesRun1() {
        val link = FakeLink()
        val main = FakeScheduler()
        var uptime = 1000L
        var wall = 1_792_516_375_000L
        val firstFrameCallbacks = ArrayList<() -> Unit>()
        val probeTasks = ArrayList<Runnable>()

        val tracker = StartupTracker(
            link = link,
            main = main,
            initializerUptimeMs = 1000L,
            initializerWallMs = wall,
            processStartUptimeMs = 1000L,
            apiLevel = 34,
            uptimeClock = { uptime },
            wallClock = { wall },
            onFirstFrameHook = { _, cb -> firstFrameCallbacks += cb },
            onFullyDrawnHook = { _, _ -> },
            isForegroundProcessStart = { false },
        )
        link.welcome(true, DEVICE_PROTOCOL_V15)
        main.runPosted()

        // Start background importance probe; background thread samples `foreground=false` at t=1050 (BEFORE Activity create).
        tracker.probeProcessImportance(Executor { probeTasks += it })
        uptime = 1050L
        probeTasks.removeAt(0).run() // posts result to `main`, not delivered yet!

        // Activity is created and draws its first frame BEFORE the probe's posted runnable reaches the main thread.
        val activity = MainActivity()
        uptime = 30_000L
        wall = 1_792_516_404_000L
        tracker.onActivityPreCreated(activity, null)
        uptime = 30_120L
        wall = 1_792_516_404_120L
        tracker.onActivityPostCreated(activity, null)
        tracker.onActivityStarted(activity)
        tracker.onActivityResumed(activity)
        uptime = 30_240L
        wall = 1_792_516_404_240L
        firstFrameCallbacks.removeAt(0)()

        // Initial publish assumed cold before the probe result arrived on main.
        val initial = TestJson.parse(link.v15Lines.last()) as Map<*, *>
        assertEquals("cold", initial["launchType"])

        // Now deliver the posted probe result on main: because it was sampled BEFORE Activity create (1050 < 30000),
        // it must provisionally reclassify run 1 to warm with ttidMs=null and re-publish.
        main.runPosted()
        val reclassified = TestJson.parse(link.v15Lines.last()) as Map<*, *>
        assertEquals(1.0, reclassified["runId"])
        assertEquals("warm", reclassified["launchType"])
        assertNull("Provisional warm without foreground OS origin must keep ttidMs=null", reclassified["ttidMs"])
        assertEquals(1_792_516_404_000.0, reclassified["ts"])

        // Contrast: a probe sampled AFTER Activity create (e.g. app briefly backgrounded later) must NOT reclassify run 1.
        val link2 = FakeLink()
        val main2 = FakeScheduler()
        var uptime2 = 1000L
        var wall2 = 1_792_516_375_000L
        val draw2 = ArrayList<() -> Unit>()
        val probe2 = ArrayList<Runnable>()
        val tracker2 = StartupTracker(
            link = link2,
            main = main2,
            initializerUptimeMs = 1000L,
            initializerWallMs = wall2,
            processStartUptimeMs = 1000L,
            apiLevel = 34,
            uptimeClock = { uptime2 },
            wallClock = { wall2 },
            onFirstFrameHook = { _, cb -> draw2 += cb },
            onFullyDrawnHook = { _, _ -> },
            isForegroundProcessStart = { false },
        )
        link2.welcome(true, DEVICE_PROTOCOL_V15)
        main2.runPosted()
        tracker2.probeProcessImportance(Executor { probe2 += it })

        // Activity creates at t=1050, BEFORE the probe thread even samples at t=1100.
        val activity2 = MainActivity()
        uptime2 = 1050L
        tracker2.onActivityPreCreated(activity2, null)
        uptime2 = 1100L
        probe2.removeAt(0).run()
        tracker2.onActivityPostCreated(activity2, null)
        tracker2.onActivityStarted(activity2)
        tracker2.onActivityResumed(activity2)
        uptime2 = 1200L
        draw2.removeAt(0)()
        main2.runPosted()

        val stayedCold = TestJson.parse(link2.v15Lines.last()) as Map<*, *>
        assertEquals("Sample taken at or after Activity create must not reclassify run 1", "cold", stayedCold["launchType"])
        assertEquals(200.0, stayedCold["ttidMs"])
    }

    @Test
    fun newUndrawnLaunchInvalidatesPostFrameOsRefreshRetriesAndScheduleCoversFull60sWindow() {
        assertEquals(60_000L, StartupTracker.POST_FRAME_REFRESH_DELAYS_MS.sum())

        val link = FakeLink()
        val main = FakeScheduler()
        var uptime = 1000L
        var wall = 1_792_516_375_000L
        val firstFrameCallbacks = ArrayList<() -> Unit>()
        var refreshCalls = 0

        val tracker = StartupTracker(
            link = link,
            main = main,
            initializerUptimeMs = 1000L,
            initializerWallMs = wall,
            processStartUptimeMs = 1000L,
            apiLevel = 35,
            uptimeClock = { uptime },
            wallClock = { wall },
            onFirstFrameHook = { _, cb -> firstFrameCallbacks += cb },
            onFullyDrawnHook = { _, _ -> },
            isForegroundProcessStart = { true },
            onRequestOsStartInfoRefresh = { refreshCalls += 1 },
        )
        link.welcome(true, DEVICE_PROTOCOL_V15)
        main.runPosted()

        // Cold launch completes first frame and schedules bounded post-frame OS refresh retries.
        val first = MainActivity()
        tracker.onActivityPreCreated(first, null)
        uptime = 1100L
        tracker.onActivityPostCreated(first, null)
        tracker.onActivityStarted(first)
        tracker.onActivityResumed(first)
        uptime = 1250L
        firstFrameCallbacks.removeAt(0)()
        assertEquals(1, refreshCalls)
        assertEquals(1, main.delayed.size)

        // Go to background and begin a new WARM launch that has NOT drawn yet.
        tracker.onActivityStopped(first)
        tracker.onActivityDestroyed(first)
        val second = MainActivity()
        uptime = 5000L
        wall = 1_792_516_379_000L
        tracker.onActivityPreCreated(second, null)

        // Delayed retry from the previous launch fires while the new launch is still undrawn -> must NOT poll.
        main.runDelayed()
        assertEquals("Old post-frame refresh retry must stop once a new launch begins", 1, refreshCalls)
        assertEquals("No further retries should be scheduled for the superseded launch", 0, main.delayed.size)
    }

    @Test
    fun holdsTransmissionUntilProcStatProbeSettlesOrTimesOutWithoutBackfill() {
        // Process comm with spaces and parentheses: must anchor on the LAST ')'.
        val statLine =
            "4242 (shop (beta) app) S 1 4242 4242 0 -1 1077936128 1234 0 0 0 15 8 0 0 20 0 12 0 987654 1000000 5000"
        assertEquals(987654L, AndroidProcStat.parseStartTicks(statLine))
        assertNull(AndroidProcStat.parseStartTicks("malformed line"))

        // Case 1: Link welcomes BEFORE the probe finishes -> nothing is sent tokenless; once probe finishes,
        // the launch is transmitted WITH processStartTicks and keeps it across reconnect replay.
        val link = FakeLink()
        val main = FakeScheduler()
        var uptime = 1000L
        val wall = 1_792_516_375_000L
        val firstFrameCallbacks = ArrayList<() -> Unit>()
        val probeTasks = ArrayList<Runnable>()

        val tracker = StartupTracker(
            link = link,
            main = main,
            initializerUptimeMs = 1000L,
            initializerWallMs = wall,
            processStartUptimeMs = 1000L,
            apiLevel = 34,
            uptimeClock = { uptime },
            wallClock = { wall },
            onFirstFrameHook = { _, cb -> firstFrameCallbacks += cb },
            onFullyDrawnHook = { _, _ -> },
            isForegroundProcessStart = { true },
            readProcessStartTicks = { 987654L },
        )

        tracker.probeProcessStartTicks(Executor { probeTasks += it })
        link.welcome(true, DEVICE_PROTOCOL_V15)
        main.runPosted()

        val first = MainActivity()
        tracker.onActivityPreCreated(first, null)
        uptime = 1100L
        tracker.onActivityPostCreated(first, null)
        tracker.onActivityStarted(first)
        tracker.onActivityResumed(first)
        uptime = 1220L
        firstFrameCallbacks.removeAt(0)()
        assertTrue("Must not transmit tokenless while /proc/self/stat probe is pending", link.v15Lines.isEmpty())

        // Probe finishes -> transmits once WITH processStartTicks (never tokenless first).
        probeTasks.removeAt(0).run()
        main.runPosted()
        assertEquals(1, link.v15Lines.size)
        assertEquals(987654.0, (TestJson.parse(link.v15Lines.single()) as Map<*, *>)["processStartTicks"])

        // Disconnect and reconnect -> replay carries the exact same processStartTicks.
        link.welcome(false)
        main.runPosted()
        link.welcome(true, DEVICE_PROTOCOL_V15)
        main.runPosted()
        assertEquals(2, link.v15Lines.size)
        assertEquals(987654.0, (TestJson.parse(link.v15Lines.last()) as Map<*, *>)["processStartTicks"])

        // Case 2: Probe times out after 500 ms -> transmits tokenless once and NEVER backfills if probe finishes late.
        val link2 = FakeLink()
        val main2 = FakeScheduler()
        var uptime2 = 1000L
        val draw2 = ArrayList<() -> Unit>()
        val probe2 = ArrayList<Runnable>()
        val tracker2 = StartupTracker(
            link = link2,
            main = main2,
            initializerUptimeMs = 1000L,
            initializerWallMs = wall,
            processStartUptimeMs = 1000L,
            apiLevel = 34,
            uptimeClock = { uptime2 },
            wallClock = { wall },
            onFirstFrameHook = { _, cb -> draw2 += cb },
            onFullyDrawnHook = { _, _ -> },
            isForegroundProcessStart = { true },
            readProcessStartTicks = { 555_555L },
        )
        tracker2.probeProcessStartTicks(Executor { probe2 += it })
        link2.welcome(true, DEVICE_PROTOCOL_V15)
        main2.runPosted()

        val act2 = MainActivity()
        tracker2.onActivityPreCreated(act2, null)
        uptime2 = 1100L
        tracker2.onActivityPostCreated(act2, null)
        tracker2.onActivityStarted(act2)
        tracker2.onActivityResumed(act2)
        uptime2 = 1200L
        draw2.removeAt(0)()
        assertTrue(link2.v15Lines.isEmpty())

        // 500 ms timeout fires -> transmits tokenless.
        assertEquals(StartupTracker.PROCESS_START_TICKS_TIMEOUT_MS, main2.delayed.single().second)
        main2.runDelayed()
        assertEquals(1, link2.v15Lines.size)
        assertNull((TestJson.parse(link2.v15Lines.single()) as Map<*, *>)["processStartTicks"])

        // Late probe completes after timeout -> must NOT backfill or re-send!
        probe2.removeAt(0).run()
        main2.runPosted()
        assertEquals("Late probe after timeout must never backfill", 1, link2.v15Lines.size)
        assertNull(tracker2.retainedLaunches().single().processStartTicks)
    }

    @Test
    fun emitsStableRandomProcessInstanceIdAndMonotonicRevisionWithLatestOnlyReplay() {
        val link1 = FakeLink()
        val main1 = FakeScheduler()
        var uptime1 = 1000L
        val wall = 1_792_516_375_000L
        val draw1 = ArrayList<() -> Unit>()
        val tracker1 = StartupTracker(
            link = link1,
            main = main1,
            initializerUptimeMs = 1000L,
            initializerWallMs = wall,
            processStartUptimeMs = 1000L,
            apiLevel = 34,
            uptimeClock = { uptime1 },
            wallClock = { wall },
            onFirstFrameHook = { _, cb -> draw1 += cb },
            onFullyDrawnHook = { _, _ -> },
            isForegroundProcessStart = { true },
            readProcessStartTicks = { null },
        )
        link1.welcome(true, DEVICE_PROTOCOL_V15)
        main1.runPosted()

        val act1 = MainActivity()
        tracker1.onActivityPreCreated(act1, null)
        uptime1 = 1050L
        tracker1.onActivityPostCreated(act1, null)
        tracker1.onActivityStarted(act1)
        tracker1.onActivityResumed(act1)
        uptime1 = 1200L
        draw1.removeAt(0)()

        val firstMsg = TestJson.parse(link1.v15Lines.single()) as Map<*, *>
        val instanceId1 = firstMsg["processInstanceId"] as String
        assertTrue("Expected 16-hex-char 64-bit id, got $instanceId1", Regex("^[0-9a-f]{16}$").matches(instanceId1))
        assertEquals(1.0, firstMsg["revision"])
        assertNull(firstMsg["ttfdMs"])

        // reportFullyDrawn() advances revision to 2 with the exact same processInstanceId.
        uptime1 = 1650L
        tracker1.reportFullyDrawn()
        main1.runPosted()
        assertEquals(2, link1.v15Lines.size)
        val secondMsg = TestJson.parse(link1.v15Lines.last()) as Map<*, *>
        assertEquals(instanceId1, secondMsg["processInstanceId"])
        assertEquals(2.0, secondMsg["revision"])
        assertEquals(650.0, secondMsg["ttfdMs"])

        // Reconnect replays ONLY the latest state (revision 2 with TTFD, never revision 1).
        link1.v15Lines.clear()
        link1.welcome(false)
        main1.runPosted()
        link1.welcome(true, DEVICE_PROTOCOL_V15)
        main1.runPosted()
        assertEquals(1, link1.v15Lines.size)
        val replayed = TestJson.parse(link1.v15Lines.single()) as Map<*, *>
        assertEquals(instanceId1, replayed["processInstanceId"])
        assertEquals(2.0, replayed["revision"])
        assertEquals(650.0, replayed["ttfdMs"])

        // A second process generates a distinct processInstanceId.
        val link2 = FakeLink()
        val main2 = FakeScheduler()
        val draw2 = ArrayList<() -> Unit>()
        val tracker2 = StartupTracker(
            link = link2,
            main = main2,
            initializerUptimeMs = 2000L,
            initializerWallMs = wall + 1000L,
            processStartUptimeMs = 2000L,
            apiLevel = 34,
            uptimeClock = { 2100L },
            wallClock = { wall + 1100L },
            onFirstFrameHook = { _, cb -> draw2 += cb },
            onFullyDrawnHook = { _, _ -> },
            isForegroundProcessStart = { true },
            readProcessStartTicks = { null },
        )
        link2.welcome(true, DEVICE_PROTOCOL_V15)
        main2.runPosted()
        val act2 = MainActivity()
        tracker2.onActivityPreCreated(act2, null)
        tracker2.onActivityPostCreated(act2, null)
        tracker2.onActivityStarted(act2)
        tracker2.onActivityResumed(act2)
        draw2.removeAt(0)()
        val instanceId2 = (TestJson.parse(link2.v15Lines.single()) as Map<*, *>)["processInstanceId"] as String
        assertTrue(Regex("^[0-9a-f]{16}$").matches(instanceId2))
        assertTrue("Distinct processes must produce distinct processInstanceIds", instanceId1 != instanceId2)
    }

    @Test
    fun appStartupIsAllowedOnUnprovenLinksLikeOtherProfilingStreams() {
        val line = DeviceMessages.appStartup(
            runId = 1,
            ts = 1_792_516_375_000L,
            launchType = AppStartupType.COLD,
            classificationSource = AppStartupClassificationSource.SDK_LIFECYCLE,
            activity = "com.example.shop.MainActivity",
            ttidMs = 200.0,
            ttfdMs = null,
            phases = emptyList(),
            milestones = emptyList(),
        )
        assertTrue(UnprovenType.allows(line))
    }
}
