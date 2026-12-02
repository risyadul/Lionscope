package io.github.risyadul.lionscope

import android.app.Activity
import android.app.ActivityManager
import android.app.Application
import android.app.ApplicationStartInfo
import android.content.Context
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.Process
import android.os.SystemClock
import android.view.View
import android.view.ViewTreeObserver
import androidx.annotation.RequiresApi
import java.io.File
import java.lang.reflect.Proxy
import java.security.SecureRandom
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.Executor
import java.util.concurrent.Executors
import java.util.function.Consumer
import kotlin.math.abs

/**
 * Snapshot of OS-reported startup metadata from API 35+ [ApplicationStartInfo].
 * All phase offsets are relative to [originUptimeMs] (`START_TIMESTAMP_LAUNCH` or `START_TIMESTAMP_FORK`).
 */
internal data class OsStartInfo(
    val startType: AppStartupType,
    val originUptimeMs: Long,
    val bindApplicationMs: Double?,
    val appOnCreateMs: Double?,
    val firstFrameMs: Double?,
    val fullyDrawnMs: Double?,
    val isForegroundLaunch: Boolean = true,
)

/**
 * Measures cold, warm, and hot app startup milestones and phase durations with minimal main-thread overhead
 * (recording timestamps only during lifecycle callbacks; no synchronous Binder calls during init; JSON encoding
 * runs on the link thread).
 *
 * - Cold start origin: [Process.getStartUptimeMillis] on API 24+ (or initializer uptime on API 23) when the
 *   process started for a foreground launch. Background process starts are detected asynchronously (off the
 *   measured main-thread startup path) via [probeProcessImportance] or API 35+ [ApplicationStartInfo.getReason];
 *   without a foreground OS origin, the launch is provisionally classified as warm with `ttidMs = null` (so
 *   system `Displayed` TTID is preserved on the server) and reports only the observed in-app interval while
 *   keeping the original timestamps in case a matching OS `COLD` record arrives.
 * - ContentProviders / AppStartup + Application.onCreate: [LionscopeInitializer] uptime marks provider init;
 *   a main-thread post queued from install executes right after `handleBindApplication` (`Application.onCreate` end).
 *   On API 35+, [ApplicationStartInfo] supplies a single monotonic origin (`START_TIMESTAMP_LAUNCH`) and splits
 *   `content_providers` and `application_on_create` precisely.
 * - First Activity.onCreate: `onActivityPreCreated` → `onActivityPostCreated` (API 29+), or
 *   `onActivityCreated` → `onActivityStarted` (API 23-28). Redirecting launchers keep the launch origin until
 *   the destination Activity draws its first frame; abandoned undrawn launches end on a background transition.
 * - First rendered frame (TTID): one-shot `ViewTreeObserver.OnDrawListener` registered only once the decor view
 *   is attached to a window (safe on API 23-25 where pre-attach observers discard draw listeners), posting at
 *   front of the main queue.
 * - `reportFullyDrawn()` (TTFD): observed via API 35+ [ApplicationStartInfo] (including bounded post-frame
 *   history refreshes for plain `Activity.reportFullyDrawn()`), reflective `ComponentActivity.fullyDrawnReporter`,
 *   or [Lionscope.reportFullyDrawn]. Pre-draw readiness callbacks are held per Activity until the first drawing
 *   Activity is known, ignoring already-reported reporters and stale callbacks.
 *
 * Completed launches are retained in a small ring buffer ([MAX_RETAINED_RUNS]) so cold starts that finish
 * before the TCP `welcome` arrives are replayed once a v15 session link connects. Nothing is sent on links
 * negotiated below v15.
 */
