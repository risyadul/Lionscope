package io.github.risyadul.lionscope

import android.app.Application
import android.content.Context
import android.content.pm.ApplicationInfo
import android.hardware.display.DisplayManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.Process
import android.os.SystemClock
import android.util.Log
import android.view.Display
import androidx.navigation.NavController
import io.github.risyadul.lionscope.probe.AssetMethodLabelResolver
import io.github.risyadul.lionscope.probe.TimelineRecorder
import java.lang.ref.WeakReference

internal const val LOG_TAG = "Lionscope"
internal const val DEFAULT_REFRESH_RATE_HZ = 60.0
private const val INSPECT_ERROR_SIZE_HINT = 64

/** Wires the trackers to the device link; installed at most once per process. */
internal object LionscopeRuntime {

    private var link: DeviceLink? = null

    @Volatile
    private var screenTracker: ScreenTracker? = null

    @Volatile
    private var mainScheduler: MainScheduler? = null

    @Volatile
    private var startupTracker: StartupTracker? = null

    /** Created on the main thread by the first [trackNavigation]. */
    private var navigation: NavigationTracker? = null

    /** Entry point for the initializer and [Lionscope.install]. Contains every failure, including errors. */
    fun installIfEligible(
        context: Context,
        initializerUptimeMs: Long = SystemClock.uptimeMillis(),
        initializerWallMs: Long = System.currentTimeMillis(),
        processName: () -> String? = ProcessInfo::currentProcessName,
    ) {
        try {
            val app = context.applicationContext as? Application ?: return
            if (app.applicationInfo.flags and ApplicationInfo.FLAG_DEBUGGABLE == 0) {
                TimelineRecorder.shared.markIneligible()
                NetworkCapture.shared.markIneligible()
                return
            }
            if (processName() != app.packageName) {
                TimelineRecorder.shared.markIneligible()
                NetworkCapture.shared.markIneligible()
                return
            }
            TimelineRecorder.shared.confirmMainProcess()
            NetworkCapture.shared.confirmMainProcess()
            install(app, initializerUptimeMs, initializerWallMs)
        } catch (t: Throwable) {
            try {
                Log.w(LOG_TAG, "Lionscope disabled: $t")
            } catch (ignored: Throwable) {
                // Logging itself failed; stay silent.
            }
        }
    }

    /** Records an app-reported TTFD milestone (`reportFullyDrawn`). Never throws. */
    fun reportFullyDrawn() {
        try {
            startupTracker?.reportFullyDrawn()
        } catch (_: Throwable) {
            // Contain all SDK failures.
        }
    }

    /** Records a custom named startup milestone. Never throws. */
    fun markStartupMilestone(name: String) {
        try {
            startupTracker?.markMilestone(name)
        } catch (_: Throwable) {
            // Contain all SDK failures.
        }
    }

    /** The last controller accepted or ignored, so calls from every recomposition cost nothing (weak: holds Activity). */
    @Volatile
    private var lastTracked = WeakReference<Any>(null)

    @Volatile
    private var lastIgnored = WeakReference<Any>(null)

    /** Main thread soon; ignored until the SDK is installed. [navController] is a NavController. */
    @JvmStatic
    fun trackNavigation(navController: Any) {
        val screens = screenTracker ?: return
        val main = mainScheduler ?: return
        if (lastTracked.get() === navController || lastIgnored.get() === navController) return
        main.post(Runnable {
            guarded {
                val controller = navController as? NavController ?: run {
                    lastIgnored = WeakReference(navController)
                    return@guarded
                }
                val tracker = navigation ?: NavigationTracker(
                    onChange = screens::requestResolve,
                    isFragmentShown = screens::isFragmentShown,
                ).also {
                    navigation = it
                    screens.destinations = it
                }
                when (tracker.trackResult(controller)) {
                    NavigationTracker.TrackResult.TRACKED -> lastTracked = WeakReference(controller)
                    NavigationTracker.TrackResult.IGNORED -> lastIgnored = WeakReference(controller)
                    NavigationTracker.TrackResult.CAPACITY -> Unit
                }
            }
        })
    }

    /** Wires [screens] and [main] for isolated JVM tests of `NavHooks` and `Lionscope.trackNavigation`. */
    @Synchronized
    internal fun installNavigationForTesting(screens: ScreenTracker, main: MainScheduler) {
        screenTracker = screens
        mainScheduler = main
        navigation = null
        lastTracked = WeakReference(null)
        lastIgnored = WeakReference(null)
    }

