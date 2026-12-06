package io.github.risyadul.lionscope.probe

import android.app.Application
import android.os.Build
import android.util.Log
import io.github.risyadul.lionscope.ClockAnchor
import io.github.risyadul.lionscope.DEVICE_PROTOCOL_V16
import io.github.risyadul.lionscope.DeviceLink
import io.github.risyadul.lionscope.DeviceMessages
import io.github.risyadul.lionscope.LOG_TAG
import io.github.risyadul.lionscope.LinkPort
import io.github.risyadul.lionscope.MAX_DEVICE_LINE_BYTES
import io.github.risyadul.lionscope.MAX_METHOD_STATS_ROWS
import io.github.risyadul.lionscope.MAX_SPANS_PER_BATCH
import io.github.risyadul.lionscope.MethodStatsRow
import io.github.risyadul.lionscope.ScreenRef
import io.github.risyadul.lionscope.SdkSpan
import io.github.risyadul.lionscope.SemanticHookSupport
import io.github.risyadul.lionscope.StackFrames
import io.github.risyadul.lionscope.isFatal
import io.github.risyadul.lionscope.lowerThreadPriority
import java.util.concurrent.ConcurrentLinkedQueue
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong
import java.util.concurrent.locks.LockSupport
import java.util.concurrent.locks.ReentrantLock
import kotlin.concurrent.withLock

/**
 * Coordinates the debug SDK recorder lifecycle (ADR 0005):
 *
 * - Eligibility without a `Context` or disk I/O (via plugin-generated `LionscopeBuildInfo.MAIN_PROCESS_NAME` + API 28+
 *   `Application.getProcessName()`, or provisional buffering on API 23–27 confirmed by `LionscopeInitializer` or
 *   dropped when the 30 s startup window expires). Works identically regardless of whether `LionscopeInitializer`
 *   ([confirmMainProcess]) or the first instrumented method ([bootstrap]) runs first, and stays completely off when
 *   `LionscopeBuildInfo` is absent (SDK used without the Gradle plugin).
 * - Deadlock-free `Probe` handoff: `Probe.<clinit>` is trivial, and [TimelineRecorder] never invokes `Probe.*` while
 *   holding [stateLock].
 * - Lock-free main-thread screen transitions: [onScreenTransition] only publishes [currentVisitId] (one volatile
 *   write), enqueues onto lock-free queues, and unparks the sender thread without ever touching [stateLock]. The
 *   sender thread owns [MethodTable.Snapshotter] exclusively and runs all table walks and label resolution off
 *   [stateLock].
 * - Startup buffer (spans flagged `startup: true`, startup screen visits, and startup per-visit `methodStats`) held in
 *   memory for up to 30 s, sent ONLY into the first verified Protocol 16 profiling session (startup screens queued
 *   before calibration so they never trail live screens), and cleared when the window expires or the session ends.
 */
