package io.github.risyadul.lionscope.probe

import android.os.Build
import android.os.Trace
import io.github.risyadul.lionscope.SpanKind

/**
 * Abstraction over `android.os.Trace` (API 29+) so unit tests can verify Trace section emission, async cookies, and
 * DB/inflate suppression without an Android runtime.
 */
internal interface TraceBridge {
    fun isEnabled(): Boolean
    fun beginSection(name: String)
    fun endSection()
    fun beginAsyncSection(name: String, cookie: Int)
    fun endAsyncSection(name: String, cookie: Int)
}

internal object AndroidTraceBridge : TraceBridge {
    override fun isEnabled(): Boolean {
        if (Build.VERSION.SDK_INT < 29) return false
        return try {
            Trace.isEnabled()
        } catch (_: Throwable) {
            false
        }
    }

    override fun beginSection(name: String) {
        if (Build.VERSION.SDK_INT < 29) return
        try {
            Trace.beginSection(name)
        } catch (_: Throwable) {
            // Contain platform trace failures.
        }
    }

    override fun endSection() {
        if (Build.VERSION.SDK_INT < 29) return
        try {
            Trace.endSection()
        } catch (_: Throwable) {
            // Contain platform trace failures.
        }
    }

    override fun beginAsyncSection(name: String, cookie: Int) {
        if (Build.VERSION.SDK_INT < 29) return
        try {
            Trace.beginAsyncSection(name, cookie)
        } catch (_: Throwable) {
            // Contain platform trace failures.
        }
    }

    override fun endAsyncSection(name: String, cookie: Int) {
        if (Build.VERSION.SDK_INT < 29) return
        try {
            Trace.endAsyncSection(name, cookie)
        } catch (_: Throwable) {
            // Contain platform trace failures.
        }
    }
}

/**
 * Internal semantic-span recording API used by network (#77/#78), SQLite/inflate/image (#82), and Compose (#85)
 * instrumentation. Not part of the public SDK API.
 *
 * <p>Always uses `System.nanoTime()` (CLOCK_MONOTONIC), applies [RecorderConfig.semanticThresholdNs] (default 1 ms),
 * maintains a per-thread active span stack for synchronous parent chaining, and on API 29+ emits `android.os.Trace`
 * sections while `Trace.isEnabled()` is true for kinds the platform does not already trace (`api`, `image`, `task`,
 * `compose`, `custom` — never `db` or `inflate`).
 */
