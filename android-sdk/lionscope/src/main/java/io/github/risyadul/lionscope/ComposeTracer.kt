package io.github.risyadul.lionscope

import android.util.Log
import androidx.compose.runtime.Composer
import androidx.compose.runtime.CompositionTracer
import androidx.compose.runtime.InternalComposeTracingApi
import io.github.risyadul.lionscope.probe.TimelineRecorder
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger

// Everything in this file links against Compose runtime (compileOnly): it is only loaded once ComposeTracerSupport
// confirms androidx.compose.runtime.Composer and CompositionTracer exist on the host classpath.

@OptIn(InternalComposeTracingApi::class)
internal sealed class ExistingTracerRead {
    /** Reflection succeeded; [tracer] is null when no tracer was installed yet. */
    data class Found(val tracer: CompositionTracer?) : ExistingTracerRead()

    /** Reflection failed (e.g. field renamed/removed or inaccessible in a future Compose runtime). */
    data class Failed(val reason: String) : ExistingTracerRead()
}

internal object ComposeTracerInstaller {
    private const val COMPOSER_KT_CLASS = "androidx.compose.runtime.ComposerKt"
    private const val TRACER_FIELD = "compositionTracer"

    @OptIn(InternalComposeTracingApi::class)
    fun install(
        appPackage: String?,
        recorder: TimelineRecorder,
        libraryForClass: (String) -> String?,
        isLibraryLookupAvailable: () -> Boolean,
        readExistingTracer: () -> ExistingTracerRead = ::defaultReadExistingTracer,
        mainScheduler: MainScheduler? = null,
        onWarning: (String) -> Unit = ComposeTracerSupport::logWarnSafely,
    ): LionscopeCompositionTracer {
        val delegate: CompositionTracer? = when (val existing = readExistingTracer()) {
            is ExistingTracerRead.Found -> {
                val prev = existing.tracer
                if (prev != null && prev !is LionscopeCompositionTracer) prev else null
            }
            is ExistingTracerRead.Failed -> {
                onWarning(
                    "Lionscope could not inspect existing Compose CompositionTracer (${existing.reason}); " +
                        "installing without chaining",
                )
                null
            }
        }
        val tracer = LionscopeCompositionTracer(
            appPackage = appPackage,
            recorder = recorder,
            libraryForClass = libraryForClass,
            isLibraryLookupAvailable = isLibraryLookupAvailable,
            delegate = delegate,
            mainScheduler = mainScheduler,
        )
        Composer.setTracer(tracer)
        return tracer
    }

    /**
     * Reads `ComposerKt.compositionTracer` (verified present as `private static CompositionTracer` in Compose
     * runtime 1.2.1 through 1.9.2) so Lionscope can chain to a previously installed tracer instead of silencing it.
     */
    @OptIn(InternalComposeTracingApi::class)
    internal fun defaultReadExistingTracer(): ExistingTracerRead = try {
        val composerKt = Class.forName(COMPOSER_KT_CLASS, false, ComposeTracerInstaller::class.java.classLoader)
        val field = composerKt.getDeclaredField(TRACER_FIELD)
        field.isAccessible = true
        when (val current = field.get(null)) {
            null -> ExistingTracerRead.Found(null)
            is CompositionTracer -> ExistingTracerRead.Found(current)
            else -> ExistingTracerRead.Failed("unexpected type ${current.javaClass.simpleName}")
        }
    } catch (e: VirtualMachineError) {
        throw e
    } catch (t: Throwable) {
        ExistingTracerRead.Failed(t.javaClass.simpleName)
    }
}