internal class StartupTracker(
    private val link: LinkPort,
    private val main: MainScheduler,
    initializerUptimeMs: Long = SystemClock.uptimeMillis(),
    initializerWallMs: Long = System.currentTimeMillis(),
    private val processStartUptimeMs: Long = readProcessStartUptime(initializerUptimeMs),
    private val apiLevel: Int = Build.VERSION.SDK_INT,
    private val uptimeClock: () -> Long = SystemClock::uptimeMillis,
    private val wallClock: () -> Long = System::currentTimeMillis,
    private val onFirstFrameHook: (Activity, () -> Unit) -> Unit = AndroidFirstFrameHook::attach,
    private val onFullyDrawnHook: (Activity, () -> Unit) -> Unit = ReflectiveFullyDrawnHook::attach,
    private val isForegroundProcessStart: () -> Boolean? = AndroidProcessImportance::isForeground,
    private val readProcessStartTicks: () -> Long? = AndroidProcStat::readSelfStartTicks,
    private val processInstanceId: String = randomProcessInstanceId(),
    private var onRequestOsStartInfoRefresh: (() -> Unit)? = null,
) : Application.ActivityLifecycleCallbacks {

    private class PendingLaunch(
        val runId: Int,
        var launchType: AppStartupType,
        var classificationSource: AppStartupClassificationSource,
        var originUptimeMs: Long,
        var originWallMs: Long,
        val processOriginUptimeMs: Long? = null,
        val processOriginWallMs: Long? = null,
        val initializerUptimeMs: Long? = null,
        var hasForegroundOrigin: Boolean = true,
    ) {
        var revision: Int = 0
        var activityName: String? = null
        var drawnActivityIdentity: Int? = null
        var postBindUptimeMs: Long? = null
        var activityCreateStartUptimeMs: Long? = null
        var activityCreateStartWallMs: Long? = null
        var activityCreateEndUptimeMs: Long? = null
        var activityRestartUptimeMs: Long? = null
        var firstFrameUptimeMs: Long? = null
        var fullyDrawnUptimeMs: Long? = null
        val preDrawFullyDrawnByActivity = HashMap<Int, Long>()
        val firstFrameHookedActivities = HashSet<Int>()
        val fullyDrawnHookedActivities = HashSet<Int>()
        var osStartInfo: OsStartInfo? = null
        val customMilestones = ArrayList<Pair<String, Long>>()
    }

    internal data class CompletedLaunch(
        val runId: Int,
        val ts: Long,
        val launchType: AppStartupType,
        val classificationSource: AppStartupClassificationSource,
        val activity: String,
        val ttidMs: Double?,
        val ttfdMs: Double?,
        val phases: List<AppStartupPhase>,
        val milestones: List<AppStartupMilestone>,
        val processStartTicks: Long? = null,
        val processInstanceId: String = "",
        val revision: Int = 1,
    )

    private var linkV15 = false
    private var nextRunId = 2
    private var launchEpoch = 0
    private var processStartTicks: Long? = null
    private var startTicksProbePending = false
    private var hasSeenAnyActivity = false
    private var startedActivityCount = 0
    private var inBackground = false
    private var wasBackgroundProcessStart = false

    private val initialOriginUptimeMs = minOf(processStartUptimeMs, initializerUptimeMs)
    private val initialOriginWallMs = initializerWallMs - (initializerUptimeMs - initialOriginUptimeMs)

    /** Current in-flight launch (starts as the process's initial cold launch). */
    private var currentLaunch: PendingLaunch? = PendingLaunch(
        runId = 1,
        launchType = AppStartupType.COLD,
        classificationSource = AppStartupClassificationSource.SDK_LIFECYCLE,
        originUptimeMs = initialOriginUptimeMs,
        originWallMs = initialOriginWallMs,
        processOriginUptimeMs = initialOriginUptimeMs,
        processOriginWallMs = initialOriginWallMs,
        initializerUptimeMs = initializerUptimeMs,
        hasForegroundOrigin = true,
    )

    /** Recent pending/completed launches (oldest first) for matching API 35+ [ApplicationStartInfo] records. */
    private val trackedLaunches = ArrayList<PendingLaunch>().apply {
        currentLaunch?.let { add(it) }
    }

    /** Last launch that completed TTID (kept so a later `reportFullyDrawn()` updates the same `runId`). */
    private var lastCompletedPending: PendingLaunch? = null

    /** Bounded ring of completed launches (newest last) replayed on v15 session welcome. */
    private val retained = ArrayList<CompletedLaunch>()
    private val earlyMilestones = CopyOnWriteArrayList<Pair<String, Long>>()

    init {
        // Queued during InitializationProvider.onCreate(): executes right after Application.onCreate() returns.
        main.post(Runnable {
            guarded {
                val launch = currentLaunch
                if (launch != null && launch.runId == 1 && launch.postBindUptimeMs == null) {
                    launch.postBindUptimeMs = uptimeClock()
                }
            }
        })
        link.addSessionListener { active ->
            val version = if (active) link.negotiatedVersion ?: 0 else 0
            main.post(Runnable {
                guarded {
                    linkV15 = version >= DEVICE_PROTOCOL_V15
                    if (linkV15 && !startTicksProbePending) {
                        for (launch in retained) send(launch)
                    }
                }
            })
        }
    }

    /**
     * Reads `/proc/self/stat` field 22 (process start time in clock ticks since boot) once off the main thread.
     * Transmission is held until the probe settles or [PROCESS_START_TICKS_TIMEOUT_MS] (500 ms) elapses, after
     * which launches are sent tokenless and never backfilled — avoiding tokenless-then-backfill duplicates across
     * link reconnects.
     */
    fun probeProcessStartTicks(executor: Executor = Api35StartInfo.defaultExecutor()) {
        startTicksProbePending = true
        main.postDelayed(
            Runnable {
                guarded { settleProcessStartTicks(null) }
            },
            PROCESS_START_TICKS_TIMEOUT_MS,
        )
        executor.execute {
            val ticks = try {
                readProcessStartTicks()
            } catch (_: Throwable) {
                null
            }?.takeIf { it >= 0L }
            main.post(Runnable {
                guarded { settleProcessStartTicks(ticks) }
            })
        }
    }

    private fun settleProcessStartTicks(ticks: Long?) {
        if (!startTicksProbePending) return
        startTicksProbePending = false
        if (ticks != null) {
            processStartTicks = ticks
            for (i in retained.indices) {
                retained[i] = retained[i].copy(processStartTicks = ticks)
            }
        }
        if (linkV15) {
            for (launch in retained) send(launch)
        }
    }

    /**
     * Probes initial process importance off the main thread as advisory evidence for background process starts
     * (never performs synchronous Binder IPC on the initializer thread). The sample is timestamped when taken
     * and compared against the first Activity's creation timestamp so a qualifying late result can still
     * provisionally reclassify run 1.
     */
    fun probeProcessImportance(executor: Executor = Api35StartInfo.defaultExecutor()) {
        executor.execute {
            val sampledAtUptimeMs = uptimeClock()
            val foreground = isForegroundProcessStart() ?: return@execute
            main.post(Runnable {
                guarded { onProcessImportanceSampled(foreground, sampledAtUptimeMs) }
            })
        }
    }

    private fun onProcessImportanceSampled(foreground: Boolean, sampledAtUptimeMs: Long) {
        if (foreground) return
        val run1 = trackedLaunches.firstOrNull { it.runId == 1 } ?: return
        val firstActCreate = run1.activityCreateStartUptimeMs
        if (firstActCreate == null) {
            wasBackgroundProcessStart = true
            return
        }
        // Only samples captured BEFORE the first Activity began onCreate qualify as a background process start.
        if (sampledAtUptimeMs >= firstActCreate) return
        wasBackgroundProcessStart = true
        if (run1.osStartInfo?.isForegroundLaunch == true) return
        if (run1.classificationSource != AppStartupClassificationSource.SDK_LIFECYCLE) return
        if (run1.launchType == AppStartupType.WARM && !run1.hasForegroundOrigin) return
        run1.launchType = AppStartupType.WARM
        run1.originUptimeMs = firstActCreate
        run1.originWallMs = run1.activityCreateStartWallMs ?: run1.originWallMs
        run1.hasForegroundOrigin = false
        if (run1.firstFrameUptimeMs != null) {
            publish(run1)
        }
    }

    /** Optional API 35+ [ApplicationStartInfo] observer wired from [LionscopeRuntime] (runs off the main thread). */
    fun observeSystemStartInfo(context: Context, executor: Executor = Api35StartInfo.defaultExecutor()) {
        if (apiLevel < 35) return
        val appContext = context.applicationContext ?: context
        onRequestOsStartInfoRefresh = {
            Api35StartInfo.fetchRecent(appContext, executor, main) { info -> applyOsStartInfo(info) }
        }
        Api35StartInfo.observe(appContext, executor, main) { info -> applyOsStartInfo(info) }
    }

    /** Matches an OS-reported [ApplicationStartInfo] to its corresponding launch and re-publishes if updated. */
    internal fun applyOsStartInfo(info: OsStartInfo) {
        if (!info.isForegroundLaunch) {
            if (!hasSeenAnyActivity && currentLaunch?.runId == 1) {
                wasBackgroundProcessStart = true
            }
            return
        }

        val target = matchLaunchForOsInfo(info) ?: return
        if (target.osStartInfo == info) return

        target.osStartInfo = info
        target.hasForegroundOrigin = true
        if (info.startType != AppStartupType.UNKNOWN) {
            target.launchType = info.startType
            target.classificationSource = AppStartupClassificationSource.APPLICATION_START_INFO
        }
        if (target.firstFrameUptimeMs != null) {
            publish(target)
        }
    }

    private fun matchLaunchForOsInfo(info: OsStartInfo): PendingLaunch? {
        // 1. Refresh an already-matched launch with the same OS origin (e.g. late START_TIMESTAMP_FULLY_DRAWN).
        trackedLaunches.firstOrNull { it.osStartInfo?.originUptimeMs == info.originUptimeMs }?.let { return it }

        // 2. Match the closest unbound launch by monotonic first-frame or origin timestamp.
        val osFirstFrameUptime = info.firstFrameMs?.let { info.originUptimeMs + it.toLong() }
        var best: PendingLaunch? = null
        var bestDelta = Long.MAX_VALUE
        for (candidate in trackedLaunches) {
            if (candidate.osStartInfo != null) continue
            if (!isOsStartTypeCompatible(info.startType, candidate)) continue
            val delta = when {
                candidate.firstFrameUptimeMs != null && osFirstFrameUptime != null -> {
                    val diff = abs(candidate.firstFrameUptimeMs!! - osFirstFrameUptime)
                    if (diff > OS_FIRST_FRAME_TOLERANCE_MS) continue
                    diff
                }
                else -> {
                    val candidateOrigin = if (info.startType == AppStartupType.COLD) {
                        candidate.processOriginUptimeMs ?: candidate.originUptimeMs
                    } else {
                        candidate.originUptimeMs
                    }
                    val diff = abs(candidateOrigin - info.originUptimeMs)
                    if (diff > OS_ORIGIN_TOLERANCE_MS) continue
                    diff
                }
            }
            if (delta < bestDelta) {
                bestDelta = delta
                best = candidate
            }
        }
        return best
    }

    private fun isOsStartTypeCompatible(osType: AppStartupType, launch: PendingLaunch): Boolean = when (osType) {
        // Allow an OS COLD record to correct a provisional SDK classification on run 1.
        AppStartupType.COLD -> launch.runId == 1
        AppStartupType.WARM, AppStartupType.HOT -> launch.launchType != AppStartupType.COLD || !launch.hasForegroundOrigin
        AppStartupType.UNKNOWN -> true
    }

    /** Records a custom startup milestone (safe from any thread). */
    fun markMilestone(name: String) {
        val clean = WireText.clean(name, MAX_STARTUP_NAME_CHARS) ?: return
        val at = uptimeClock()
        main.post(Runnable {
            guarded {
                val target = currentLaunch ?: lastCompletedPending
                if (target == null) {
                    if (earlyMilestones.size < MAX_CUSTOM_MILESTONES) earlyMilestones.add(clean to at)
                } else if (target.customMilestones.size < MAX_CUSTOM_MILESTONES) {
                    target.customMilestones.add(clean to at)
                    if (target.firstFrameUptimeMs != null) publish(target)
                }
            }
        })
    }

    /** Records `reportFullyDrawn()` (TTFD) for the active or most recently displayed launch (any thread). */
    fun reportFullyDrawn() {
        val at = uptimeClock()
        main.post(Runnable { guarded { onFullyDrawnAt(at) } })
    }

    private fun onFullyDrawnAt(atUptimeMs: Long) {
        val target = currentLaunch ?: lastCompletedPending ?: return
        if (target.fullyDrawnUptimeMs != null) return
        val effectiveOrigin = effectiveOriginUptimeOf(target)
        if (atUptimeMs < effectiveOrigin) return
        target.fullyDrawnUptimeMs = atUptimeMs
        if (target.firstFrameUptimeMs != null) {
            publish(target)
        }
        onRequestOsStartInfoRefresh?.invoke()
    }

    private fun onFullyDrawnForLaunch(launch: PendingLaunch, activityId: Int, atUptimeMs: Long) {
        if (launch.fullyDrawnUptimeMs != null) return
        if (currentLaunch !== launch && lastCompletedPending !== launch) return
        val effectiveOrigin = effectiveOriginUptimeOf(launch)
        if (atUptimeMs < effectiveOrigin) return
        if (launch.drawnActivityIdentity == null) {
            // Keep pre-draw readiness per Activity until the first drawing Activity is known.
            if (!launch.preDrawFullyDrawnByActivity.containsKey(activityId)) {
                launch.preDrawFullyDrawnByActivity[activityId] = atUptimeMs
            }
            return
        }
        if (launch.drawnActivityIdentity != activityId) return
        launch.fullyDrawnUptimeMs = atUptimeMs
        publish(launch)
        onRequestOsStartInfoRefresh?.invoke()
    }

    private fun effectiveOriginUptimeOf(launch: PendingLaunch): Long {
        val os = launch.osStartInfo
        if (os != null) return os.originUptimeMs
        if (launch.launchType == AppStartupType.COLD && launch.processOriginUptimeMs != null) {
            return launch.processOriginUptimeMs
        }
        return launch.originUptimeMs
    }

    override fun onActivityPreCreated(activity: Activity, savedInstanceState: Bundle?) = guarded {
        onActivityCreateBegin(activity, uptimeClock(), wallClock())
    }

    override fun onActivityCreated(activity: Activity, savedInstanceState: Bundle?) = guarded {
        if (apiLevel < 29) {
            onActivityCreateBegin(activity, uptimeClock(), wallClock())
        }
    }

    override fun onActivityPostCreated(activity: Activity, savedInstanceState: Bundle?) = guarded {
        val launch = currentLaunch ?: return@guarded
        if (launch.firstFrameUptimeMs != null) return@guarded
        if (launch.activityName == activity.javaClass.name && launch.activityCreateEndUptimeMs == null) {
            launch.activityCreateEndUptimeMs = uptimeClock()
        }
    }

    override fun onActivityStarted(activity: Activity) = guarded {
        val nowUptime = uptimeClock()
        val nowWall = wallClock()
        val wasInBackground = inBackground
        startedActivityCount += 1
        inBackground = false

        val launch = currentLaunch
        if (launch != null && launch.firstFrameUptimeMs == null && launch.activityName == activity.javaClass.name) {
            if (launch.activityCreateStartUptimeMs != null && launch.activityCreateEndUptimeMs == null) {
                launch.activityCreateEndUptimeMs = nowUptime
            }
        } else if (wasInBackground && startedActivityCount == 1 && launch == null) {
            // Returning from background to an already-created Activity -> HOT launch.
            launchEpoch += 1
            val hot = trackLaunch(
                PendingLaunch(
                    runId = nextRunId++,
                    launchType = AppStartupType.HOT,
                    classificationSource = AppStartupClassificationSource.SDK_LIFECYCLE,
                    originUptimeMs = nowUptime,
                    originWallMs = nowWall,
                    hasForegroundOrigin = true,
                ),
            )
            hot.activityName = activity.javaClass.name
            hot.activityRestartUptimeMs = nowUptime
            currentLaunch = hot
        }
    }

    override fun onActivityResumed(activity: Activity) = guarded {
        val launch = currentLaunch ?: return@guarded
        if (launch.firstFrameUptimeMs != null) return@guarded
        val activityId = System.identityHashCode(activity)
        if (launch.fullyDrawnHookedActivities.add(activityId)) {
            var attaching = true
            onFullyDrawnHook(activity) {
                // AndroidX invokes listeners synchronously if that Activity already reported fully drawn.
                if (attaching) return@onFullyDrawnHook
                val at = uptimeClock()
                main.post(Runnable { guarded { onFullyDrawnForLaunch(launch, activityId, at) } })
            }
            attaching = false
        }
        if (launch.firstFrameHookedActivities.add(activityId)) {
            onFirstFrameHook(activity) {
                guarded { onFirstFrameDrawn(launch, activity, activityId, uptimeClock()) }
            }
        }
    }

    override fun onActivityPaused(activity: Activity) = Unit

    override fun onActivityStopped(activity: Activity) = guarded {
        startedActivityCount = (startedActivityCount - 1).coerceAtLeast(0)
        if (startedActivityCount == 0 && !activity.isChangingConfigurations) {
            inBackground = true
            // End any abandoned undrawn launch so the next foreground entry starts fresh rather than being absorbed.
            val pending = currentLaunch
            if (pending != null && pending.firstFrameUptimeMs == null) {
                currentLaunch = null
            }
        }
    }

    override fun onActivitySaveInstanceState(activity: Activity, outState: Bundle) = Unit
    override fun onActivityDestroyed(activity: Activity) = Unit

    private fun trackLaunch(launch: PendingLaunch): PendingLaunch {
        trackedLaunches.add(launch)
        if (trackedLaunches.size > MAX_RETAINED_RUNS) trackedLaunches.removeAt(0)
        return launch
    }

    private fun onActivityCreateBegin(activity: Activity, nowUptime: Long, nowWall: Long) {
        val className = activity.javaClass.name
        if (!hasSeenAnyActivity) {
            hasSeenAnyActivity = true
            val initial = currentLaunch
            if (initial != null && initial.activityName == null) {
                val backgroundStart = wasBackgroundProcessStart && initial.osStartInfo?.isForegroundLaunch != true
                if (backgroundStart) {
                    // Provisionally reclassify as warm without a foreground OS origin; preserve original
                    // process/init/postBind timestamps so a matching API 35 COLD record can correct it.
                    initial.launchType = AppStartupType.WARM
                    initial.originUptimeMs = nowUptime
                    initial.originWallMs = nowWall
                    initial.hasForegroundOrigin = false
                } else if (initial.postBindUptimeMs == null) {
                    initial.postBindUptimeMs = nowUptime
                }
                initial.activityName = className
                initial.activityCreateStartUptimeMs = nowUptime
                initial.activityCreateStartWallMs = nowWall
                for (m in earlyMilestones) {
                    if (m.second >= initial.originUptimeMs && initial.customMilestones.size < MAX_CUSTOM_MILESTONES) {
                        initial.customMilestones.add(m)
                    }
                }
                earlyMilestones.clear()
            }
            return
        }

        // Redirecting / trampoline launcher: a second Activity is created while the foreground launch has not yet drawn.
        val inFlight = currentLaunch
        if (inFlight != null && inFlight.firstFrameUptimeMs == null && !inBackground) {
            inFlight.activityName = className
            if (inFlight.activityCreateStartUptimeMs == null) {
                inFlight.activityCreateStartUptimeMs = nowUptime
                inFlight.activityCreateStartWallMs = nowWall
            }
            inFlight.activityCreateEndUptimeMs = null
            return
        }

        if (inBackground && startedActivityCount == 0) {
            // Returning from background and recreating/creating an Activity in an existing process -> WARM launch.
            launchEpoch += 1
            val warm = trackLaunch(
                PendingLaunch(
                    runId = nextRunId++,
                    launchType = AppStartupType.WARM,
                    classificationSource = AppStartupClassificationSource.SDK_LIFECYCLE,
                    originUptimeMs = nowUptime,
                    originWallMs = nowWall,
                    hasForegroundOrigin = true,
                ),
            )
            warm.activityName = className
            warm.activityCreateStartUptimeMs = nowUptime
            warm.activityCreateStartWallMs = nowWall
            currentLaunch = warm
        }
    }

    private fun onFirstFrameDrawn(launch: PendingLaunch, activity: Activity, activityId: Int, drawnUptimeMs: Long) {
        // Ignore stale draw callbacks from launches already abandoned (e.g. cleared on background) or superseded.
        if (currentLaunch !== launch || launch.firstFrameUptimeMs != null) return
        launch.firstFrameUptimeMs = drawnUptimeMs
        launch.activityName = activity.javaClass.name
        launch.drawnActivityIdentity = activityId
        if (launch.fullyDrawnUptimeMs == null) {
            val preDraw = launch.preDrawFullyDrawnByActivity[activityId]
            if (preDraw != null) launch.fullyDrawnUptimeMs = preDraw
        }
        launch.preDrawFullyDrawnByActivity.clear()
        val createEnd = launch.activityCreateEndUptimeMs
        if (createEnd != null && createEnd > drawnUptimeMs) {
            launch.activityCreateEndUptimeMs = drawnUptimeMs
        }
        lastCompletedPending = launch
        currentLaunch = null
        publish(launch)
        schedulePostFrameOsRefresh(launch)
    }

    /**
     * Refreshes API 35+ [ApplicationStartInfo] right after first frame and with bounded backoff covering the full
     * 60 s TTFD window so a plain `Activity.reportFullyDrawn()` is captured. Stops immediately as soon as TTFD
     * arrives or any new launch begins (`launchEpoch` advances or `currentLaunch != null`).
     */
    private fun schedulePostFrameOsRefresh(launch: PendingLaunch) {
        val refresh = onRequestOsStartInfoRefresh ?: return
        val expectedEpoch = launchEpoch
        refresh()
        fun scheduleNext(index: Int) {
            if (index >= POST_FRAME_REFRESH_DELAYS_MS.size) return
            main.postDelayed(
                Runnable {
                    guarded {
                        if (currentLaunch != null || launchEpoch != expectedEpoch || lastCompletedPending !== launch) {
                            return@guarded
                        }
                        if (launch.fullyDrawnUptimeMs != null || launch.osStartInfo?.fullyDrawnMs != null) {
                            return@guarded
                        }
                        onRequestOsStartInfoRefresh?.invoke()
                        scheduleNext(index + 1)
                    }
                },
                POST_FRAME_REFRESH_DELAYS_MS[index],
            )
        }
        if (launch.fullyDrawnUptimeMs == null && launch.osStartInfo?.fullyDrawnMs == null) {
            scheduleNext(0)
        }
    }

    private fun publish(launch: PendingLaunch) {
        launch.revision += 1
        val completed = buildCompleted(launch) ?: return
        val existingIdx = retained.indexOfFirst { it.runId == completed.runId }
        if (existingIdx >= 0) {
            retained[existingIdx] = completed
        } else {
            retained.add(completed)
            if (retained.size > MAX_RETAINED_RUNS) retained.removeAt(0)
        }
        if (linkV15 && !startTicksProbePending) send(completed)
    }

    private fun send(launch: CompletedLaunch) {
        link.sendV15(SIZE_HINT) {
            DeviceMessages.appStartup(
                runId = launch.runId,
                ts = launch.ts,
                launchType = launch.launchType,
                classificationSource = launch.classificationSource,
                activity = launch.activity,
                ttidMs = launch.ttidMs,
                ttfdMs = launch.ttfdMs,
                phases = launch.phases,
                milestones = launch.milestones,
                processStartTicks = launch.processStartTicks,
                processInstanceId = launch.processInstanceId,
                revision = launch.revision,
            )
        }
    }

    private fun buildCompleted(launch: PendingLaunch): CompletedLaunch? {
        val activity = launch.activityName ?: return null
        val os = launch.osStartInfo
        val baseOriginUptimeMs =
            if (launch.launchType == AppStartupType.COLD && launch.processOriginUptimeMs != null) {
                launch.processOriginUptimeMs
            } else {
                launch.originUptimeMs
            }
        val baseOriginWallMs =
            if (launch.launchType == AppStartupType.COLD && launch.processOriginWallMs != null) {
                launch.processOriginWallMs
            } else {
                launch.originWallMs
            }
        val effectiveOriginUptimeMs = os?.originUptimeMs ?: baseOriginUptimeMs
        val effectiveOriginWallMs = baseOriginWallMs + (effectiveOriginUptimeMs - baseOriginUptimeMs)
        fun offset(uptime: Long?): Double? = uptime?.let { (it - effectiveOriginUptimeMs).coerceAtLeast(0L).toDouble() }

        val hasForegroundOrigin = launch.hasForegroundOrigin || (os != null && os.isForegroundLaunch)
        val observedFirstFrameMs = os?.firstFrameMs ?: offset(launch.firstFrameUptimeMs)
        val observedFullyDrawnRaw = os?.fullyDrawnMs ?: offset(launch.fullyDrawnUptimeMs)
        val observedFullyDrawnMs = observedFullyDrawnRaw?.let {
            if (observedFirstFrameMs != null) maxOf(it, observedFirstFrameMs) else it
        }
        val ttidMs = if (hasForegroundOrigin) observedFirstFrameMs else null
        val ttfdMs = if (hasForegroundOrigin) observedFullyDrawnMs else null

        val phases = ArrayList<AppStartupPhase>()
        val milestones = ArrayList<AppStartupMilestone>()
        fun addPhase(kind: AppStartupPhaseKind, start: Double, end: Double) {
            val s = start.coerceAtLeast(0.0)
            val d = (end - s).coerceAtLeast(0.0)
            if (d > 0.0 || phases.isEmpty()) {
                phases.add(AppStartupPhase(kind, s, d))
            }
        }
        fun addMilestone(name: String, at: Double) {
            milestones.add(AppStartupMilestone(name, at.coerceAtLeast(0.0)))
        }

        if (launch.launchType == AppStartupType.COLD) {
            val processStartMs = offset(launch.processOriginUptimeMs) ?: 0.0
            addMilestone("process_start", processStartMs)
            val initMs = offset(launch.initializerUptimeMs) ?: processStartMs
            val actStartMs = offset(launch.activityCreateStartUptimeMs)
            val postBindMs = offset(launch.postBindUptimeMs)?.let { pb ->
                if (actStartMs != null) minOf(pb, actStartMs) else pb
            } ?: actStartMs ?: initMs
            val actEndMs = offset(launch.activityCreateEndUptimeMs) ?: actStartMs

            if (os?.bindApplicationMs != null && os.appOnCreateMs != null) {
                val bindMs = minOf(os.bindApplicationMs, os.appOnCreateMs)
                val appStartMs = minOf(os.appOnCreateMs, postBindMs)
                addPhase(AppStartupPhaseKind.PROCESS_INIT, 0.0, bindMs)
                addMilestone("bind_application", bindMs)
                addPhase(AppStartupPhaseKind.CONTENT_PROVIDERS, bindMs, appStartMs)
                addMilestone("application_on_create_start", appStartMs)
                addPhase(AppStartupPhaseKind.APPLICATION_ON_CREATE, appStartMs, postBindMs)
                addMilestone("application_on_create_end", postBindMs)
            } else {
                addPhase(AppStartupPhaseKind.PROCESS_INIT, 0.0, initMs)
                addMilestone("lionscope_init", initMs)
                addPhase(AppStartupPhaseKind.PROVIDERS_AND_APP, initMs, postBindMs)
                addMilestone("application_on_create_end", postBindMs)
            }

            if (actStartMs != null) {
                if (actStartMs > postBindMs) {
                    addPhase(AppStartupPhaseKind.ACTIVITY_LAUNCH, postBindMs, actStartMs)
                }
                addMilestone("activity_on_create_start", actStartMs)
                val endCreate = (actEndMs ?: actStartMs).coerceAtLeast(actStartMs)
                addPhase(AppStartupPhaseKind.ACTIVITY_ON_CREATE, actStartMs, endCreate)
                addMilestone("activity_on_create_end", endCreate)
                if (observedFirstFrameMs != null) {
                    addPhase(AppStartupPhaseKind.FIRST_FRAME, endCreate, maxOf(endCreate, observedFirstFrameMs))
                }
            } else if (observedFirstFrameMs != null) {
                addPhase(AppStartupPhaseKind.FIRST_FRAME, postBindMs, maxOf(postBindMs, observedFirstFrameMs))
            }
        } else if (launch.launchType == AppStartupType.WARM) {
            val actStartMs = offset(launch.activityCreateStartUptimeMs) ?: 0.0
            val actEndMs = (offset(launch.activityCreateEndUptimeMs) ?: actStartMs).coerceAtLeast(actStartMs)
            if (actStartMs > 0.0) {
                addPhase(AppStartupPhaseKind.ACTIVITY_LAUNCH, 0.0, actStartMs)
            }
            addMilestone("activity_on_create_start", actStartMs)
            addPhase(AppStartupPhaseKind.ACTIVITY_ON_CREATE, actStartMs, actEndMs)
            addMilestone("activity_on_create_end", actEndMs)
            if (observedFirstFrameMs != null) {
                addPhase(AppStartupPhaseKind.FIRST_FRAME, actEndMs, maxOf(actEndMs, observedFirstFrameMs))
            }
        } else {
            val restartMs = offset(launch.activityRestartUptimeMs ?: launch.originUptimeMs) ?: 0.0
            if (restartMs > 0.0) {
                addPhase(AppStartupPhaseKind.ACTIVITY_LAUNCH, 0.0, restartMs)
            }
            addMilestone("activity_restart", restartMs)
            if (observedFirstFrameMs != null) {
                addPhase(AppStartupPhaseKind.FIRST_FRAME, restartMs, maxOf(restartMs, observedFirstFrameMs))
            }
        }

        if (observedFirstFrameMs != null) addMilestone("first_frame", observedFirstFrameMs)
        if (observedFullyDrawnMs != null) {
            val from = observedFirstFrameMs ?: 0.0
            addPhase(AppStartupPhaseKind.TO_FULLY_DRAWN, from, maxOf(from, observedFullyDrawnMs))
            addMilestone("fully_drawn", observedFullyDrawnMs)
        }
        for ((name, at) in launch.customMilestones) {
            addMilestone(name, (at - effectiveOriginUptimeMs).coerceAtLeast(0L).toDouble())
        }
        milestones.sortBy { it.offsetMs }

        return CompletedLaunch(
            runId = launch.runId,
            ts = effectiveOriginWallMs,
            launchType = launch.launchType,
            classificationSource = launch.classificationSource,
            activity = activity,
            ttidMs = ttidMs,
            ttfdMs = ttfdMs,
            phases = phases.take(MAX_STARTUP_PHASES),
            milestones = milestones.take(MAX_STARTUP_MILESTONES),
            processStartTicks = processStartTicks,
            processInstanceId = processInstanceId,
            revision = launch.revision.coerceAtLeast(1),
        )
    }

    internal fun retainedLaunches(): List<CompletedLaunch> = retained.toList()

    companion object {
        private const val HEX_DIGITS = "0123456789abcdef"
        private val RANDOM = SecureRandom()

        internal fun randomProcessInstanceId(): String {
            val bytes = ByteArray(8)
            RANDOM.nextBytes(bytes)
            val chars = CharArray(16)
            for (i in 0 until 8) {
                val b = bytes[i].toInt() and 0xff
                chars[i * 2] = HEX_DIGITS[b ushr 4]
                chars[i * 2 + 1] = HEX_DIGITS[b and 0x0f]
            }
            return String(chars)
        }

        private const val MAX_RETAINED_RUNS = 8
        internal const val MAX_CUSTOM_MILESTONES = 16
        private const val SIZE_HINT = 1024
        private const val OS_FIRST_FRAME_TOLERANCE_MS = 2_000L
        private const val OS_ORIGIN_TOLERANCE_MS = 5_000L
        /** Max wait for the one-time `/proc/self/stat` probe before transmitting tokenless (never backfilled). */
        internal const val PROCESS_START_TICKS_TIMEOUT_MS = 500L
        /** Bounded post-frame backoff delays (cumulative 1 s, 5 s, 17 s, 37 s, 60 s — covers the full 60 s TTFD window). */
        internal val POST_FRAME_REFRESH_DELAYS_MS = longArrayOf(1_000L, 4_000L, 12_000L, 20_000L, 23_000L)

        internal fun readProcessStartUptime(fallbackUptimeMs: Long): Long =
            if (Build.VERSION.SDK_INT >= 24) {
                try {
                    Api24ProcessStart.startUptimeMillis()
                } catch (_: Throwable) {
                    fallbackUptimeMs
                }
            } else {
                fallbackUptimeMs
            }
    }
}