internal class TimelineRecorder(
    private val nanoTime: () -> Long = System::nanoTime,
    private val wallClock: () -> Long = System::currentTimeMillis,
    private val apiLevel: Int = Build.VERSION.SDK_INT,
    private val readBuildInfoMainProcess: () -> String? = ::reflectBuildInfoMainProcessName,
    private val readApi28ProcessName: () -> String? = ::readAndroidProcessName,
    private val startupWindowMs: Long = RecorderConfig.DEFAULT_STARTUP_WINDOW_MS,
    private val flushIntervalMs: Long = RecorderConfig.DEFAULT_FLUSH_INTERVAL_MS,
    private val tableBits: Int = MethodTable.DEFAULT_BITS,
    private val ringCapacity: Int = RecorderConfig.SPAN_RING_CAPACITY,
    private val composeStatsMaxEntries: Int = ComposeStatsTable.DEFAULT_MAX_ENTRIES,
    private val calibrator: () -> CalibrationResult = { ProbeCalibrator.calibrate(nanoTime = nanoTime) },
    private val traceBridge: TraceBridge = AndroidTraceBridge,
    private val bindToProbe: Boolean = false,
    private val runSenderThread: Boolean = true,
    private val isMainThread: (() -> Boolean)? = null,
    private val currentTid: (() -> Int)? = null,
    private val readBuildInfoThresholds: () -> BuildThresholds? = ::reflectBuildInfoThresholds,
    private val applyThresholds: (BuildThresholds) -> Unit = { thresholds ->
        if (bindToProbe) {
            RecorderConfig.configureThresholds(
                appThresholdMs = thresholds.appThresholdMs,
                deepThresholdMs = thresholds.deepThresholdMs,
                semanticThresholdMs = thresholds.semanticThresholdMs,
            )
        }
    },
    private val readBuildInfoAppPackage: () -> String? = ::reflectBuildInfoApplicationId,
    private val onHotPackageReport: (HotPackageReport) -> Unit = HotPackageReport::logToLogcat,
) {
    /** Build-time scope and span thresholds read once from plugin-generated `LionscopeBuildInfo`. */
    internal data class BuildThresholds(
        val appThresholdMs: Long = RecorderConfig.DEFAULT_APP_THRESHOLD_MS,
        val deepThresholdMs: Long = RecorderConfig.DEFAULT_DEEP_THRESHOLD_MS,
        val semanticThresholdMs: Long = RecorderConfig.DEFAULT_SEMANTIC_THRESHOLD_MS,
        val methodScope: String? = null,
    )
    internal enum class Eligibility {
        /** Eligibility has not been evaluated yet. */
        UNINITIALIZED,

        /** No `LionscopeBuildInfo` present (SDK used manually without the Gradle plugin); recorder stays off. */
        NO_BUILD_INFO,

        /** API 23–27 with `LionscopeBuildInfo`: recording provisionally until `LionscopeInitializer` confirms or 30 s expires. */
        PROVISIONAL,

        /** Main process of an instrumented debuggable build confirmed (API 28+ static match or `LionscopeInitializer`). */
        CONFIRMED_MAIN,

        /** Secondary process or non-debuggable build; recorder stays permanently off. */
        INELIGIBLE,
    }

    internal enum class Mode {
        OFF,
        STARTUP_BUFFERING,
        SESSION_ACTIVE,
    }

    internal data class BufferedScreenVisit(
        val ts: Long,
        val screen: ScreenRef?,
        val visit: Int?,
        val monoNs: Long,
    )

    internal data class BufferedMethodStats(
        val visit: Int,
        val truncated: Boolean,
        val rows: List<MethodStatsRow>,
        val calls: Long,
        val untracked: Long,
    )

    private data class VisitTransition(
        val seq: Long,
        val previousVisit: Int,
        val newVisit: Int,
        val ts: Long,
        val screen: ScreenRef?,
        val monoNs: Long,
    )

    private data class ProbeAction(
        val epoch: Long,
        val enable: Boolean,
        val table: MethodTable?,
        val ring: SpanRing?,
        val releaseBuffers: Boolean,
        val keepRunningIfAlreadyOn: Boolean,
    )

    private data class SessionStartPlan(
        val probeAction: ProbeAction?,
        val replayScreens: List<BufferedScreenVisit>,
        val resendCurrentScreenFallback: Boolean,
    )

    @Volatile
    var eligibility: Eligibility = Eligibility.UNINITIALIZED
        private set

    @Volatile
    var mode: Mode = Mode.OFF
        private set

    /** Incremented each time recording starts fresh from [Mode.OFF] (used by Compose tracer stale-frame recovery). */
    @Volatile
    var recordingEpoch: Int = 0
        private set

    /** Active screen visit id published by the main thread (one volatile write per screen transition; 0 = none). */
    @Volatile
    var currentVisitId: Int = 0
        private set

    /** Internal label resolver seam supplied by #83; read only on the sender thread at encode time. */
    @Volatile
    var labelResolver: MethodLabelResolver? = null

    /** Cached warm-JIT calibration from the active session (null before calibration runs). */
    @Volatile
    var calibration: CalibrationResult? = null
        private set

    /** Last session-end hot-package report generated on the sender thread (null before first completed session). */
    @Volatile
    var lastHotPackageReport: HotPackageReport? = null
        private set

    private val stateLock = ReentrantLock()
    private val composeStatsLock = Any()

    private var table: MethodTable? = null
    private var snapshotter: MethodTable.Snapshotter? = null
    private var ring: SpanRing? = null

    @Volatile
    private var composeStats: ComposeStatsTable? = null
    private var composeSnapshotter: ComposeStatsTable.Snapshotter? = null

    @Volatile
    private var cachedMainThread: Thread? = null

    private var link: LinkPort? = null
    private var sessionActive = false
    @Volatile
    private var sessionGeneration = 0
    private var probeEpoch = 0L
    private var lastObservedVisitForMainThread = 0
    private var buildInfoApplied = false
    @Volatile
    private var configuredScopeName: String? = null
    @Volatile
    private var resolvedAppPackage: String? = null

    private var startupDeadlineMonoNs: Long = 0L
    private var startupFlushed = false
    private var startupExpired = false
    private var startupDataPending = false
    private var deferredResendPending = false
    private var startupTransitionCutoffSeq = 0L
    private var dropTransitionsUpToSeq = 0L
    private var needsBaselineReset = false
    private var clearStartupHotPackages = false
    private var resetSessionHotPackages = false
    private var pendingSessionEndReport = false
    private var pendingEndReportProbeNs: Double? = null

    private val transitionSeq = AtomicLong(0L)
    private val liveScreenSentInSession = AtomicBoolean(false)
    private val startupScreenQueue = ConcurrentLinkedQueue<BufferedScreenVisit>()
    private val startupScreenQueueSize = AtomicInteger(0)
    private val startupMethodStats = ArrayList<BufferedMethodStats>()
    private val pendingTransitions = ConcurrentLinkedQueue<VisitTransition>()
    // Sender-thread-only package call accumulators (never touched on the probe hot path or main thread).
    private val startupHotPackages = HotPackageAccumulator()
    private val sessionHotPackages = HotPackageAccumulator()

    private var spanSeq = 0
    private var senderStarted = false
    @Volatile
    private var closed = false
    @Volatile
    private var senderThread: Thread? = null

    /** Internal semantic-span recording API for network, SQLite, inflate, image, and Compose hooks. */
    val semanticSpans: SemanticSpanRecorder = SemanticSpanRecorder(
        isRecording = { mode != Mode.OFF },
        ringProvider = { ring },
        thresholdNs = { RecorderConfig.semanticThresholdNs },
        nanoTime = nanoTime,
        trace = traceBridge,
        isStartupMode = { mode == Mode.STARTUP_BUFFERING },
        currentVisitId = { currentVisitId },
        currentSessionGeneration = { sessionGeneration },
        currentRecordingEpoch = { recordingEpoch },
    )

    /**
     * Evaluates eligibility without a `Context` or disk I/O (called lazily on the first `Probe.i()` / `Probe.ci()`,
     * never from `Probe.<clinit>`).
     *
     * - If `LionscopeBuildInfo` is absent: marks [Eligibility.NO_BUILD_INFO] and leaves the recorder off.
     * - API 28+: compares `Application.getProcessName()` with `LionscopeBuildInfo.MAIN_PROCESS_NAME`; starts startup
     *   buffering immediately on match, or marks [Eligibility.INELIGIBLE] on mismatch without allocating buffers.
     * - API 23–27: starts [Eligibility.PROVISIONAL] startup buffering; [confirmMainProcess] confirms it, or
     *   [startupWindowMs] expiry drops the buffer and disables recording in secondary processes.
     */
    fun bootstrap() {
        val action: ProbeAction? = stateLock.withLock {
            if (eligibility != Eligibility.UNINITIALIZED) {
                return@withLock when {
                    eligibility == Eligibility.INELIGIBLE || eligibility == Eligibility.NO_BUILD_INFO ->
                        stopProbeActionLocked(releaseBuffers = false)
                    mode != Mode.OFF && table != null && ring != null ->
                        startProbeActionLocked(keepRunningIfAlreadyOn = true)
                    else ->
                        stopProbeActionLocked(releaseBuffers = false)
                }
            }
            val mainProcess = readMainProcessNameSafely()
            if (mainProcess.isNullOrEmpty()) {
                eligibility = Eligibility.NO_BUILD_INFO
                return@withLock stopProbeActionLocked(releaseBuffers = false)
            }
            if (apiLevel >= 28) {
                val current = try {
                    readApi28ProcessName()
                } catch (_: Throwable) {
                    null
                }
                if (current == mainProcess) {
                    eligibility = Eligibility.CONFIRMED_MAIN
                    applyBuildInfoConfigOnceLocked(mainProcess)
                    beginStartupBufferingLocked()
                } else {
                    eligibility = Eligibility.INELIGIBLE
                    stopProbeActionLocked(releaseBuffers = true)
                }
            } else {
                eligibility = Eligibility.PROVISIONAL
                applyBuildInfoConfigOnceLocked(mainProcess)
                beginStartupBufferingLocked()
            }
        }
        applyProbeAction(action)
        signalSender()
    }

    /**
     * Called by `LionscopeRuntime.installIfEligible` once debuggable + main process is verified.
     *
     * <p>When this runs before the first instrumented method (the usual Android order, because `LionscopeInitializer`
     * is a ContentProvider), it evaluates `LionscopeBuildInfo` immediately and starts the 30 s startup buffer if the
     * build is instrumented. Outside instrumented builds (`LionscopeBuildInfo` absent), the recorder remains off.
     */
    fun confirmMainProcess() {
        var sessionPlan: SessionStartPlan? = null
        var standaloneAction: ProbeAction? = null
        var activeLink: LinkPort? = null

        stateLock.withLock {
            if (eligibility == Eligibility.INELIGIBLE || eligibility == Eligibility.NO_BUILD_INFO) return
            if (eligibility == Eligibility.UNINITIALIZED) {
                val mainProcess = readMainProcessNameSafely()
                if (mainProcess.isNullOrEmpty()) {
                    eligibility = Eligibility.NO_BUILD_INFO
                    standaloneAction = stopProbeActionLocked(releaseBuffers = false)
                    return@withLock
                }
                eligibility = Eligibility.CONFIRMED_MAIN
                applyBuildInfoConfigOnceLocked(mainProcess)
            } else {
                eligibility = Eligibility.CONFIRMED_MAIN
            }

            val currentLink = link
            if (sessionActive && currentLink != null && isVerifiedV16(currentLink) && mode != Mode.SESSION_ACTIVE) {
                activeLink = currentLink
                sessionPlan = enterSessionActiveLocked()
            } else if (mode == Mode.OFF && !startupExpired && !startupFlushed) {
                standaloneAction = beginStartupBufferingLocked()
            }
        }

        val plan = sessionPlan
        if (plan != null) {
            applyProbeAction(plan.probeAction)
            val targetLink = activeLink
            if (targetLink != null) {
                dispatchStartupScreens(targetLink, plan)
            }
        } else {
            applyProbeAction(standaloneAction)
        }
        signalSender()
    }

    /** Called when runtime checks prove this process is non-debuggable or not the main process. */
    fun markIneligible() {
        val action: ProbeAction = stateLock.withLock {
            eligibility = Eligibility.INELIGIBLE
            mode = Mode.OFF
            sessionActive = false
            sessionGeneration++
            startupExpired = true
            startupFlushed = true
            startupDataPending = false
            dropStartupBuffersLocked()
            clearStartupHotPackages = true
            resetSessionHotPackages = true
            pendingSessionEndReport = false
            pendingEndReportProbeNs = null
            dropTransitionsUpToSeq = transitionSeq.get()
            ring?.clear()
            table = null
            snapshotter = null
            ring = null
            synchronized(composeStatsLock) {
                composeStats = null
            }
            stopProbeActionLocked(releaseBuffers = true)
        }
        applyProbeAction(action)
        if (this === shared) {
            SemanticHookSupport.notifySessionStateChanged()
        }
        signalSender()
    }

    /** Attaches to [DeviceLink] before [DeviceLink.start]; listens only to profiling sessions (not inspect links). */
    fun attach(deviceLink: LinkPort) {
        stateLock.withLock {
            link = deviceLink
        }
        deviceLink.addSessionListener { active ->
            onSessionStateChanged(deviceLink, active)
        }
    }

    /**
     * Called on the main thread when [ScreenTracker] resolves a screen transition.
     *
     * <p>Performs one volatile write ([currentVisitId]), enqueues onto lock-free queues, and unparks the sender
     * thread. Never acquires [stateLock] and never walks the method table or encodes JSON.
     */
    fun onScreenTransition(ts: Long, screen: ScreenRef?, visit: Int?, monoNs: Long) {
        val newVisit = visit?.takeIf { it >= 1 } ?: 0
        val prevVisit = lastObservedVisitForMainThread
        lastObservedVisitForMainThread = newVisit
        currentVisitId = newVisit
        val curMode = mode
        if (curMode == Mode.OFF) return
        val clampedMonoNs = monoNs.coerceAtLeast(0L)
        val seq = transitionSeq.incrementAndGet()
        if (curMode == Mode.STARTUP_BUFFERING) {
            offerStartupScreenVisit(
                BufferedScreenVisit(
                    ts = ts,
                    screen = screen,
                    visit = newVisit.takeIf { it >= 1 },
                    monoNs = clampedMonoNs,
                ),
            )
            // Re-check mode after enqueue: if enterSessionActiveLocked drained startupScreenQueue concurrently,
            // mark liveScreenSentInSession so no stale startup replay overwrites this live transition.
            if (mode == Mode.SESSION_ACTIVE && newVisit >= 1) {
                liveScreenSentInSession.set(true)
            }
        } else if (curMode == Mode.SESSION_ACTIVE && newVisit >= 1) {
            liveScreenSentInSession.set(true)
        }
        pendingTransitions.offer(
            VisitTransition(
                seq = seq,
                previousVisit = prevVisit,
                newVisit = newVisit,
                ts = ts,
                screen = screen,
                monoNs = clampedMonoNs,
            ),
        )
        signalSender()
    }

    /** Handles a profiling session starting or ending on [deviceLink]. */
    fun onSessionStateChanged(deviceLink: LinkPort, active: Boolean) {
        var sessionPlan: SessionStartPlan? = null
        var stopAction: ProbeAction? = null

        stateLock.withLock {
            link = deviceLink
            sessionGeneration++
            val verifiedV16 = active && isVerifiedV16(deviceLink)
            sessionActive = verifiedV16
            if (verifiedV16) {
                if (eligibility == Eligibility.UNINITIALIZED) {
                    val mainProcess = readMainProcessNameSafely()
                    if (mainProcess.isNullOrEmpty()) {
                        eligibility = Eligibility.NO_BUILD_INFO
                        stopAction = stopProbeActionLocked(releaseBuffers = false)
                        return@withLock
                    }
                    eligibility = Eligibility.CONFIRMED_MAIN
                    applyBuildInfoConfigOnceLocked(mainProcess)
                }
                if (eligibility == Eligibility.INELIGIBLE || eligibility == Eligibility.NO_BUILD_INFO) {
                    return@withLock
                }
                if (eligibility == Eligibility.PROVISIONAL) {
                    eligibility = Eligibility.CONFIRMED_MAIN
                }
                sessionPlan = enterSessionActiveLocked()
            } else if (mode == Mode.SESSION_ACTIVE) {
                stopAction = exitSessionActiveLocked()
            }
            // Note: if an unproven, inspect-only, or v15 link connects during the startup window,
            // startup buffering stays intact in memory (never sent to that link) until a verified v16
            // session connects or the 30 s startup window expires.
        }

        val plan = sessionPlan
        if (plan != null) {
            applyProbeAction(plan.probeAction)
            dispatchStartupScreens(deviceLink, plan)
        } else {
            applyProbeAction(stopAction)
        }
        if (this === shared) {
            SemanticHookSupport.notifySessionStateChanged()
        }
        signalSender()
    }

    /** True when startup screen visits are queued to be replayed into a newly welcomed verified v16 session. */
    fun hasPendingStartupScreenVisits(): Boolean = stateLock.withLock {
        val pending = !startupFlushed &&
            !startupExpired &&
            mode == Mode.STARTUP_BUFFERING &&
            nanoTime() < startupDeadlineMonoNs &&
            startupScreenQueue.isNotEmpty()
        if (pending) {
            deferredResendPending = true
        }
        pending
    }

    /** True when the recorder is eligible to trace this process (instrumented debug build in main process). */
    internal fun isEligibleForTracing(): Boolean =
        eligibility == Eligibility.CONFIRMED_MAIN || eligibility == Eligibility.PROVISIONAL

    /** True while startup buffering or a verified Protocol 16 profiling session is active. */
    internal fun isRecording(): Boolean = mode != Mode.OFF

    /** Monotonic nanosecond clock matching [semanticSpans] and `spans` clock anchors. */
    internal fun nowNanos(): Long = nanoTime()

    /** True when the calling thread is the app's main thread (matching [SpanRing] thread attribution). */
    internal fun isOnMainThread(): Boolean {
        val override = isMainThread
        if (override != null) return override()
        var main = cachedMainThread
        if (main == null) {
            main = try {
                android.os.Looper.getMainLooper()?.thread
            } catch (_: Throwable) {
                null
            }
            if (main != null) {
                cachedMainThread = main
            }
        }
        return main != null && Thread.currentThread() === main
    }

    /** Causal screen visit id for spans started on the main thread (0 when off main thread or outside a visit). */
    internal fun currentMainThreadVisitId(): Int =
        if (isOnMainThread()) currentVisitId else 0

    /**
     * Records one completed composable invocation into the lazy per-composable aggregate table (never acquires
     * [stateLock]) and returns the table [ComposeStatsTable.Entry] (or null if off/full) for caller-side caching.
     */
    internal fun recordComposeAggregate(key: String, name: String, lib: String, durNs: Long): ComposeStatsTable.Entry? {
        if (mode == Mode.OFF) return null
        val stats = composeStats ?: ensureComposeStatsAllocated() ?: return null
        return stats.record(key, name, lib, durNs)
    }

    /** Exposed for deterministic unit tests and internal inspection; null until recording first turns on. */
    internal fun methodTable(): MethodTable? = table

    /** Exposed for deterministic unit tests and internal inspection; null until recording first turns on. */
    internal fun spanRing(): SpanRing? = ring

    /** Exposed for deterministic unit tests; null until the first composable invocation is recorded. */
    internal fun composeStatsTable(): ComposeStatsTable? = composeStats

    /** Exposed for regression tests verifying the sender parks instead of busy-spinning. */
    internal fun senderThreadForTest(): Thread? = senderThread

    /**
     * Runs one full sender-thread cycle synchronously (check startup expiry, drain transitions off-lock, calibrate,
     * flush startup spans/stats or live spans/stats). Used by both the background sender loop and headless unit tests
     * (`runSenderThread = false`).
     */
    fun pumpOnce() {
        var expireAction: ProbeAction? = null
        val currentMode: Mode
        val candidateLink: LinkPort?
        val isActiveSession: Boolean
        val activeGen: Int
        val snap: MethodTable.Snapshotter?
        val resetBaseline: Boolean
        val dropUpTo: Long
        val startupCutoff: Long
        val needStartupFlush: Boolean
        val needCalibration: Boolean
        val doClearStartupHot: Boolean
        val doResetSessionHot: Boolean
        val doEmitEndReport: Boolean
        val endReportProbeNs: Double?
        val resolver = labelResolver
        val appPkg = resolvedAppPackage
        val scopeName = configuredScopeName

        stateLock.withLock {
            if (mode == Mode.STARTUP_BUFFERING && nanoTime() >= startupDeadlineMonoNs) {
                expireAction = expireStartupWindowLocked()
                currentMode = Mode.OFF
                candidateLink = null
                isActiveSession = false
                activeGen = sessionGeneration
                snap = null
                resetBaseline = false
                dropUpTo = dropTransitionsUpToSeq
                startupCutoff = 0L
                needStartupFlush = false
                needCalibration = false
                doClearStartupHot = true
                clearStartupHotPackages = false
                doResetSessionHot = false
                doEmitEndReport = false
                endReportProbeNs = null
                return@withLock
            }
            currentMode = mode
            candidateLink = link
            isActiveSession = sessionActive
            activeGen = sessionGeneration
            snap = snapshotter
            resetBaseline = needsBaselineReset
            if (resetBaseline) {
                needsBaselineReset = false
            }
            dropUpTo = dropTransitionsUpToSeq
            startupCutoff = startupTransitionCutoffSeq
            needStartupFlush = currentMode == Mode.SESSION_ACTIVE &&
                !startupFlushed &&
                !startupExpired &&
                startupDataPending &&
                nanoTime() < startupDeadlineMonoNs
            needCalibration = currentMode == Mode.SESSION_ACTIVE && calibration == null
            doClearStartupHot = clearStartupHotPackages
            if (doClearStartupHot) {
                clearStartupHotPackages = false
            }
            doResetSessionHot = resetSessionHotPackages
            if (doResetSessionHot) {
                resetSessionHotPackages = false
            }
            doEmitEndReport = currentMode == Mode.OFF && pendingSessionEndReport
            if (doEmitEndReport) {
                pendingSessionEndReport = false
                endReportProbeNs = pendingEndReportProbeNs
                pendingEndReportProbeNs = null
            } else {
                endReportProbeNs = null
            }
        }

        if (doClearStartupHot) {
            startupHotPackages.clear()
        }
        if (doResetSessionHot) {
            sessionHotPackages.clear()
        }

        if (expireAction != null) {
            applyProbeAction(expireAction)
            if (this === shared) {
                SemanticHookSupport.notifySessionStateChanged()
            }
            drainAndDiscardPending(Long.MAX_VALUE)
            return
        }

        if (currentMode == Mode.OFF) {
            drainAndDiscardPending(dropUpTo)
            if (doEmitEndReport) {
                emitHotPackageReportOffLock(snap, resolver, appPkg, endReportProbeNs, scopeName)
            }
            return
        }

        if (currentMode == Mode.STARTUP_BUFFERING) {
            // Walk the method and Compose tables and resolve labels strictly off stateLock.
            val composeSnap = ensureComposeSnapshotter()
            val produced = drainStartupTransitionsOffLock(snap, composeSnap, resolver, appPkg, maxSeq = Long.MAX_VALUE)
            if (produced.isNotEmpty()) {
                stateLock.withLock {
                    if (mode == Mode.STARTUP_BUFFERING && !startupExpired) {
                        for (entry in produced) {
                            appendStartupMethodStatsLocked(entry)
                        }
                    }
                }
            }
            return
        }

        // SESSION_ACTIVE
        val targetLink = candidateLink
        if (targetLink == null || !isActiveSession || !isVerifiedV16(targetLink)) {
            return
        }

        val composeSnap = ensureComposeSnapshotter()
        if (resetBaseline) {
            snap?.advanceBaseline()
            composeSnap?.advanceBaseline()
        }
        if (dropUpTo > 0L) {
            drainAndDiscardPending(dropUpTo)
        }

        // Drain any remaining startup transitions (enqueued before SESSION_ACTIVE began) off-lock before live ones.
        val lateStartupStats = if (needStartupFlush && startupCutoff > 0L) {
            drainStartupTransitionsOffLock(snap, composeSnap, resolver, appPkg, maxSeq = startupCutoff)
        } else {
            emptyList()
        }

        // Run calibration off the lock and off the main thread once at session start (after startup screens were already
        // queued in onSessionStateChanged so calibration never delays startup screens behind live screens).
        if (needCalibration) {
            val result = try {
                calibrator()
            } catch (t: Throwable) {
                if (isFatal(t)) throw t
                null
            }
            if (result != null) {
                calibration = result
            }
        }

        val probeNs = currentProbeNsPerCall()

        // Flush startup spans and startup methodStats once into the first verified v16 session (guarded by generation).
        if (needStartupFlush) {
            val startupStats: List<BufferedMethodStats>
            val shouldSendStartup: Boolean
            stateLock.withLock {
                shouldSendStartup = mode == Mode.SESSION_ACTIVE &&
                    sessionGeneration == activeGen &&
                    !startupFlushed &&
                    !startupExpired &&
                    nanoTime() < startupDeadlineMonoNs
                if (shouldSendStartup) {
                    startupFlushed = true
                    startupDataPending = false
                    startupStats = if (lateStartupStats.isEmpty()) {
                        startupMethodStats.toList()
                    } else {
                        ArrayList<BufferedMethodStats>(startupMethodStats.size + lateStartupStats.size).apply {
                            addAll(startupMethodStats)
                            addAll(lateStartupStats)
                        }
                    }
                    startupMethodStats.clear()
                } else {
                    startupStats = emptyList()
                }
            }
            if (shouldSendStartup) {
                sessionHotPackages.mergeFrom(startupHotPackages)
                startupHotPackages.clear()
                flushSpanRing(targetLink, activeGen)
                for (stats in startupStats) {
                    if (mode != Mode.SESSION_ACTIVE || sessionGeneration != activeGen) return
                    sendMethodStats(targetLink, stats.visit, stats.truncated, stats.rows, stats.calls, probeNs, stats.untracked)
                }
            }
        }

        // Drain live visit transitions off-lock and flush live spans + methodStats.
        if (mode != Mode.SESSION_ACTIVE || sessionGeneration != activeGen) return
        val liveComposeSnap = ensureComposeSnapshotter()
        val liveStats = drainLiveTransitionsOffLock(
            snap,
            liveComposeSnap,
            resolver,
            appPkg,
            minExclusiveSeq = maxOf(dropUpTo, startupCutoff),
        )
        flushSpanRing(targetLink, activeGen)
        for (stats in liveStats) {
            if (mode != Mode.SESSION_ACTIVE || sessionGeneration != activeGen) return
            sendMethodStats(targetLink, stats.visit, stats.truncated, stats.rows, stats.calls, probeNs, stats.untracked)
        }
    }

    /** Stops the background sender thread and recording (intended for tests). */
    fun shutdown() {
        val action: ProbeAction
        val threadToInterrupt: Thread?
        stateLock.withLock {
            closed = true
            mode = Mode.OFF
            sessionActive = false
            startupExpired = true
            startupFlushed = true
            startupDataPending = false
            dropStartupBuffersLocked()
            clearStartupHotPackages = true
            resetSessionHotPackages = true
            pendingSessionEndReport = false
            pendingEndReportProbeNs = null
            pendingTransitions.clear()
            ring?.clear()
            synchronized(composeStatsLock) {
                composeStats = null
            }
            threadToInterrupt = senderThread
            action = stopProbeActionLocked(releaseBuffers = true)
        }
        applyProbeAction(action)
        signalSender()
        threadToInterrupt?.interrupt()
    }

    private fun beginStartupBufferingLocked(): ProbeAction {
        ensureBuffersAllocatedLocked()
        startupFlushed = false
        startupExpired = false
        startupDataPending = false
        startupTransitionCutoffSeq = 0L
        startupDeadlineMonoNs = nanoTime() + startupWindowMs.coerceAtLeast(0L) * RecorderConfig.NANOS_PER_MS
        if (mode == Mode.OFF) {
            recordingEpoch++
        }
        mode = Mode.STARTUP_BUFFERING
        ensureSenderStartedLocked()
        return startProbeActionLocked(keepRunningIfAlreadyOn = false)
    }

    private fun enterSessionActiveLocked(): SessionStartPlan {
        val now = nanoTime()
        val wasBuffering = mode == Mode.STARTUP_BUFFERING && !startupExpired && now < startupDeadlineMonoNs
        val hadPendingStartupScreens =
            deferredResendPending || (mode == Mode.STARTUP_BUFFERING && !startupExpired && startupScreenQueue.isNotEmpty())
        deferredResendPending = false
        if (mode == Mode.STARTUP_BUFFERING && !wasBuffering) {
            // Startup window elapsed right before this session connected: drop startup data before going live.
            expireStartupWindowLocked()
        }
        ensureBuffersAllocatedLocked()

        val replayScreens: List<BufferedScreenVisit>
        val resendFallback: Boolean
        if (wasBuffering) {
            replayScreens = drainStartupScreenQueue()
            startupTransitionCutoffSeq = transitionSeq.get()
            startupDataPending = true
            resendFallback = replayScreens.isEmpty() && hadPendingStartupScreens
        } else {
            replayScreens = emptyList()
            startupTransitionCutoffSeq = 0L
            startupDataPending = false
            // Fresh session after idle or expired startup: drop stale spans/transitions and rebase counters off-lock.
            ring?.clear()
            dropTransitionsUpToSeq = transitionSeq.get()
            needsBaselineReset = true
            // If DeviceLink deferred its resend just before the startup deadline elapsed, resend the current screen.
            resendFallback = hadPendingStartupScreens
        }

        spanSeq = 0
        calibration = null
        resetSessionHotPackages = true
        if (!wasBuffering) {
            clearStartupHotPackages = true
        }
        pendingSessionEndReport = false
        pendingEndReportProbeNs = null
        liveScreenSentInSession.set(false)
        if (!wasBuffering) {
            recordingEpoch++
        }
        mode = Mode.SESSION_ACTIVE
        ensureSenderStartedLocked()
        return SessionStartPlan(
            probeAction = startProbeActionLocked(keepRunningIfAlreadyOn = wasBuffering),
            replayScreens = replayScreens,
            resendCurrentScreenFallback = resendFallback,
        )
    }

    private fun exitSessionActiveLocked(): ProbeAction {
        val probeNsSnapshot = currentProbeNsPerCall()
        mode = Mode.OFF
        sessionActive = false
        // Startup data never outlives the session it entered: drop buffers and mark startup expired so later
        // sessions never replay stale startup visits/spans and DeviceLink never defers current-screen resend.
        startupExpired = true
        startupFlushed = true
        startupDataPending = false
        deferredResendPending = false
        dropStartupBuffersLocked()
        clearStartupHotPackages = true
        pendingEndReportProbeNs = probeNsSnapshot
        pendingSessionEndReport = true
        dropTransitionsUpToSeq = transitionSeq.get()
        needsBaselineReset = false
        ring?.clear()
        return stopProbeActionLocked(releaseBuffers = false)
    }

    private fun expireStartupWindowLocked(): ProbeAction {
        startupExpired = true
        startupFlushed = true
        startupDataPending = false
        mode = Mode.OFF
        dropStartupBuffersLocked()
        clearStartupHotPackages = true
        dropTransitionsUpToSeq = transitionSeq.get()
        ring?.clear()
        val unconfirmedSecondary = eligibility == Eligibility.PROVISIONAL
        if (unconfirmedSecondary) {
            eligibility = Eligibility.INELIGIBLE
            table = null
            snapshotter = null
            ring = null
            synchronized(composeStatsLock) {
                composeStats = null
            }
        }
        return stopProbeActionLocked(releaseBuffers = unconfirmedSecondary)
    }

    private fun startProbeActionLocked(keepRunningIfAlreadyOn: Boolean): ProbeAction = ProbeAction(
        epoch = ++probeEpoch,
        enable = true,
        table = table,
        ring = ring,
        releaseBuffers = false,
        keepRunningIfAlreadyOn = keepRunningIfAlreadyOn,
    )

    private fun stopProbeActionLocked(releaseBuffers: Boolean): ProbeAction = ProbeAction(
        epoch = ++probeEpoch,
        enable = false,
        table = null,
        ring = null,
        releaseBuffers = releaseBuffers,
        keepRunningIfAlreadyOn = false,
    )

    private fun applyProbeAction(action: ProbeAction?) {
        if (!bindToProbe || action == null) return
        Probe.applyRecorderState(
            action.epoch,
            action.enable,
            action.table,
            action.ring,
            action.releaseBuffers,
            action.keepRunningIfAlreadyOn,
        )
    }

    private fun dispatchStartupScreens(targetLink: LinkPort, plan: SessionStartPlan) {
        if (plan.replayScreens.isNotEmpty()) {
            for (visit in plan.replayScreens) {
                // Stop if a newer live screen already went out so older startup visits never overwrite it on the server.
                if (liveScreenSentInSession.get()) break
                sendStartupScreen(targetLink, visit)
            }
        } else if (plan.resendCurrentScreenFallback) {
            targetLink.resendCurrentScreen()
        }
    }

    private fun offerStartupScreenVisit(visit: BufferedScreenVisit) {
        startupScreenQueue.offer(visit)
        if (startupScreenQueueSize.incrementAndGet() > RecorderConfig.MAX_STARTUP_SCREEN_VISITS) {
            if (startupScreenQueue.poll() != null) {
                startupScreenQueueSize.decrementAndGet()
            }
        }
    }

    private fun drainStartupScreenQueue(): List<BufferedScreenVisit> {
        val out = ArrayList<BufferedScreenVisit>()
        while (true) {
            val next = startupScreenQueue.poll() ?: break
            startupScreenQueueSize.decrementAndGet()
            out.add(next)
        }
        if (startupScreenQueueSize.get() < 0) {
            startupScreenQueueSize.set(0)
        }
        return out
    }

    private fun dropStartupBuffersLocked() {
        while (startupScreenQueue.poll() != null) {
            // Drain lock-free startup screen queue.
        }
        startupScreenQueueSize.set(0)
        startupMethodStats.clear()
    }

    private fun appendStartupMethodStatsLocked(entry: BufferedMethodStats) {
        if (startupMethodStats.size >= RecorderConfig.MAX_STARTUP_METHOD_STATS) {
            startupMethodStats.removeAt(0)
        }
        startupMethodStats.add(entry)
    }

    private fun ensureBuffersAllocatedLocked() {
        if (table == null) {
            val createdTable = MethodTable(tableBits)
            table = createdTable
            snapshotter = MethodTable.Snapshotter(createdTable)
        }
        if (ring == null) {
            ring = SpanRing(
                capacity = ringCapacity,
                isMainThread = isMainThread ?: defaultMainThreadCheck(),
                currentTid = currentTid ?: defaultTidProvider(),
                activeParentProvider = semanticSpans::activeParentIdFor,
                isStartupMode = { mode == Mode.STARTUP_BUFFERING },
            )
        }
    }

    private fun applyBuildInfoConfigOnceLocked(mainProcessName: String) {
        if (buildInfoApplied) return
        buildInfoApplied = true
        val appPkg = try {
            readBuildInfoAppPackage()?.takeIf { it.isNotBlank() }
        } catch (_: Throwable) {
            null
        } ?: mainProcessName.substringBefore(':').takeIf { it.isNotBlank() }
        resolvedAppPackage = appPkg

        val thresholds = try {
            readBuildInfoThresholds()
        } catch (_: Throwable) {
            null
        } ?: return
        configuredScopeName = thresholds.methodScope
        try {
            applyThresholds(thresholds)
        } catch (t: Throwable) {
            if (isFatal(t)) throw t
        }
    }

    private fun emitHotPackageReportOffLock(
        snap: MethodTable.Snapshotter?,
        resolver: MethodLabelResolver?,
        appPkg: String?,
        probeNsPerCall: Double?,
        scopeName: String?,
    ) {
        if (snap != null) {
            val finalDiff = snap.snapshotDiff(0) { methodId, deltaCount, deltaTotalNs ->
                sessionHotPackages.record(methodId, deltaCount, deltaTotalNs, resolver, appPkg)
            }
            sessionHotPackages.addUntracked(finalDiff.untrackedCalls)
        }
        val report = sessionHotPackages.buildReport(
            probeNsPerCall = probeNsPerCall,
            scopeName = scopeName,
            labelTableTruncated = resolver?.isTruncated() == true,
        )
        sessionHotPackages.clear()
        if (report != null) {
            lastHotPackageReport = report
            try {
                onHotPackageReport(report)
            } catch (t: Throwable) {
                if (isFatal(t)) throw t
            }
        }
    }

    private fun readMainProcessNameSafely(): String? = try {
        readBuildInfoMainProcess()
    } catch (_: Throwable) {
        null
    }

    private fun drainAndDiscardPending(maxSeqInclusive: Long) {
        while (true) {
            val head = pendingTransitions.peek() ?: break
            if (head.seq > maxSeqInclusive) break
            pendingTransitions.poll()
        }
    }

    private fun ensureComposeStatsAllocated(): ComposeStatsTable? = synchronized(composeStatsLock) {
        if (mode == Mode.OFF || closed || eligibility == Eligibility.INELIGIBLE) return@synchronized null
        composeStats ?: ComposeStatsTable(composeStatsMaxEntries).also { composeStats = it }
    }

    /** Sender-thread-only: returns a [ComposeStatsTable.Snapshotter] bound to the current [composeStats], or null. */
    private fun ensureComposeSnapshotter(): ComposeStatsTable.Snapshotter? {
        val current = composeStats
        if (current == null) {
            composeSnapshotter = null
            return null
        }
        val existing = composeSnapshotter
        if (existing != null && existing.table === current) {
            return existing
        }
        return ComposeStatsTable.Snapshotter(current).also { composeSnapshotter = it }
    }

    private fun drainStartupTransitionsOffLock(
        snap: MethodTable.Snapshotter?,
        composeSnap: ComposeStatsTable.Snapshotter?,
        resolver: MethodLabelResolver?,
        appPkg: String?,
        maxSeq: Long,
    ): List<BufferedMethodStats> {
        val produced = ArrayList<BufferedMethodStats>()
        while (true) {
            val head = pendingTransitions.peek() ?: break
            if (head.seq > maxSeq) break
            val transition = pendingTransitions.poll() ?: break
            if (snap != null || composeSnap != null) {
                if (transition.previousVisit >= 1) {
                    produced.add(
                        buildVisitStats(
                            transition.previousVisit,
                            snap,
                            composeSnap,
                            resolver,
                            startupHotPackages,
                            appPkg,
                        ),
                    )
                } else if (transition.newVisit > 1) {
                    snap?.advanceBaseline()
                    composeSnap?.advanceBaseline()
                }
            }
        }
        return produced
    }

    private fun drainLiveTransitionsOffLock(
        snap: MethodTable.Snapshotter?,
        composeSnap: ComposeStatsTable.Snapshotter?,
        resolver: MethodLabelResolver?,
        appPkg: String?,
        minExclusiveSeq: Long,
    ): List<BufferedMethodStats> {
        val produced = ArrayList<BufferedMethodStats>()
        while (true) {
            val transition = pendingTransitions.poll() ?: break
            if (transition.seq <= minExclusiveSeq) continue
            if (snap != null || composeSnap != null) {
                if (transition.previousVisit >= 1) {
                    produced.add(
                        buildVisitStats(
                            transition.previousVisit,
                            snap,
                            composeSnap,
                            resolver,
                            sessionHotPackages,
                            appPkg,
                        ),
                    )
                } else if (transition.newVisit > 1) {
                    snap?.advanceBaseline()
                    composeSnap?.advanceBaseline()
                }
            }
        }
        return produced
    }

    private fun buildVisitStats(
        visit: Int,
        snap: MethodTable.Snapshotter?,
        composeSnap: ComposeStatsTable.Snapshotter?,
        resolver: MethodLabelResolver?,
        hotPackages: HotPackageAccumulator?,
        appPkg: String?,
    ): BufferedMethodStats {
        val methodDiff = snap?.snapshotDiff(MAX_METHOD_STATS_ROWS) { methodId, deltaCount, deltaTotalNs ->
            hotPackages?.record(methodId, deltaCount, deltaTotalNs, resolver, appPkg)
        }
        if (methodDiff != null) {
            hotPackages?.addUntracked(methodDiff.untrackedCalls)
        }
        val methodRows = if (methodDiff != null) resolveMethodStatsRows(methodDiff, resolver) else emptyList()
        val composeDiff = composeSnap?.snapshotDiff(MAX_METHOD_STATS_ROWS)
        val composeRows = composeDiff?.rows ?: emptyList()

        val mergedRows: List<MethodStatsRow>
        val cutByMerge: Boolean
        when {
            composeRows.isEmpty() -> {
                mergedRows = methodRows
                cutByMerge = false
            }
            methodRows.isEmpty() -> {
                mergedRows = composeRows
                cutByMerge = false
            }
            else -> {
                val combined = ArrayList<MethodStatsRow>(methodRows.size + composeRows.size)
                combined.addAll(methodRows)
                combined.addAll(composeRows)
                combined.sortWith(ComposeStatsTable.ROW_ORDER)
                cutByMerge = combined.size > MAX_METHOD_STATS_ROWS
                mergedRows = if (cutByMerge) combined.subList(0, MAX_METHOD_STATS_ROWS).toList() else combined
            }
        }

        val truncated = (methodDiff?.truncated == true) || (composeDiff?.truncated == true) || cutByMerge
        val calls = methodDiff?.totalCalls ?: 0L
        val untracked = methodDiff?.untrackedCalls ?: 0L
        return BufferedMethodStats(
            visit = visit,
            truncated = truncated,
            rows = mergedRows,
            calls = calls,
            untracked = untracked,
        )
    }

    private fun flushSpanRing(targetLink: LinkPort, expectedGen: Int) {
        val currentRing = ring ?: return
        val resolver = labelResolver
        while (true) {
            if (mode != Mode.SESSION_ACTIVE || sessionGeneration != expectedGen) return
            val drained = currentRing.drain(MAX_SPANS_PER_BATCH, resolver)
            if (drained.spans.isEmpty() && drained.dropped == 0) return

            val chunks = chunkSpansForWire(drained.spans)
            if (chunks.isEmpty()) {
                val anchor = ClockAnchor(monoNs = nanoTime().coerceAtLeast(0L), wallMs = wallClock())
                val seq = ++spanSeq
                val dropped = drained.dropped
                targetLink.sendV16(EMPTY_SPANS_SIZE_HINT) {
                    DeviceMessages.spans(anchor, seq, dropped, emptyList())
                }
                return
            }

            var remainingDropped = drained.dropped
            for (chunk in chunks) {
                if (mode != Mode.SESSION_ACTIVE || sessionGeneration != expectedGen) return
                val anchor = ClockAnchor(monoNs = nanoTime().coerceAtLeast(0L), wallMs = wallClock())
                val seq = ++spanSeq
                val chunkDropped = remainingDropped
                remainingDropped = 0
                val sizeHint = (chunk.size * SPAN_SIZE_HINT_BYTES + 128).coerceAtMost(MAX_DEVICE_LINE_BYTES)
                targetLink.sendV16(sizeHint) {
                    DeviceMessages.spans(anchor, seq, chunkDropped, chunk)
                }
            }
        }
    }

    private fun sendStartupScreen(targetLink: LinkPort, visit: BufferedScreenVisit) {
        targetLink.sendV16(DeviceLink.SCREEN_SIZE_HINT) {
            DeviceMessages.screen(
                ts = visit.ts,
                screen = visit.screen,
                negotiatedVersion = DEVICE_PROTOCOL_V16,
                visit = visit.visit,
                monoNs = visit.monoNs,
            )
        }
    }

    private fun sendMethodStats(
        targetLink: LinkPort,
        visit: Int,
        truncated: Boolean,
        rows: List<MethodStatsRow>,
        calls: Long,
        probeNsPerCall: Double?,
        untracked: Long,
    ) {
        val sizeHint = (rows.size * METHOD_ROW_SIZE_HINT_BYTES + 128).coerceAtMost(MAX_DEVICE_LINE_BYTES)
        targetLink.sendV16(sizeHint) {
            DeviceMessages.methodStats(
                visit = visit,
                truncated = truncated,
                rows = rows,
                calls = calls,
                probeNsPerCall = probeNsPerCall,
                untracked = if (untracked > 0L) untracked else null,
            )
        }
    }

    private fun currentProbeNsPerCall(): Double? {
        val cal = calibration ?: return null
        val coarseUsed = if (bindToProbe) Probe.coarseClockUsed else false
        return cal.effectiveNsPerCall(coarseUsed)
    }

    private fun ensureSenderStartedLocked() {
        if (!runSenderThread || senderStarted || closed) return
        senderStarted = true
        val thread = Thread(::senderLoop, "lionscope-recorder")
        thread.isDaemon = true
        senderThread = thread
        try {
            thread.start()
        } catch (t: Throwable) {
            senderStarted = false
            senderThread = null
            if (isFatal(t)) throw t
            Log.w(LOG_TAG, "Lionscope recorder sender thread failed to start: ${t.javaClass.simpleName}")
        }
    }

    private fun signalSender() {
        val thread = senderThread
        if (thread != null) {
            LockSupport.unpark(thread)
        }
    }

    private fun canProcessTransitionsLocked(): Boolean = when (mode) {
        Mode.STARTUP_BUFFERING -> true
        Mode.SESSION_ACTIVE -> {
            val currentLink = link
            sessionActive && currentLink != null && isVerifiedV16(currentLink)
        }
        Mode.OFF -> false
    }

    private fun shouldSkipSleepForPendingTransitionsLocked(): Boolean =
        pendingSessionEndReport || (pendingTransitions.isNotEmpty() && canProcessTransitionsLocked())

    private fun senderLoop() {
        try {
            lowerThreadPriority()
            while (!closed && !Thread.currentThread().isInterrupted) {
                try {
                    pumpOnce()
                } catch (t: Throwable) {
                    if (isFatal(t)) throw t
                }
                awaitNextCycle()
            }
        } catch (_: InterruptedException) {
            // Process shutting down or recorder closed.
        } catch (t: Throwable) {
            if (isFatal(t)) throw t
            Log.w(LOG_TAG, "Lionscope recorder stopped: ${t.javaClass.simpleName}")
        }
    }

    internal fun awaitNextCycle() {
        val sleepMode: Mode
        val deadlineNs: Long
        val skipSleep: Boolean
        stateLock.withLock {
            if (closed) return
            sleepMode = mode
            deadlineNs = startupDeadlineMonoNs
            skipSleep = shouldSkipSleepForPendingTransitionsLocked()
        }
        if (skipSleep) return
        when (sleepMode) {
            Mode.OFF -> LockSupport.park()
            Mode.STARTUP_BUFFERING -> {
                val remainingNs = deadlineNs - nanoTime()
                if (remainingNs > 0L) {
                    LockSupport.parkNanos(remainingNs)
                }
            }
            Mode.SESSION_ACTIVE -> {
                LockSupport.parkNanos(TimeUnit.MILLISECONDS.toNanos(flushIntervalMs.coerceAtLeast(10L)))
            }
        }
    }

    companion object {
        private const val BUILD_INFO_CLASS = "io.github.risyadul.lionscope.internal.LionscopeBuildInfo"
        private const val MAIN_PROCESS_FIELD = "MAIN_PROCESS_NAME"
        private const val APPLICATION_ID_FIELD = "APPLICATION_ID"
        private const val METHOD_SCOPE_FIELD = "METHOD_SCOPE"
        private const val APP_THRESHOLD_FIELD = "APP_THRESHOLD_MS"
        private const val DEEP_THRESHOLD_FIELD = "DEEP_THRESHOLD_MS"
        private const val SEMANTIC_THRESHOLD_FIELD = "SEMANTIC_THRESHOLD_MS"
        private const val EMPTY_SPANS_SIZE_HINT = 128
        private const val SPAN_SIZE_HINT_BYTES = 180
        private const val METHOD_ROW_SIZE_HINT_BYTES = 140
        private const val SPAN_ENVELOPE_ESTIMATE_BYTES = 128

        /** Process-wide recorder bound to [Probe], [ScreenTracker], and [LionscopeRuntime]. */
        val shared: TimelineRecorder = TimelineRecorder(bindToProbe = true)

        /** Called lazily on the first `Probe.i()` / `Probe.ci()` without touching `Context` or performing disk I/O. */
        @JvmStatic
        fun bootstrapStatic() {
            shared.bootstrap()
        }

        private fun isVerifiedV16(link: LinkPort): Boolean =
            link.isWelcomed &&
                link.isServerVerified &&
                DeviceLink.speaks(link.negotiatedVersion, DEVICE_PROTOCOL_V16)

        private fun reflectBuildInfoMainProcessName(): String? = try {
            val clazz = Class.forName(BUILD_INFO_CLASS)
            clazz.getField(MAIN_PROCESS_FIELD).get(null) as? String
        } catch (_: Throwable) {
            null
        }

        private fun reflectBuildInfoApplicationId(): String? = try {
            val clazz = Class.forName(BUILD_INFO_CLASS)
            clazz.getField(APPLICATION_ID_FIELD).get(null) as? String
        } catch (_: Throwable) {
            null
        }

        private fun reflectBuildInfoThresholds(): BuildThresholds? = try {
            val clazz = Class.forName(BUILD_INFO_CLASS)
            val appMs = readOptionalLongField(clazz, APP_THRESHOLD_FIELD, RecorderConfig.DEFAULT_APP_THRESHOLD_MS)
            val deepMs = readOptionalLongField(clazz, DEEP_THRESHOLD_FIELD, RecorderConfig.DEFAULT_DEEP_THRESHOLD_MS)
            val semanticMs =
                readOptionalLongField(clazz, SEMANTIC_THRESHOLD_FIELD, RecorderConfig.DEFAULT_SEMANTIC_THRESHOLD_MS)
            val scope = try {
                clazz.getField(METHOD_SCOPE_FIELD).get(null) as? String
            } catch (_: Throwable) {
                null
            }
            BuildThresholds(
                appThresholdMs = appMs,
                deepThresholdMs = deepMs,
                semanticThresholdMs = semanticMs,
                methodScope = scope,
            )
        } catch (_: Throwable) {
            null
        }

        private fun readOptionalLongField(clazz: Class<*>, fieldName: String, defaultValue: Long): Long = try {
            val raw = clazz.getField(fieldName).get(null)
            (raw as? Number)?.toLong()?.coerceAtLeast(0L) ?: defaultValue
        } catch (_: Throwable) {
            defaultValue
        }

        private fun readAndroidProcessName(): String? =
            if (Build.VERSION.SDK_INT >= 28) {
                try {
                    Application.getProcessName()
                } catch (_: Throwable) {
                    null
                }
            } else {
                null
            }

        private fun defaultMainThreadCheck(): () -> Boolean {
            val main = try {
                android.os.Looper.getMainLooper()?.thread
            } catch (_: Throwable) {
                null
            }
            return { main != null && Thread.currentThread() === main }
        }

        @Suppress("DEPRECATION")
        private fun defaultTidProvider(): () -> Int = {
            try {
                android.os.Process.myTid()
            } catch (_: Throwable) {
                Thread.currentThread().id.toInt().coerceAtLeast(1)
            }
        }

        internal fun resolveMethodStatsRows(
            snapshot: MethodTable.Snapshot,
            resolver: MethodLabelResolver?,
        ): List<MethodStatsRow> {
            if (snapshot.rows.isEmpty()) return emptyList()
            val out = ArrayList<MethodStatsRow>(snapshot.rows.size)
            for (raw in snapshot.rows) {
                val resolved = resolver?.resolve(raw.methodId)
                if (resolved != null) {
                    out.add(
                        MethodStatsRow(
                            lib = resolved.lib?.takeIf { it.isNotBlank() } ?: MethodLabelResolver.UNKNOWN_LIBRARY,
                            method = resolved.label,
                            count = raw.count,
                            totalNs = raw.totalNs,
                            maxNs = raw.maxNs,
                        ),
                    )
                } else {
                    out.add(
                        MethodStatsRow(
                            lib = MethodLabelResolver.UNKNOWN_LIBRARY,
                            method = MethodLabelResolver.unresolvedMethodName(raw.methodId),
                            count = raw.count,
                            totalNs = raw.totalNs,
                            maxNs = raw.maxNs,
                        ),
                    )
                }
            }
            return out
        }

        /**
         * Splits [spans] into sub-batches whose estimated UTF-8 NDJSON length stays below
         * [RecorderConfig.MAX_SPANS_BATCH_TARGET_BYTES] (well inside the 64 KiB wire limit) so spans are sent across
         * multiple lines instead of truncated inside [DeviceMessages.spans].
         */
        internal fun chunkSpansForWire(
            spans: List<SdkSpan>,
            targetBytes: Int = RecorderConfig.MAX_SPANS_BATCH_TARGET_BYTES,
        ): List<List<SdkSpan>> {
            if (spans.isEmpty()) return emptyList()
            val batches = ArrayList<List<SdkSpan>>()
            var current = ArrayList<SdkSpan>()
            var bytes = SPAN_ENVELOPE_ESTIMATE_BYTES
            for (span in spans) {
                val est = estimateSpanWireBytes(span)
                if (current.isNotEmpty() && (bytes + est > targetBytes || current.size >= MAX_SPANS_PER_BATCH)) {
                    batches.add(current)
                    current = ArrayList()
                    bytes = SPAN_ENVELOPE_ESTIMATE_BYTES
                }
                current.add(span)
                bytes += est
            }
            if (current.isNotEmpty()) batches.add(current)
            return batches
        }

        private fun estimateSpanWireBytes(span: SdkSpan): Int {
            // Conservative upper bound covering JSON keys, punctuation, decimal timestamps, and UTF-8 name/lib bytes.
            val nameBytes = StackFrames.utf8Length(span.name)
            val libBytes = span.lib?.let(StackFrames::utf8Length) ?: 0
            return 176 + nameBytes + libBytes
        }
    }
}