/**
 * `CompositionTracer` implementation that records:
 * - Nested `SpanKind.COMPOSE` semantic spans at or above `RecorderConfig.semanticThresholdNs` (default 1 ms),
 *   using lazy span-id allocation and a primitive per-thread frame stack so sub-threshold events allocate zero
 *   `Token`s and never acquire `SpanRing`'s lock; emits API 29+ `android.os.Trace` sections when `Trace.isEnabled()`
 *   is true (`sectioned: true`).
 * - Per-composable invocation counts, inclusive duration, and max duration into [TimelineRecorder]'s bounded
 *   `ComposeStatsTable` (merged into per-visit `methodStats` on the sender thread).
 *
 * <p>Safety and edge-case handling:
 * - Chaining: if another `CompositionTracer` (e.g. `runtime-tracing` or an app tracer) was installed earlier and
 *   readable, forwards callbacks to [delegate] whenever `delegate.isTraceInProgress()` is true.
 * - Recording turning off mid-composition: [isTraceInProgress] stays `true` on that thread until open frames drain,
 *   closing every `Trace` section and popping `SemanticSpanRecorder`'s active stack without recording new spans.
 * - Recording turning on mid-composition: unmatched [traceEventEnd] calls on an empty stack are safe no-ops.
 * - Aborted compositions (e.g. Live Edit error recovery where a composable throws and skips `traceEventEnd`):
 *   stale frames are unwound (and buffered phantom parent references scrubbed without calling `Trace.endSection()`)
 *   on the next main-thread Looper turn / [onMainThreadFrameBoundary], when [TimelineRecorder.recordingEpoch] advances
 *   on a fresh recording start, or when idle open frames age past [staleFrameThresholdNs] after recording turns off
 *   (never while recording is active, so slow compositions over 5 s keep their root span and parent links).
 * - All failures (except `VirtualMachineError`) are contained and logged once so tracing never crashes the host app.
 */