@RequiresApi(24)
private object Api24ProcessStart {
    fun startUptimeMillis(): Long = Process.getStartUptimeMillis()
}

/** Reads `/proc/self/stat` field 22 (process starttime in clock ticks since boot) off the main thread. */
internal object AndroidProcStat {
    // Fields after the closing ')' of comm start at field 3 (state); field 22 (starttime) is index 19.
    private const val START_TIME_INDEX = 22 - 3

    fun readSelfStartTicks(): Long? = try {
        parseStartTicks(File("/proc/self/stat").readText())
    } catch (_: Throwable) {
        null
    }

    fun parseStartTicks(statText: String): Long? {
        val close = statText.lastIndexOf(')')
        if (close < 0 || close + 1 >= statText.length) return null
        val after = statText.substring(close + 1).trim()
        if (after.isEmpty()) return null
        val fields = after.split(Regex("\\s+"))
        val raw = fields.getOrNull(START_TIME_INDEX) ?: return null
        val ticks = raw.toLongOrNull() ?: return null
        return if (ticks >= 0L) ticks else null
    }
}

/** Reads the current process importance (`IMPORTANCE_FOREGROUND` vs service/cached/etc.) off the main thread. */
private object AndroidProcessImportance {
    fun isForeground(): Boolean? = try {
        val state = ActivityManager.RunningAppProcessInfo()
        ActivityManager.getMyMemoryState(state)
        state.importance <= ActivityManager.RunningAppProcessInfo.IMPORTANCE_FOREGROUND
    } catch (_: Throwable) {
        null
    }
}