    @Synchronized
    internal fun install(
        app: Application,
        initializerUptimeMs: Long = SystemClock.uptimeMillis(),
        initializerWallMs: Long = System.currentTimeMillis(),
        startLink: (DeviceLink) -> Unit = DeviceLink::start,
        recorder: TimelineRecorder = TimelineRecorder.shared,
    ) {
        if (link != null) return
        // First: a composition can only be inspected if inspection was on when it was first composed.
        ComposeSupport.install(app)
        val main = HandlerScheduler(Handler(Looper.getMainLooper()))
        if (recorder.isEligibleForTracing()) {
            ComposeTracerSupport.install(app.packageName, recorder, mainScheduler = main)
        }
        val processName = ProcessInfo.currentProcessName() ?: app.packageName
        val deviceLink = DeviceLink(
            helloLine = { nonce ->
                val monoNs = System.nanoTime()
                val wallMs = System.currentTimeMillis()
                DeviceMessages.hello(
                    packageName = app.packageName,
                    processName = processName,
                    pid = Process.myPid(),
                    apiLevel = Build.VERSION.SDK_INT,
                    deviceWallMs = wallMs,
                    refreshRateHz = defaultRefreshRate(app),
                    nonce = nonce,
                    anchor = ClockAnchor(monoNs, wallMs),
                )
            },
            suppressV16ScreenResend = { recorder.hasPendingStartupScreenVisits() },
        )
        val ownership = AppOwnership(app.packageName)
        lateinit var screens: ScreenTracker
        val frames = if (Build.VERSION.SDK_INT >= 24) {
            FrameTracker(app, deviceLink, main) { screens.requestResolve() }
        } else {
            null
        }
        val origins = ViewOrigins()
        val layouts = try {
            layouts(app, deviceLink, main, ownership, origins) { screens.currentScreenName }
        } catch (t: Throwable) {
            if (isFatal(t)) throw t
            Log.w(LOG_TAG, "Lionscope layouts disabled: $t")
            null
        }
        // Views are only edited through the keys of an Inspector capture: no Inspector, no editor.
        val editor = ViewEditor(AndroidViewEdits)
        val inspector = try {
            layouts?.let {
                Inspector(deviceLink, main, ViewScene(it, origins, editor = editor), screenName = { screens.currentScreenName })
            }
        } catch (t: Throwable) {
            if (isFatal(t)) throw t
            Log.w(LOG_TAG, "Lionscope inspector disabled: $t")
            null
        }
        // Every `inspect` and edit gets an answer, so the server can fall back to uiautomator right away.
        if (inspector == null) {
            deviceLink.addInspectListener { requestId ->
                deviceLink.sendV4(INSPECT_ERROR_SIZE_HINT) { DeviceMessages.inspectError(requestId, InspectError.DISABLED) }
            }
        }
        ViewEditRequests(deviceLink, main, editor.takeIf { inspector != null })
        // Storage requests get an answer even when this fails (the server then times them out): never into the app.
        try {
            StorageRequests(deviceLink, StorageInspector(AndroidPrefsAccess(app), DatabaseRegistry.shared))
        } catch (t: Throwable) {
            if (isFatal(t)) throw t
            Log.w(LOG_TAG, "Lionscope storage inspector disabled: $t")
        }
        screens = ScreenTracker(
            deviceLink,
            main,
            dialogWindows = frames,
            layoutEvents = layouts,
            periodicFallback = frames == null,
            ownership = ownership,
            onVisitChanged = recorder::onScreenTransition,
        )
        // Built before any registration: a failure here leaves the SDK without diagnostics, never half-registered.
        val diagnostics = try {
            diagnostics(deviceLink, main, screens, ownership)
        } catch (t: Throwable) {
            if (isFatal(t)) throw t
            Log.w(LOG_TAG, "Lionscope diagnostics disabled: $t")
            null
        }
        // Idle until a v10 session asks for it; measures each Activity's complete saved state.
        val savedState = try {
            SavedStateProfiler(deviceLink, main)
        } catch (t: Throwable) {
            if (isFatal(t)) throw t
            Log.w(LOG_TAG, "Lionscope saved-state profiler disabled: $t")
            null
        }
        // Minimal timestamp-only startup tracker (v15); replays cold start once a v15 session welcomes it.
        val startup = try {
            StartupTracker(
                link = deviceLink,
                main = main,
                initializerUptimeMs = initializerUptimeMs,
                initializerWallMs = initializerWallMs,
            ).also {
                it.probeProcessStartTicks()
                it.probeProcessImportance()
                it.observeSystemStartInfo(app)
            }
        } catch (t: Throwable) {
            if (isFatal(t)) throw t
            Log.w(LOG_TAG, "Lionscope startup tracker disabled: $t")
            null
        }
        screenTracker = screens
        mainScheduler = main
        startupTracker = startup
        app.registerActivityLifecycleCallbacks(screens)
        frames?.let(app::registerActivityLifecycleCallbacks)
        diagnostics?.let(app::registerActivityLifecycleCallbacks)
        layouts?.let(app::registerActivityLifecycleCallbacks)
        savedState?.let(app::registerActivityLifecycleCallbacks)
        startup?.let(app::registerActivityLifecycleCallbacks)
        installDefaultLabelResolverIfUnset(app, recorder)
        attachTimelineAndNetwork(deviceLink, recorder)
        link = deviceLink // Set before start(): a failed start must not lead to double registration on retry.
        startLink(deviceLink)
        Lionscope.installed = true
    }

