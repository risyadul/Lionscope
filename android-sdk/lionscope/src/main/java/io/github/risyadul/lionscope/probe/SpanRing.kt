package io.github.risyadul.lionscope.probe

import android.os.Looper
import android.os.Process
import io.github.risyadul.lionscope.SdkSpan
import io.github.risyadul.lionscope.SpanKind
import io.github.risyadul.lionscope.SpanRef

/**
 * Bounded fixed-capacity ring buffer for recorded spans (ADR 0005: 8 192 entries, allocated lazily when recording
 * first turns on).
 *
 * <p>Uses primitive arrays to minimize allocations on span recording. Only calls at or above their span threshold
 * acquire [ringLock], read thread identity (`main` vs `Process.myTid()`), and append here. On overflow, the oldest
 * unread entry is overwritten and [dropped] increments.
 *
 * <p>Label resolution via [MethodLabelResolver] and same-thread nested `parent` linking run off the main thread in
 * [drain], keeping the probe exit path free of string allocations and label lookups.
 */
internal class SpanRing(
    val capacity: Int = RecorderConfig.SPAN_RING_CAPACITY,
    private val isMainThread: () -> Boolean = ::defaultIsMainThread,
    private val currentTid: () -> Int = ::defaultTid,
    private val activeParentProvider: (startNs: Long) -> Int = { 0 },
    private val isStartupMode: () -> Boolean = { false },
) : MethodSpanSink {

    init {
        require(capacity > 0 && (capacity and (capacity - 1)) == 0) {
            "capacity must be a positive power of two, got $capacity"
        }
    }

    private val mask = capacity - 1
    private val ringLock = Any()

    private val ids = IntArray(capacity)
    private val parents = IntArray(capacity)
    private val visits = IntArray(capacity)
    private val kinds = ByteArray(capacity)
    private val methodIds = IntArray(capacity)
    private val names = arrayOfNulls<String>(capacity)
    private val libs = arrayOfNulls<String>(capacity)
    private val tids = IntArray(capacity)
    private val startNs = LongArray(capacity)
    private val durNs = LongArray(capacity)
    private val flags = ByteArray(capacity)
    private val httpRefs = IntArray(capacity)

    private var head = 0
    private var tail = 0
    private var count = 0
    private var droppedSinceDrain = 0
    private var nextSpanId = 1

    /** Allocates a monotonically increasing positive span id (wrapping safely from Int.MAX_VALUE to 1). */
    fun allocateSpanId(): Int = synchronized(ringLock) { nextIdLocked() }

    /** Resolves the current thread as [MAIN_TID] on the main thread or a positive Linux TID on background threads. */
    fun currentThreadId(): Int = resolveThreadId()

    private fun nextIdLocked(): Int {
        val id = nextSpanId
        nextSpanId = if (id == Int.MAX_VALUE) 1 else id + 1
        return id
    }

    /** Records an above-threshold method probe span (called from [Probe.o] / [Probe.co]). */
    override fun recordMethodSpan(methodId: Int, startNs: Long, durNs: Long) {
        val tid = resolveThreadId()
        val activeParent = activeParentProvider(startNs)
        val startup = isStartupMode()
        synchronized(ringLock) {
            val id = nextIdLocked()
            writeLocked(
                id = id,
                parent = activeParent,
                visit = 0,
                kind = SpanKind.METHOD,
                methodId = methodId,
                name = null,
                lib = null,
                tid = tid,
                startNs = startNs.coerceAtLeast(0L),
                durNs = durNs.coerceAtLeast(0L),
                sectioned = false,
                startup = startup,
                async = false,
                httpRef = 0,
            )
        }
    }

    /** Records a semantic span (network, db, inflate, lifecycle, message, task, image, compose, custom). */
    fun recordSemanticSpan(
        id: Int? = null,
        parent: Int = 0,
        visit: Int = 0,
        kind: SpanKind,
        name: String,
        lib: String? = null,
        tid: Int? = null,
        startNs: Long,
        durNs: Long,
        sectioned: Boolean = false,
        startup: Boolean = isStartupMode(),
        async: Boolean = false,
        httpRef: Int = 0,
    ): Int {
        val resolvedTid = tid ?: resolveThreadId()
        // Blocking main-thread HTTP (`OkHttp.execute()` / `HttpURLConnection` on main) genuinely blocks
        // the main thread even though `ApiSpanTracker` passes `async = true` for cross-thread Trace safety.
        val effectiveAsync = async && !(kind == SpanKind.API && resolvedTid == MAIN_TID)
        return synchronized(ringLock) {
            val spanId = if (id != null && id >= 1) id else nextIdLocked()
            writeLocked(
                id = spanId,
                parent = parent.coerceAtLeast(0),
                visit = visit.coerceAtLeast(0),
                kind = kind,
                methodId = 0,
                name = name,
                lib = lib,
                tid = resolvedTid,
                startNs = startNs.coerceAtLeast(0L),
                durNs = durNs.coerceAtLeast(0L),
                sectioned = sectioned,
                startup = startup,
                async = effectiveAsync,
                httpRef = httpRef.coerceAtLeast(0),
            )
            spanId
        }
    }

    private fun writeLocked(
        id: Int,
        parent: Int,
        visit: Int,
        kind: SpanKind,
        methodId: Int,
        name: String?,
        lib: String?,
        tid: Int,
        startNs: Long,
        durNs: Long,
        sectioned: Boolean,
        startup: Boolean,
        async: Boolean,
        httpRef: Int,
    ) {
        if (count == capacity) {
            // Overwrite the oldest unread slot and count the drop.
            names[head] = null
            libs[head] = null
            head = (head + 1) and mask
            count--
            if (droppedSinceDrain < Int.MAX_VALUE) {
                droppedSinceDrain++
            }
        }
        val slot = tail
        ids[slot] = id
        parents[slot] = parent
        visits[slot] = visit
        kinds[slot] = kind.ordinal.toByte()
        methodIds[slot] = methodId
        names[slot] = name
        libs[slot] = lib
        tids[slot] = tid
        this.startNs[slot] = startNs
        this.durNs[slot] = durNs
        var f = 0
        if (sectioned) f = f or FLAG_SECTIONED
        if (startup) f = f or FLAG_STARTUP
        if (async) f = f or FLAG_ASYNC
        flags[slot] = f.toByte()
        httpRefs[slot] = httpRef

        tail = (tail + 1) and mask
        count++
    }

    /** Number of unread spans currently buffered. */
    fun size(): Int = synchronized(ringLock) { count }

    /** Number of unread dropped spans accumulated since the last [drain] or [clear]. */
    fun pendingDropped(): Int = synchronized(ringLock) { droppedSinceDrain }

    /** Discards all unread spans and resets the pending dropped count (e.g. startup window expiry or session end). */
    fun clear() {
        synchronized(ringLock) {
            var idx = head
            for (i in 0 until count) {
                names[idx] = null
                libs[idx] = null
                idx = (idx + 1) and mask
            }
            head = 0
            tail = 0
            count = 0
            droppedSinceDrain = 0
        }
    }

    /**
     * Clears `parent` references on buffered unread spans whose parent matches any id in [abortedParentIds] (e.g.
     * spans that lazily allocated a parent id from a Compose frame that later aborted without emitting a span).
     */
    fun clearDanglingParents(abortedParentIds: IntArray) {
        if (abortedParentIds.isEmpty()) return
        synchronized(ringLock) {
            var idx = head
            for (i in 0 until count) {
                val p = parents[idx]
                if (p >= 1) {
                    for (aborted in abortedParentIds) {
                        if (p == aborted) {
                            parents[idx] = 0
                            break
                        }
                    }
                }
                idx = (idx + 1) and mask
            }
        }
    }

    /**
     * Drains up to [maxCount] unread spans in FIFO order, links same-thread nested parent relationships within the
     * drained batch (for unparented method spans), and resolves 32-bit method ids on the sender thread using
     * [labelResolver].
     */
    fun drain(maxCount: Int, labelResolver: MethodLabelResolver? = null): DrainedSpans {
        if (maxCount <= 0) return DrainedSpans(emptyList(), 0)
        val raw: ArrayList<RawSpan>
        val dropped: Int
        synchronized(ringLock) {
            if (count == 0 && droppedSinceDrain == 0) {
                return DrainedSpans(emptyList(), 0)
            }
            val take = minOf(count, maxCount)
            raw = ArrayList(take)
            for (i in 0 until take) {
                val slot = head
                val f = flags[slot].toInt()
                raw.add(
                    RawSpan(
                        id = ids[slot],
                        parent = parents[slot],
                        visit = visits[slot],
                        kind = SPAN_KINDS[kinds[slot].toInt()],
                        methodId = methodIds[slot],
                        name = names[slot],
                        lib = libs[slot],
                        tid = tids[slot],
                        startNs = startNs[slot],
                        durNs = durNs[slot],
                        sectioned = (f and FLAG_SECTIONED) != 0,
                        startup = (f and FLAG_STARTUP) != 0,
                        async = (f and FLAG_ASYNC) != 0,
                        httpRef = httpRefs[slot],
                    ),
                )
                names[slot] = null
                libs[slot] = null
                head = (head + 1) and mask
                count--
            }
            dropped = droppedSinceDrain
            droppedSinceDrain = 0
        }

        linkSameThreadParents(raw)

        val resolved = ArrayList<SdkSpan>(raw.size)
        for (item in raw) {
            val resolvedName: String
            val resolvedLib: String?
            if (item.name != null) {
                resolvedName = item.name
                resolvedLib = item.lib
            } else {
                val lookup = labelResolver?.resolve(item.methodId)
                if (lookup != null) {
                    resolvedName = lookup.label
                    resolvedLib = lookup.lib
                } else {
                    resolvedName = MethodLabelResolver.unresolvedMethodName(item.methodId)
                    resolvedLib = null
                }
            }
            resolved.add(
                SdkSpan(
                    id = item.id,
                    kind = item.kind,
                    name = resolvedName,
                    threadId = if (item.tid == MAIN_TID) null else item.tid,
                    startNs = item.startNs,
                    durNs = item.durNs,
                    parent = item.parent.takeIf { it >= 1 },
                    visit = item.visit.takeIf { it >= 1 },
                    sectioned = item.sectioned,
                    startup = item.startup,
                    async = item.async,
                    lib = resolvedLib,
                    ref = item.httpRef.takeIf { it >= 1 }?.let { SpanRef(http = it) },
                ),
            )
        }
        return DrainedSpans(resolved, dropped)
    }

    @Suppress("DEPRECATION")
    private fun resolveThreadId(): Int {
        if (isMainThread()) return MAIN_TID
        val tid = currentTid()
        return if (tid >= 1) tid else Thread.currentThread().id.toInt().coerceAtLeast(1)
    }

    private class RawSpan(
        val id: Int,
        var parent: Int,
        val visit: Int,
        val kind: SpanKind,
        val methodId: Int,
        val name: String?,
        val lib: String?,
        val tid: Int,
        val startNs: Long,
        val durNs: Long,
        val sectioned: Boolean,
        val startup: Boolean,
        val async: Boolean,
        val httpRef: Int,
    ) {
        val endNs: Long
            get() {
                val sum = startNs + durNs
                return if (sum < startNs) Long.MAX_VALUE else sum
            }
    }

    internal data class DrainedSpans(
        val spans: List<SdkSpan>,
        val dropped: Int,
    )

    companion object {
        const val MAIN_TID = 0
        private const val FLAG_SECTIONED = 1
        private const val FLAG_STARTUP = 2
        private const val FLAG_ASYNC = 4
        private val SPAN_KINDS = SpanKind.values()

        private val cachedMainThread: Thread? by lazy {
            try {
                Looper.getMainLooper()?.thread
            } catch (_: Throwable) {
                null
            }
        }

        private fun defaultIsMainThread(): Boolean {
            val main = cachedMainThread ?: return false
            return Thread.currentThread() === main
        }

        @Suppress("DEPRECATION")
        private fun defaultTid(): Int = try {
            Process.myTid()
        } catch (_: Throwable) {
            Thread.currentThread().id.toInt().coerceAtLeast(1)
        }

        /**
         * Infers same-thread parent pointers for unparented spans nested inside an enclosing span in the same
         * drained batch. Runs off the main thread on the sender thread in O(N log N).
         *
         * <p>Spans are grouped by thread id, sorted by `(startNs asc, durNs desc, id asc)` so an enclosing outer
         * span precedes its nested inner spans, and matched with an active ancestor stack.
         */
        private fun linkSameThreadParents(spans: List<RawSpan>) {
            if (spans.size < 2) return
            val byTid = HashMap<Int, ArrayList<RawSpan>>()
            for (span in spans) {
                // Async image loads and main-thread-initiated async spans overlap concurrently without forming
                // a synchronous call-stack parent/child relationship; exclude them from inferred same-thread
                // parenting so they neither nest under each other nor steal synchronous main-thread spans
                // (while keeping nested worker-thread API calls, such as OkHttp token refresh, parent-linked).
                if (span.kind == SpanKind.IMAGE || (span.async && span.tid == MAIN_TID)) continue
                byTid.getOrPut(span.tid) { ArrayList() }.add(span)
            }
            for (group in byTid.values) {
                if (group.size < 2) continue
                group.sortWith(
                    compareBy<RawSpan> { it.startNs }
                        .thenByDescending { it.durNs }
                        .thenBy { it.id },
                )
                val stack = ArrayList<RawSpan>()
                for (span in group) {
                    while (stack.isNotEmpty() && stack[stack.size - 1].endNs < span.startNs) {
                        stack.removeAt(stack.size - 1)
                    }
                    if (span.parent == 0) {
                        // Find the innermost enclosing ancestor on this thread.
                        for (i in stack.size - 1 downTo 0) {
                            val candidate = stack[i]
                            if (candidate.id != span.id &&
                                candidate.startNs <= span.startNs &&
                                candidate.endNs >= span.endNs
                            ) {
                                span.parent = candidate.id
                                break
                            }
                        }
                    }
                    stack.add(span)
                }
            }
        }
    }
}