internal interface DrawObserverPort {
    fun addOnDrawListener(listener: ViewTreeObserver.OnDrawListener)
    fun removeOnDrawListener(listener: ViewTreeObserver.OnDrawListener)
}

/**
 * One-shot first rendered frame hook using `ViewTreeObserver.OnDrawListener` + `postAtFrontOfQueue`.
 * If the decor view is not yet attached to a window (common during `onActivityResumed` on API 23-25,
 * where pre-attach observers do not preserve `OnDrawListener`s across `ViewTreeObserver.merge()`),
 * registration is deferred until `onViewAttachedToWindow`.
 */
internal object AndroidFirstFrameHook {
    fun attach(activity: Activity, onDrawn: () -> Unit) {
        attach(activity, onDrawn) { runnable -> Handler(Looper.getMainLooper()).postAtFrontOfQueue(runnable) }
    }

    internal fun attach(
        activity: Activity,
        onDrawn: () -> Unit,
        observerOf: (View) -> DrawObserverPort = ::viewTreeObserverPort,
        postAtFront: (Runnable) -> Unit,
    ) {
        val decor = activity.window?.decorView ?: return
        attachToView(decor, onDrawn, observerOf, postAtFront)
    }

    internal fun attachToView(
        decor: View,
        onDrawn: () -> Unit,
        observerOf: (View) -> DrawObserverPort = ::viewTreeObserverPort,
        postAtFront: (Runnable) -> Unit,
    ) {
        var fired = false
        val listener = object : ViewTreeObserver.OnDrawListener {
            override fun onDraw() {
                if (fired) return
                fired = true
                // Remove outside onDraw (removing inside onDraw throws IllegalStateException) and fire right after frame traversal.
                postAtFront(Runnable {
                    try {
                        observerOf(decor).removeOnDrawListener(this)
                    } catch (_: Throwable) {
                        // Observer already dead.
                    }
                    onDrawn()
                })
            }
        }
        val register = {
            try {
                observerOf(decor).addOnDrawListener(listener)
            } catch (_: Throwable) {
                // Window without a live ViewTreeObserver.
            }
        }
        if (decor.isAttachedToWindow) {
            register()
        } else {
            decor.addOnAttachStateChangeListener(object : View.OnAttachStateChangeListener {
                override fun onViewAttachedToWindow(v: View) {
                    v.removeOnAttachStateChangeListener(this)
                    register()
                }

                override fun onViewDetachedFromWindow(v: View) = Unit
            })
        }
    }