@OptIn(InternalComposeTracingApi::class)
internal class LionscopeCompositionTracer(
    private val appPackage: String?,
    private val recorder: TimelineRecorder,
    private val libraryForClass: (String) -> String? = LibraryLookup::libraryForClass,
    private val isLibraryLookupAvailable: () -> Boolean = { LibraryLookup.isAvailable },
    private val delegate: CompositionTracer? = null,
    private val mainScheduler: MainScheduler? = null,
    private val staleFrameThresholdNs: Long = DEFAULT_STALE_FRAME_THRESHOLD_NS,
    private val maxMetaCacheEntries: Int = MAX_META_CACHE_ENTRIES,
    private val onFailure: (Throwable) -> Unit = ::logFailureOnce,
) : CompositionTracer {

    private class FrameStack {
        var starts = LongArray(INITIAL_STACK_CAPACITY)
        var activeHandles = IntArray(INITIAL_STACK_CAPACITY)
        var visits = IntArray(INITIAL_STACK_CAPACITY)
        var flags = ByteArray(INITIAL_STACK_CAPACITY)
        var metas = arrayOfNulls<ComposableMeta>(INITIAL_STACK_CAPACITY)
        var depth = 0
        var skippedDepth = 0
        var recordingEpoch = 0
        var lastEventNs = 0L
        var boundaryCheckPending = false

        // Only allocated when chaining to an existing CompositionTracer.
        var delegateForwarded: BooleanArray? = null
        var delegateDepth = 0
        var delegateOverflowDepth = 0

        fun push(startNs: Long, activeHandle: Int, visit: Int, meta: ComposableMeta, sectioned: Boolean, startup: Boolean) {
            if (depth == starts.size) {
                val nextSize = (starts.size * 2).coerceAtMost(MAX_STACK_DEPTH)
                starts = starts.copyOf(nextSize)
                activeHandles = activeHandles.copyOf(nextSize)
                visits = visits.copyOf(nextSize)
                flags = flags.copyOf(nextSize)
                metas = metas.copyOf(nextSize)
            }
            starts[depth] = startNs
            activeHandles[depth] = activeHandle
            visits[depth] = visit
            var f = 0
            if (sectioned) f = f or FLAG_SECTIONED
            if (startup) f = f or FLAG_STARTUP
            flags[depth] = f.toByte()
            metas[depth] = meta
            lastEventNs = startNs
            depth++
        }

        /**
         * Tracks a delegate frame on the per-thread shadow stack. Returns true iff the frame fit within
         * [MAX_DELEGATE_STACK_DEPTH] and [wantForward] is true (so the caller should forward `traceEventStart`).
         * Frames deeper than [MAX_DELEGATE_STACK_DEPTH] increment [delegateOverflowDepth] and skip both start and end
         * forwarding so outer frames stay in exact LIFO alignment.
         */
        fun pushDelegate(wantForward: Boolean): Boolean {
            if (delegateOverflowDepth > 0 || delegateDepth >= MAX_DELEGATE_STACK_DEPTH) {
                delegateOverflowDepth++
                return false
            }
            var arr = delegateForwarded
            if (arr == null) {
                arr = BooleanArray(INITIAL_STACK_CAPACITY)
                delegateForwarded = arr
            } else if (delegateDepth == arr.size) {
                arr = arr.copyOf((arr.size * 2).coerceAtMost(MAX_DELEGATE_STACK_DEPTH))
                delegateForwarded = arr
            }
            arr[delegateDepth++] = wantForward
            return wantForward
        }

        fun popDelegate(): Boolean {
            if (delegateOverflowDepth > 0) {
                delegateOverflowDepth--
                return false
            }
            if (delegateDepth == 0) return false
            val arr = delegateForwarded ?: return false
            return arr[--delegateDepth]
        }
    }

    private val activeThreadsWithOpenFrames = AtomicInteger(0)
    private val failureLogged = AtomicBoolean(false)
    private val metaCache = ConcurrentHashMap<String, ComposableMeta>()
    private val metaCacheSize = AtomicInteger(0)

    private val threadStacks = object : ThreadLocal<FrameStack>() {
        override fun initialValue(): FrameStack = FrameStack()
    }

    private val mainBoundaryRunnable = Runnable {
        try {
            val stack = threadStacks.get() ?: return@Runnable
            stack.boundaryCheckPending = false
            if (stack.depth > 0 || stack.skippedDepth > 0 || stack.delegateDepth > 0 || stack.delegateOverflowDepth > 0) {
                resetStaleStack(stack, resetDelegate = true)
            }
        } catch (e: VirtualMachineError) {
            throw e
        } catch (t: Throwable) {
            reportOnce(t)
        }
    }

    override fun isTraceInProgress(): Boolean = try {
        val lionscopeActive = if (recorder.isRecording()) {
            true
        } else if (activeThreadsWithOpenFrames.get() == 0) {
            false
        } else {
            val stack = threadStacks.get()
            if (stack != null && stack.depth > 0) {
                maybeResetStaleFrames(stack)
                stack.depth > 0
            } else {
                false
            }
        }
        val delegateActive = delegate != null && safeDelegateInProgress(delegate)
        lionscopeActive || delegateActive
    } catch (e: VirtualMachineError) {
        throw e
    } catch (t: Throwable) {
        reportOnce(t)
        false
    }

    override fun traceEventStart(key: Int, dirty1: Int, dirty2: Int, info: String) {
        val stack = try {
            threadStacks.get()
        } catch (e: VirtualMachineError) {
            throw e
        } catch (t: Throwable) {
            reportOnce(t)
            null
        } ?: return

        // Record Lionscope's frame first (isolated from delegate failures).
        try {
            if (stack.depth > 0) {
                maybeResetStaleFrames(stack)
            }
            val recording = recorder.isRecording()
            if (stack.skippedDepth > 0 || !recording || stack.depth >= MAX_STACK_DEPTH) {
                // Only count skipped nested frames while an open recorded parent frame keeps isTraceInProgress() true
                // for the matching traceEventEnd() call; at depth 0 while off, simply ignore.
                if (stack.depth > 0) {
                    stack.skippedDepth++
                }
            } else {
                val meta = resolveMeta(key, info)
                val startNs = recorder.nowNanos().coerceAtLeast(0L)
                val visit = recorder.currentMainThreadVisitId()
                val handle = recorder.semanticSpans.pushLazySyncFrame(startNs)
                val sectioned = recorder.semanticSpans.beginTraceSectionIfEnabled(SpanKind.COMPOSE, meta.name)
                val startup = recorder.semanticSpans.isStartupModeNow()
                if (stack.depth == 0) {
                    activeThreadsWithOpenFrames.incrementAndGet()
                    stack.recordingEpoch = recorder.recordingEpoch
                    scheduleMainBoundaryCheck(stack)
                }
                stack.push(startNs, handle, visit, meta, sectioned, startup)
            }
        } catch (e: VirtualMachineError) {
            throw e
        } catch (t: Throwable) {
            reportOnce(t)
        }

        // Forward to any chained pre-existing tracer (isolated from Lionscope failures).
        val chained = delegate
        if (chained != null) {
            val wantForward = safeDelegateInProgress(chained)
            val shouldTrack = wantForward ||
                stack.delegateDepth > 0 ||
                stack.delegateOverflowDepth > 0 ||
                stack.depth > 0
            if (shouldTrack && stack.pushDelegate(wantForward)) {
                safeDelegateStart(chained, key, dirty1, dirty2, info)
            }
        }
    }

    override fun traceEventEnd() {
        val stack = try {
            threadStacks.get()
        } catch (e: VirtualMachineError) {
            throw e
        } catch (t: Throwable) {
            reportOnce(t)
            null
        } ?: return

        try {
            if (stack.skippedDepth > 0) {
                stack.skippedDepth--
            } else if (stack.depth > 0) {
                val idx = --stack.depth
                val startNs = stack.starts[idx]
                val handle = stack.activeHandles[idx]
                val visit = stack.visits[idx]
                val f = stack.flags[idx].toInt()
                val meta = stack.metas[idx]
                stack.metas[idx] = null
                if (stack.depth == 0) {
                    activeThreadsWithOpenFrames.decrementAndGet()
                }
                if (meta != null) {
                    val endNs = recorder.nowNanos()
                    stack.lastEventNs = endNs
                    val durNs = (endNs - startNs).coerceAtLeast(0L)
                    if (recorder.isRecording()) {
                        val currentTable = recorder.composeStatsTable()
                        val cachedEntry = meta.cachedStatsEntry
                        if (cachedEntry != null && currentTable != null && meta.cachedStatsTable === currentTable) {
                            cachedEntry.record(durNs)
                        } else {
                            val entry = recorder.recordComposeAggregate(
                                key = meta.name,
                                name = meta.name,
                                lib = meta.statsLib,
                                durNs = durNs,
                            )
                            if (entry != null) {
                                meta.cachedStatsTable = recorder.composeStatsTable()
                                meta.cachedStatsEntry = entry
                            }
                        }
                    }
                    recorder.semanticSpans.endLazySyncSpan(
                        handle = handle,
                        kind = SpanKind.COMPOSE,
                        name = meta.name,
                        lib = meta.spanLib,
                        startNs = startNs,
                        endNs = endNs,
                        sectioned = (f and FLAG_SECTIONED) != 0,
                        startup = (f and FLAG_STARTUP) != 0,
                        visit = visit,
                    )
                }
            }
        } catch (e: VirtualMachineError) {
            throw e
        } catch (t: Throwable) {
            reportOnce(t)
        }

        val chained = delegate
        if (chained != null && (stack.delegateDepth > 0 || stack.delegateOverflowDepth > 0)) {
            if (stack.popDelegate()) {
                safeDelegateEnd(chained)
            }
        }
    }

    /**
     * Resets any open frames on the calling thread at a known top-level frame/Looper boundary (where no composable
     * can legitimately be on the Java call stack), recovering from aborted compositions that threw without calling
     * `traceEventEnd`.
     */
    internal fun onMainThreadFrameBoundary() {
        if (activeThreadsWithOpenFrames.get() == 0 && delegate == null) return
        try {
            val stack = threadStacks.get() ?: return
            if (stack.depth > 0 || stack.skippedDepth > 0 || stack.delegateDepth > 0 || stack.delegateOverflowDepth > 0) {
                resetStaleStack(stack, resetDelegate = true)
            }
        } catch (e: VirtualMachineError) {
            throw e
        } catch (t: Throwable) {
            reportOnce(t)
        }
    }

    private fun scheduleMainBoundaryCheck(stack: FrameStack) {
        val sched = mainScheduler ?: return
        if (stack.boundaryCheckPending || !recorder.isOnMainThread()) return
        stack.boundaryCheckPending = true
        try {
            sched.post(mainBoundaryRunnable)
        } catch (e: VirtualMachineError) {
            throw e
        } catch (t: Throwable) {
            stack.boundaryCheckPending = false
            reportOnce(t)
        }
    }

    private fun maybeResetStaleFrames(stack: FrameStack) {
        if (stack.depth == 0) return
        val epochChanged = stack.recordingEpoch != recorder.recordingEpoch
        val expired = !epochChanged &&
            !recorder.isRecording() &&
            staleFrameThresholdNs > 0L &&
            (recorder.nowNanos() - stack.lastEventNs) >= staleFrameThresholdNs
        if (epochChanged || expired) {
            resetStaleStack(stack, resetDelegate = false)
        }
    }

    private fun resetStaleStack(stack: FrameStack, resetDelegate: Boolean) {
        val hadOpenFrames = stack.depth > 0
        val bottomHandle = if (hadOpenFrames) stack.activeHandles[0] else -1
        val bottomStartNs = if (hadOpenFrames) stack.starts[0] else 0L
        for (i in 0 until stack.depth) {
            stack.metas[i] = null
        }
        stack.depth = 0
        stack.skippedDepth = 0
        if (resetDelegate) {
            stack.delegateDepth = 0
            stack.delegateOverflowDepth = 0
        }
        if (hadOpenFrames) {
            activeThreadsWithOpenFrames.decrementAndGet()
            recorder.semanticSpans.resetLazySyncFrames(bottomHandle, bottomStartNs)
        }
    }

    private fun resolveMeta(key: Int, info: String): ComposableMeta {
        // Non-blank compiler info strings are compile-time constants (unique per composable site) and safe to cache.
        if (info.isNotBlank()) {
            metaCache[info]?.let { return it }
            if (metaCacheSize.get() >= maxMetaCacheEntries) {
                // Cache full: avoid reflective LibraryLookup on the main thread; return a fast bounded fallback.
                return ComposeTraceParser.parseWithoutLibraryLookup(key, info, appPackage)
            }
            val parsed = ComposeTraceParser.parse(
                key = key,
                info = info,
                appPackage = appPackage,
                libraryForClass = libraryForClass,
                isLibraryLookupAvailable = isLibraryLookupAvailable,
            )
            val prev = metaCache.putIfAbsent(info, parsed)
            if (prev != null) return prev
            if (metaCacheSize.incrementAndGet() > maxMetaCacheEntries) {
                metaCache.remove(info, parsed)
                metaCacheSize.decrementAndGet()
            }
            return parsed
        }
        return ComposeTraceParser.parseWithoutLibraryLookup(key, info, appPackage)
    }

    private fun safeDelegateInProgress(chained: CompositionTracer): Boolean = try {
        chained.isTraceInProgress()
    } catch (e: VirtualMachineError) {
        throw e
    } catch (t: Throwable) {
        reportOnce(t)
        false
    }

    private fun safeDelegateStart(chained: CompositionTracer, key: Int, dirty1: Int, dirty2: Int, info: String) {
        try {
            chained.traceEventStart(key, dirty1, dirty2, info)
        } catch (e: VirtualMachineError) {
            throw e
        } catch (t: Throwable) {
            reportOnce(t)
        }
    }

    private fun safeDelegateEnd(chained: CompositionTracer) {
        try {
            chained.traceEventEnd()
        } catch (e: VirtualMachineError) {
            throw e
        } catch (t: Throwable) {
            reportOnce(t)
        }
    }

    private fun reportOnce(t: Throwable) {
        if (failureLogged.compareAndSet(false, true)) {
            onFailure(t)
        }
    }

    /** Tests only: current open recorded frame depth on the calling thread. */
    internal fun currentDepthForTest(): Int = threadStacks.get()?.depth ?: 0

    /** Tests only: current skipped nested frame depth on the calling thread. */
    internal fun currentSkippedDepthForTest(): Int = threadStacks.get()?.skippedDepth ?: 0

    /** Tests only: current number of cached metadata entries. */
    internal fun metaCacheSizeForTest(): Int = metaCache.size

    internal companion object {
        private const val INITIAL_STACK_CAPACITY = 32
        private const val FLAG_SECTIONED = 1
        private const val FLAG_STARTUP = 2
        internal const val MAX_STACK_DEPTH = 256
        internal const val MAX_DELEGATE_STACK_DEPTH = 512
        internal const val MAX_META_CACHE_ENTRIES = 4_096

        /**
         * Idle age after recording turns off after which unclosed frames are treated as leaked from an aborted
         * composition (5 s). Never fires while recording is active.
         */
        internal const val DEFAULT_STALE_FRAME_THRESHOLD_NS = 5_000_000_000L

        private fun logFailureOnce(t: Throwable) {
            try {
                Log.w(LOG_TAG, "Lionscope Compose tracer failure: ${t.javaClass.simpleName}")
            } catch (_: Throwable) {
                // Non-Android JVM test or logging unavailable.
            }
        }
    }
}