    /** Resets singleton installation state between JVM unit tests. */
    @Synchronized
    internal fun resetForTesting() {
        link = null
        screenTracker = null
        mainScheduler = null
        startupTracker = null
        navigation = null
        lastTracked = WeakReference(null)
        lastIgnored = WeakReference(null)
        ComposeTracerSupport.resetForTesting()
        Lionscope.installed = false
    }

    /**
     * Attaches [recorder] before [network] so verified Protocol 16 welcomes transition [TimelineRecorder] out of
     * `STARTUP_BUFFERING` (and bump its session generation) before [NetworkCapture] begins live exchanges.
     */
    internal fun attachTimelineAndNetwork(
        deviceLink: LinkPort,
        recorder: TimelineRecorder = TimelineRecorder.shared,
        network: NetworkCapture = NetworkCapture.shared,
    ) {
        recorder.attach(deviceLink)
        network.attach(deviceLink)
    }

    /**
     * Installs [AssetMethodLabelResolver] on [recorder] only when no resolver has already been registered
     * (preserving any host- or test-provided resolver). Performs zero I/O on the calling thread.
     */
    internal fun installDefaultLabelResolverIfUnset(
        context: Context,
        recorder: TimelineRecorder = TimelineRecorder.shared,
    ) {
        if (recorder.labelResolver == null) {
            recorder.labelResolver = AssetMethodLabelResolver.forContext(context)
        }
    }

    /**
     * Main-thread watchdog, (API 28+) StrictMode reporting and the RxJava hooks; all inert until a session server
     * says so (v2; v9 for the RxJava hooks).
     */
    private fun diagnostics(
        link: DeviceLink,
        main: MainScheduler,
        screens: ScreenTracker,
        ownership: AppOwnership,
    ): DiagnosticsController {
        val mainThread = Looper.getMainLooper().thread
        // Inert until a v9 session turns it on; null without RxJava 2 in the app.
        val rx = RxTracking.createIfPresent(mainThread)
        val sink = DiagnosticsSink(link, ownership, rx) { screens.topActivityClassName }
        val watchdog = MainThreadWatchdog(
            main = main,
            sampleStack = { mainThread.stackTrace },
            screenName = { screens.currentScreenName },
            report = sink::stall,
            rxTask = { rx?.currentTask },
            threadName = { mainThread.name },
        )
        val strictMode = if (Build.VERSION.SDK_INT >= 28) {
            StrictModeController.create(main, { screens.currentScreenName }, sink::strictMode)
        } else {
            null
        }
        return DiagnosticsController(link, main, watchdog, strictMode, rx)
    }

    /**
     * View trees on every API level; inflation timing and the views' layout origins for the Inspector (API 29+,
     * where the inflater factory can be set early) unless the app opted out in its manifest.
     */
    private fun layouts(
        app: Application,
        link: DeviceLink,
        main: MainScheduler,
        ownership: AppOwnership,
        origins: ViewOrigins,
        screenName: () -> String?,
    ): LayoutsTracker {
        val reporter = InflateReporter(link, main)
        val tracer = if (Build.VERSION.SDK_INT >= 29 && InflateOptOut.allows(app)) {
            val handler = Handler(Looper.getMainLooper())
            InflateTracer(
                reporter,
                screenName,
                ownership,
                postAtFrontOfQueue = { handler.postAtFrontOfQueue(it) },
                origins = origins,
            )
        } else {
            null
        }
        return LayoutsTracker(link, main, reporter, tracer, ViewTreeSnapshotter(link, screenName))
    }

    private fun defaultRefreshRate(context: Context): Double {
        val manager = context.getSystemService(Context.DISPLAY_SERVICE) as? DisplayManager
        val rate = manager?.getDisplay(Display.DEFAULT_DISPLAY)?.refreshRate ?: 0f
        return 1000.0 / frameIntervalMs(rate)
    }
}