    private fun viewTreeObserverPort(decor: View): DrawObserverPort = object : DrawObserverPort {
        override fun addOnDrawListener(listener: ViewTreeObserver.OnDrawListener) {
            val observer = decor.viewTreeObserver
            if (observer.isAlive) observer.addOnDrawListener(listener)
        }

        override fun removeOnDrawListener(listener: ViewTreeObserver.OnDrawListener) {
            val observer = decor.viewTreeObserver
            if (observer.isAlive) observer.removeOnDrawListener(listener)
        }
    }
}

/**
 * Observes `androidx.activity.FullyDrawnReporter` reflectively when the host Activity is a `ComponentActivity`,
 * without making `androidx.activity` a mandatory dependency of `:lionscope`.
 * Skips Activities that already reported fully drawn and ignores synchronous replay callbacks during registration.
 */
internal object ReflectiveFullyDrawnHook {
    fun attach(activity: Activity, onFullyDrawn: () -> Unit) {
        try {
            val getter = activity.javaClass.getMethod("getFullyDrawnReporter")
            val reporter = getter.invoke(activity) ?: return
            val alreadyReported = try {
                reporter.javaClass.getMethod("isFullyDrawnReported").invoke(reporter) as? Boolean
            } catch (_: Throwable) {
                null
            }
            if (alreadyReported == true) return
            val addMethod = reporter.javaClass.methods.firstOrNull {
                it.name == "addOnReportDrawnListener" && it.parameterTypes.size == 1
            } ?: return
            val paramType = addMethod.parameterTypes[0]
            if (!paramType.isInterface) return
            var registering = true
            val proxy = Proxy.newProxyInstance(paramType.classLoader, arrayOf(paramType)) { _, method, _ ->
                if (method.name == "invoke") {
                    if (!registering) onFullyDrawn()
                    Unit
                } else {
                    null
                }
            }
            addMethod.invoke(reporter, proxy)
            registering = false
        } catch (_: Throwable) {
            // Not a ComponentActivity or older androidx.activity without FullyDrawnReporter; fall back to ADB/API 35+/manual hook.
        }
    }
}

