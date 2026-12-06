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
    )

    private class ActiveStack {
        var ids = IntArray(16)
        var starts = LongArray(16)
        var depth = 0

        fun peekParent(childStartNs: Long): Int {
            for (i in depth - 1 downTo 0) {
                if (starts[i] <= childStartNs) return ids[i]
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

        fun pop(id: Int) {
            for (i in depth - 1 downTo 0) {
                if (ids[i] == id) {
                    // Pop down to this frame (guards against unbalanced/missed endSpan calls).
                    depth = i
                    return
                }
            }
        }
    }

    private val activeStacks = object : ThreadLocal<ActiveStack>() {
        override fun initialValue(): ActiveStack = ActiveStack()
    }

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
        )
    }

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
    fun endSpan(token: Token?, httpRefOverride: Int = 0, endNsOverride: Long? = null) {
        if (token == null) return
        cancelSpan(token)
        if (!isRecording()) return
        if (!token.startup && currentSessionGeneration() != token.sessionGeneration) return
        val ring = ringProvider() ?: return
        val endNs = endNsOverride ?: nanoTime()
        val dur = (endNs - token.startNs).coerceAtLeast(0L)
        if (dur < thresholdNs()) return
        val ref = if (httpRefOverride >= 1) httpRefOverride else token.httpRef
        ring.recordSemanticSpan(
            id = token.id,
            parent = token.parent,
            visit = token.visit,
            kind = token.kind,
            name = token.name,
            lib = token.lib,
            tid = token.tid,
            startNs = token.startNs,
            durNs = dur,
            sectioned = token.sectioned,
            startup = token.startup,
            httpRef = ref,
        )
    }

    /**
     * Records an already-timed semantic span (e.g. from an HTTP callback that captured `startNs` / `durNs` directly).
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
    ): Int? {
        if (!isRecording()) return null
        val ring = ringProvider() ?: return null
        val clampedDur = durNs.coerceAtLeast(0L)
        if (enforceThreshold && clampedDur < thresholdNs()) return null
        val resolvedParent = if (parent >= 1) parent else activeParentIdFor(startNs)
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
            startup = isStartupMode(),
            httpRef = httpRef,
        )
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