internal class SemanticSpanRecorder(
    private val isRecording: () -> Boolean,
    private val ringProvider: () -> SpanRing?,
    private val thresholdNs: () -> Long = { RecorderConfig.semanticThresholdNs },
    private val nanoTime: () -> Long = System::nanoTime,
    private val trace: TraceBridge = AndroidTraceBridge,
    private val isStartupMode: () -> Boolean = { false },
    private val currentVisitId: () -> Int = { 0 },
    private val currentSessionGeneration: () -> Int = { 0 },
    private val currentRecordingEpoch: () -> Int = { 0 },
) {

    /** Active token returned by [beginSpan]; pass to [endSpan] when the work completes. */
    internal class Token(
        val id: Int,
        val parent: Int,
        val kind: SpanKind,
        val name: String,
        val lib: String?,
        val visit: Int,
        val tid: Int,
        val startNs: Long,
        val async: Boolean,
        val sectioned: Boolean,
        val sectionName: String?,
        val httpRef: Int,
        val startup: Boolean,
        val sessionGeneration: Int,
        val recordingEpoch: Int = 0,
    )

    private inner class ActiveStack {
        var ids = IntArray(16)
        var starts = LongArray(16)
        var depth = 0

        fun peekParent(childStartNs: Long): Int {
            for (i in depth - 1 downTo 0) {
                if (starts[i] <= childStartNs) {
                    var id = ids[i]
                    if (id == 0) {
                        // Lazy synchronous frame (e.g. Compose): allocate the parent's span id only when a child
                        // actually needs it so sub-threshold frames never take SpanRing's lock.
                        val ring = ringProvider() ?: return 0
                        id = ring.allocateSpanId()
                        ids[i] = id
                    }
                    return id
                }
            }
            return 0
        }

        fun push(id: Int, startNs: Long) {
            if (depth == ids.size) {
                if (depth >= MAX_ACTIVE_STACK_DEPTH) return
                ids = ids.copyOf(ids.size * 2)
                starts = starts.copyOf(starts.size * 2)
            }
            ids[depth] = id
            starts[depth] = startNs
            depth++
        }

        /** Pushes a synchronous frame without pre-allocating a span id (id stays 0 until a child needs it). */
        fun pushLazy(startNs: Long): Int {
            if (depth == ids.size) {
                if (depth >= MAX_ACTIVE_STACK_DEPTH) return -1
                ids = ids.copyOf(ids.size * 2)
                starts = starts.copyOf(starts.size * 2)
            }
            val handle = depth
            ids[handle] = 0
            starts[handle] = startNs
            depth++
            return handle
        }

        fun pop(id: Int) {
            for (i in depth - 1 downTo 0) {
                if (ids[i] == id) {
                    // Pop down to this frame (guards against unbalanced/missed endSpan calls).
                    depth = i
                    return
                }
            }
        }

        /** Pops a lazy frame pushed via [pushLazy] and returns its lazily allocated span id (or 0 if unused). */
        fun popLazy(handle: Int, expectedStartNs: Long): Int {
            if (handle < 0 || handle >= depth || starts[handle] != expectedStartNs) return 0
            val allocatedId = ids[handle]
            depth = handle
            return allocatedId
        }

        /**
         * Unwinds leaked lazy frames starting at [handle] (e.g. after an aborted Compose composition) and returns any
         * lazily allocated span ids from those unwound frames (or null if none were allocated).
         */
        fun resetToLazy(handle: Int, expectedStartNs: Long): IntArray? {
            if (handle < 0 || handle >= depth || starts[handle] != expectedStartNs) return null
            var allocatedCount = 0
            for (i in handle until depth) {
                if (ids[i] >= 1) allocatedCount++
            }
            val abortedIds = if (allocatedCount > 0) {
                val out = IntArray(allocatedCount)
                var outIdx = 0
                for (i in handle until depth) {
                    val id = ids[i]
                    if (id >= 1) out[outIdx++] = id
                }
                out
            } else {
                null
            }
            depth = handle
            return abortedIds
        }
    }

    private val activeStacks = object : ThreadLocal<ActiveStack>() {
        override fun initialValue(): ActiveStack = ActiveStack()
    }

    /** True when the timeline recorder is currently active (startup buffering or verified v16 session). */
    val active: Boolean
        get() = isRecording()

    /** Returns the innermost active semantic span id on the current thread that started at or before [startNs], or 0. */
    fun activeParentIdFor(startNs: Long): Int = activeStacks.get()?.peekParent(startNs) ?: 0

    /**
     * Begins a semantic span. Returns `null` immediately (no allocation) when recording is off.
     *
     * @param async set true for cross-thread work (e.g. HTTP requests) to emit `Trace.beginAsyncSection` with the
     *     span id as cookie and skip the thread-local sync stack.
     */
    fun beginSpan(
        kind: SpanKind,
        name: String,
        lib: String? = null,
        async: Boolean = false,
        visit: Int = 0,
        httpRef: Int = 0,
        startNsOverride: Long? = null,
        startupOverride: Boolean? = null,
    ): Token? {
        if (!isRecording()) return null
        val ring = ringProvider() ?: return null
        val start = (startNsOverride ?: nanoTime()).coerceAtLeast(0L)
        val tid = ring.currentThreadId()
        val resolvedVisit = when {
            visit >= 1 -> visit
            tid == SpanRing.MAIN_TID -> currentVisitId().coerceAtLeast(0)
            else -> 0
        }
        val id = ring.allocateSpanId()
        val parent = if (async) 0 else activeStacks.get()!!.peekParent(start)
        if (!async) {
            activeStacks.get()!!.push(id, start)
        }

        var sectioned = false
        var sectionName: String? = null
        if (shouldEmitTraceSection(kind) && trace.isEnabled()) {
            sectionName = truncateTraceName(name)
            if (async) {
                trace.beginAsyncSection(sectionName, id)
            } else {
                trace.beginSection(sectionName)
            }
            sectioned = true
        }

        return Token(
            id = id,
            parent = parent,
            kind = kind,
            name = name,
            lib = lib,
            visit = resolvedVisit,
            tid = tid,
            startNs = start,
            async = async,
            sectioned = sectioned,
            sectionName = sectionName,
            httpRef = httpRef,
            startup = startupOverride ?: isStartupMode(),
            sessionGeneration = currentSessionGeneration(),
            recordingEpoch = currentRecordingEpoch(),
        )
    }

    /**
     * Returns whether a span started with ([startup], [sessionGeneration], [recordingEpoch]) is still eligible to
     * commit into the current recording session.
     *
     * - Live spans (`startup == false`) require recording active and an unchanged session generation.
     * - Startup spans (`startup == true`) survive the seamless `STARTUP_BUFFERING -> SESSION_ACTIVE` handoff
     *   (same `recordingEpoch`) and drop once startup expires or a later session starts (`recordingEpoch` advances).
     */
    internal fun isSpanEligible(startup: Boolean, sessionGeneration: Int, recordingEpoch: Int): Boolean {
        if (!isRecording()) return false
        return if (startup) {
            currentRecordingEpoch() == recordingEpoch
        } else {
            currentSessionGeneration() == sessionGeneration
        }
    }

    /** Thread id resolved via [SpanRing] (`MAIN_TID` on the main thread), or null when recording buffers are absent. */
    internal fun currentThreadId(): Int? = ringProvider()?.currentThreadId()

    /** Main-thread causal visit id matching [beginSpan]: returns `currentVisitId` only on `MAIN_TID`, else 0. */
    internal fun currentMainThreadVisitId(tid: Int?): Int =
        if (tid == SpanRing.MAIN_TID) currentVisitId().coerceAtLeast(0) else 0

    internal fun currentSessionGenerationNow(): Int = currentSessionGeneration()

    internal fun currentRecordingEpochNow(): Int = currentRecordingEpoch()

    /**
     * Closes any open `Trace` section and pops the active sync stack for [token] without recording a span into the
     * ring (used when a session ends or changes before an async span completes).
     */
    fun cancelSpan(token: Token?) {
        if (token == null) return
        if (!token.async) {
            activeStacks.get()?.pop(token.id)
        }
        if (token.sectioned) {
            if (token.async) {
                trace.endAsyncSection(token.sectionName ?: truncateTraceName(token.name), token.id)
            } else {
                trace.endSection()
            }
        }
    }

    /**
     * Completes a span started by [beginSpan]. Always closes any open `Trace` section and pops the active stack
     * even if recording stopped or the duration is below [thresholdNs].
     */
    fun endSpan(
        token: Token?,
        httpRefOverride: Int = 0,
        endNsOverride: Long? = null,
        nameOverride: String? = null,
        libResolver: (() -> String?)? = null,
    ) {
        if (token == null) return
        cancelSpan(token)
        if (!isSpanEligible(token.startup, token.sessionGeneration, token.recordingEpoch)) return
        val ring = ringProvider() ?: return
        val endNs = endNsOverride ?: nanoTime()
        val dur = (endNs - token.startNs).coerceAtLeast(0L)
        if (dur < thresholdNs()) return
        val ref = if (httpRefOverride >= 1) httpRefOverride else token.httpRef
        val resolvedLib = libResolver?.invoke() ?: token.lib
        ring.recordSemanticSpan(
            id = token.id,
            parent = token.parent,
            visit = token.visit,
            kind = token.kind,
            name = nameOverride ?: token.name,
            lib = resolvedLib,
            tid = token.tid,
            startNs = token.startNs,
            durNs = dur,
            sectioned = token.sectioned,
            startup = token.startup,
            async = token.async,
            httpRef = ref,
        )
    }

    /**
     * Records an already-timed semantic span (e.g. from an HTTP or image-loader callback that captured `startNs` /
     * `durNs` directly). Set [async] true for cross-thread/asynchronous work so it never attaches to or mutates the
     * calling thread's synchronous active stack (including Compose lazy frames).
     */
    fun recordSpan(
        kind: SpanKind,
        name: String,
        startNs: Long,
        durNs: Long,
        lib: String? = null,
        visit: Int = 0,
        parent: Int = 0,
        sectioned: Boolean = false,
        httpRef: Int = 0,
        tid: Int? = null,
        enforceThreshold: Boolean = true,
        async: Boolean = false,
        startupOverride: Boolean? = null,
    ): Int? {
        if (!isRecording()) return null
        val ring = ringProvider() ?: return null
        val clampedDur = durNs.coerceAtLeast(0L)
        if (enforceThreshold && clampedDur < thresholdNs()) return null
        val resolvedParent = when {
            parent >= 1 -> parent
            async -> 0
            else -> activeParentIdFor(startNs)
        }
        return ring.recordSemanticSpan(
            parent = resolvedParent,
            visit = visit,
            kind = kind,
            name = name,
            lib = lib,
            tid = tid,
            startNs = startNs.coerceAtLeast(0L),
            durNs = clampedDur,
            sectioned = sectioned,
            startup = startupOverride ?: isStartupMode(),
            async = async,
            httpRef = httpRef,
        )
    }

    /**
     * Zero-allocation, lock-free synchronous frame entry for high-frequency callers (Compose tracing).
     * Does not allocate a `Token` or acquire `SpanRing`'s lock; span id allocation is deferred until
     * [endLazySyncSpan] passes [thresholdNs] or a child span resolves this frame as its parent.
     */
    internal fun pushLazySyncFrame(startNs: Long): Int = activeStacks.get()!!.pushLazy(startNs)

    /** Emits `Trace.beginSection` on API 29+ when [kind] is trace-sectioned and `Trace.isEnabled()` is true. */
    internal fun beginTraceSectionIfEnabled(kind: SpanKind, name: String): Boolean {
        if (!shouldEmitTraceSection(kind) || !trace.isEnabled()) return false
        trace.beginSection(truncateTraceName(name))
        return true
    }

    /** True while the recorder is in pre-session startup buffering mode. */
    internal fun isStartupModeNow(): Boolean = isStartupMode()

    /**
     * Completes a lazy synchronous span started via [pushLazySyncFrame]. Always pops the active stack and closes
     * any open `Trace` section; only acquires `SpanRing`'s lock when recording is active and `durNs >= thresholdNs`.
     */
    internal fun endLazySyncSpan(
        handle: Int,
        kind: SpanKind,
        name: String,
        lib: String?,
        startNs: Long,
        endNs: Long,
        sectioned: Boolean,
        startup: Boolean,
        visit: Int = 0,
    ) {
        val stack = activeStacks.get()
        val allocatedId = stack?.popLazy(handle, startNs) ?: 0
        if (sectioned) {
            trace.endSection()
        }
        if (!isRecording()) return
        val dur = (endNs - startNs).coerceAtLeast(0L)
        if (dur < thresholdNs()) return
        val ring = ringProvider() ?: return
        val parent = stack?.peekParent(startNs) ?: 0
        ring.recordSemanticSpan(
            id = allocatedId.takeIf { it >= 1 },
            parent = parent,
            visit = visit,
            kind = kind,
            name = name,
            lib = lib,
            startNs = startNs,
            durNs = dur,
            sectioned = sectioned,
            startup = startup,
        )
    }

    /**
     * Unwinds stale lazy synchronous frames after an aborted composition without calling `Trace.endSection()` (Compose's
     * own `trace { }` unwind already closes sections on throw, so deferred `endSection()` calls would close unrelated
     * sections) and scrubs any buffered spans that pointed at those aborted frame ids.
     */
    internal fun resetLazySyncFrames(bottomHandle: Int, bottomStartNs: Long) {
        val abortedIds = activeStacks.get()?.resetToLazy(bottomHandle, bottomStartNs)
        if (abortedIds != null) {
            ringProvider()?.clearDanglingParents(abortedIds)
        }
    }

    companion object {
        private const val MAX_ACTIVE_STACK_DEPTH = 256

        /**
         * ADR 0005: emit `android.os.Trace` sections only for kinds the platform does not already trace (`api`,
         * `image`, `task`, `compose`, `custom`). SQLite (`db`) and layout inflation (`inflate`) already appear in
         * Perfetto through the platform's `database` and `view` atrace categories.
         */
        fun shouldEmitTraceSection(kind: SpanKind): Boolean = when (kind) {
            SpanKind.API,
            SpanKind.IMAGE,
            SpanKind.TASK,
            SpanKind.COMPOSE,
            SpanKind.CUSTOM,
            -> true
            SpanKind.DB,
            SpanKind.INFLATE,
            SpanKind.LIFECYCLE,
            SpanKind.MESSAGE,
            SpanKind.METHOD,
            -> false
        }

        fun truncateTraceName(name: String): String =
            if (name.length <= RecorderConfig.MAX_TRACE_SECTION_CHARS) {
                name
            } else {
                name.substring(0, RecorderConfig.MAX_TRACE_SECTION_CHARS)
            }
    }
}