@RequiresApi(35)
internal object Api35StartInfo {
    private val backgroundExecutor: Executor by lazy {
        Executors.newSingleThreadExecutor { r ->
            Thread(r, "lionscope-startinfo").apply { isDaemon = true }
        }
    }

    fun defaultExecutor(): Executor = backgroundExecutor

    fun observe(context: Context, executor: Executor, main: MainScheduler, onInfo: (OsStartInfo) -> Unit) {
        executor.execute {
            try {
                val am = context.getSystemService(Context.ACTIVITY_SERVICE) as? ActivityManager ?: return@execute
                deliverHistory(am, main, onInfo)
                am.addApplicationStartInfoCompletionListener(
                    executor,
                    Consumer { info ->
                        // Runs on the executor thread, outside the registration try: a throw here would reach the
                        // default uncaught-exception handler and crash the host app.
                        try {
                            if (info.pid == Process.myPid()) {
                                val converted = convert(info)
                                if (converted != null) main.post(Runnable { guarded { onInfo(converted) } })
                            }
                        } catch (_: Throwable) {
                            // Best-effort OS telemetry.
                        }
                    },
                )
            } catch (_: Throwable) {
                // Best-effort OS telemetry.
            }
        }
    }

    fun fetchRecent(context: Context, executor: Executor, main: MainScheduler, onInfo: (OsStartInfo) -> Unit) {
        executor.execute {
            try {
                val am = context.getSystemService(Context.ACTIVITY_SERVICE) as? ActivityManager ?: return@execute
                deliverHistory(am, main, onInfo)
            } catch (_: Throwable) {
                // Best-effort OS telemetry.
            }
        }
    }

    private fun deliverHistory(am: ActivityManager, main: MainScheduler, onInfo: (OsStartInfo) -> Unit) {
        val myPid = Process.myPid()
        // History comes newest-first; apply oldest-first so run 1 matches before later warm/hot runs.
        val records = am.getHistoricalProcessStartReasons(MAX_HISTORY_RECORDS)
            .filter { it.pid == myPid }
            .asReversed()
        for (record in records) {
            val converted = convert(record)
            if (converted != null) main.post(Runnable { guarded { onInfo(converted) } })
        }
    }

    internal fun convert(info: ApplicationStartInfo): OsStartInfo? {
        val timestamps = info.startupTimestamps
        val originNs = timestamps[ApplicationStartInfo.START_TIMESTAMP_LAUNCH]
            ?: timestamps[ApplicationStartInfo.START_TIMESTAMP_FORK]
            ?: return null
        fun offsetMs(key: Int): Double? {
            val ns = timestamps[key] ?: return null
            return ((ns - originNs).coerceAtLeast(0L)) / 1_000_000.0
        }
        val type = when (info.startType) {
            ApplicationStartInfo.START_TYPE_COLD -> AppStartupType.COLD
            ApplicationStartInfo.START_TYPE_WARM -> AppStartupType.WARM
            ApplicationStartInfo.START_TYPE_HOT -> AppStartupType.HOT
            else -> AppStartupType.UNKNOWN
        }
        val isForegroundLaunch = when (info.reason) {
            ApplicationStartInfo.START_REASON_LAUNCHER,
            ApplicationStartInfo.START_REASON_LAUNCHER_RECENTS,
            ApplicationStartInfo.START_REASON_START_ACTIVITY,
            -> true
            ApplicationStartInfo.START_REASON_ALARM,
            ApplicationStartInfo.START_REASON_BACKUP,
            ApplicationStartInfo.START_REASON_BOOT_COMPLETE,
            ApplicationStartInfo.START_REASON_BROADCAST,
            ApplicationStartInfo.START_REASON_CONTENT_PROVIDER,
            ApplicationStartInfo.START_REASON_JOB,
            ApplicationStartInfo.START_REASON_PUSH,
            ApplicationStartInfo.START_REASON_SERVICE,
            -> false
            else -> timestamps[ApplicationStartInfo.START_TIMESTAMP_LAUNCH] != null
        }
        return OsStartInfo(
            startType = type,
            originUptimeMs = originNs / 1_000_000L,
            bindApplicationMs = offsetMs(ApplicationStartInfo.START_TIMESTAMP_BIND_APPLICATION),
            appOnCreateMs = offsetMs(ApplicationStartInfo.START_TIMESTAMP_APPLICATION_ONCREATE),
            firstFrameMs = offsetMs(ApplicationStartInfo.START_TIMESTAMP_FIRST_FRAME),
            fullyDrawnMs = offsetMs(ApplicationStartInfo.START_TIMESTAMP_FULLY_DRAWN),
            isForegroundLaunch = isForegroundLaunch,
        )
    }

    private const val MAX_HISTORY_RECORDS = 8
}
