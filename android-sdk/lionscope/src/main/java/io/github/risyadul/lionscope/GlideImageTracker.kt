@file:Suppress("DEPRECATION") // ViewTarget is deprecated in Glide 4.11+ but still used by standard ImageViewTargets.

package io.github.risyadul.lionscope

import android.content.Context
import android.view.View
import com.bumptech.glide.GlideBuilder
import com.bumptech.glide.load.DataSource
import com.bumptech.glide.load.engine.GlideException
import com.bumptech.glide.request.RequestListener
import com.bumptech.glide.request.target.CustomViewTarget
import com.bumptech.glide.request.target.Target
import com.bumptech.glide.request.target.ViewTarget
import java.lang.ref.ReferenceQueue
import java.lang.ref.WeakReference
import java.util.LinkedHashMap

/**
 * Isolated Glide 4.13+ integration backing `ImageHooks` (ADR 0005, issue #82).
 *
 * <p>Loaded lazily only when an app with Glide invokes a hooked Glide entry point. Uses plain [RequestListener]
 * (present across all Glide 4.x) so Glide 4.11/4.12 degrade safely without `NoClassDefFoundError` and emit no spans,
 * while Glide 4.13+ hooks `SingleRequest.experimentalNotifyRequestStarted(Object)` (after the `COMPLETE` early
 * return) and `SingleRequest.cancel()` (`clear()` / `pause()`) to pair starts and completions by `(request, target)`
 * identity rather than model FIFO.
 */
internal object GlideImageTracker {
    private const val GLIDE_DEFAULT_LIB = "com.github.bumptech.glide:glide"
    private const val SINGLE_REQUEST_CLASS_NAME = "com.bumptech.glide.request.SingleRequest"
    private const val MAX_TRACKED_BUILDERS = 64
    private const val MAX_PENDING_REQUESTS = 256
    private const val PENDING_TTL_NS = 60_000_000_000L // 60 s

    private val attachedBuilders = ConcurrentWeakIdentityMap<Boolean>(MAX_TRACKED_BUILDERS)
    private val listener = LionscopeGlideRequestListener()

    @Volatile
    internal var failureForTest: Throwable? = null

    init {
        SemanticHookSupport.registerSessionChangeListener {
            listener.pruneStaleForSessionChange()
        }
    }

    @JvmStatic
    fun onGlideBuild(builderObj: Any?) {
        failureForTest?.let { throw it }
        val builder = builderObj as? GlideBuilder ?: return
        if (attachedBuilders.putIfAbsent(builder, java.lang.Boolean.TRUE) != null) {
            return
        }
        builder.addGlobalRequestListener(listener)
    }

    @JvmStatic
    fun onRequestStarted(request: Any?, target: Any?, model: Any?) {
        failureForTest?.let { throw it }
        if (request == null || target == null) return
        listener.onRequestStarted(request, target, model)
    }

    @JvmStatic
    fun onRequestCancelled(request: Any?, target: Any?) {
        failureForTest?.let { throw it }
        if (request == null || target == null) return
        listener.onRequestCancelled(request, target)
    }

    internal fun listenerForTest(): RequestListener<Any> = listener

    internal fun pendingCountForTest(): Int = listener.pendingCount()

    internal fun clearForTesting() {
        attachedBuilders.clear()
        listener.clear()
        failureForTest = null
    }

    private class PendingStart(
        val requestRef: WeakReference<Any>,
        val modelKey: Any,
        val startNs: Long,
        val tid: Int?,
        val visit: Int,
        val startup: Boolean,
        val sessionGeneration: Int,
        val recordingEpoch: Int,
    )

    private interface TargetKey {
        val identityHash: Int
        fun referent(): Any?
    }

    private class LookupTargetKey(private val target: Any) : TargetKey {
        override val identityHash: Int = System.identityHashCode(target)
        override fun referent(): Any = target
        override fun hashCode(): Int = identityHash
        override fun equals(other: Any?): Boolean =
            this === other || (other is TargetKey && other.referent() === target)
    }

    private class WeakTargetKey(
        target: Any,
        queue: ReferenceQueue<Any>,
    ) : WeakReference<Any>(target, queue), TargetKey {
        override val identityHash: Int = System.identityHashCode(target)
        override fun referent(): Any? = get()
        override fun hashCode(): Int = identityHash
        override fun equals(other: Any?): Boolean {
            if (this === other) return true
            if (other !is TargetKey) return false
            val mine = get() ?: return false
            return mine === other.referent()
        }
    }

    private class LionscopeGlideRequestListener : RequestListener<Any> {
        private val pendingLock = Any()
        private val targetQueue = ReferenceQueue<Any>()
        private val pendingByTarget = LinkedHashMap<TargetKey, ArrayList<PendingStart>>()
        private var totalPending = 0

        fun onRequestStarted(request: Any, target: Any, model: Any?) {
            try {
                val recorder = SemanticHookSupport.recorder()
                if (!recorder.active) return
                val now = SemanticHookSupport.nanoTime().coerceAtLeast(0L)
                val tid = recorder.currentThreadId()
                val visit = recorder.currentMainThreadVisitId(tid)
                val startup = recorder.isStartupModeNow()
                val sessionGeneration = recorder.currentSessionGenerationNow()
                val recordingEpoch = recorder.currentRecordingEpochNow()
                val mKey = modelKey(model)
                synchronized(pendingLock) {
                    evictStaleLocked(now)
                    val lookup = LookupTargetKey(target)
                    var list = pendingByTarget[lookup]
                    if (list == null) {
                        list = ArrayList(1)
                        pendingByTarget[WeakTargetKey(target, targetQueue)] = list
                    } else {
                        // Drop any prior start for the same SingleRequest identity (pause/resume or restart)
                        // and any GC'd request references on this target.
                        val iter = list.iterator()
                        while (iter.hasNext()) {
                            val existing = iter.next()
                            val existingReq = existing.requestRef.get()
                            if (existingReq == null || existingReq === request) {
                                iter.remove()
                                totalPending = (totalPending - 1).coerceAtLeast(0)
                            }
                        }
                    }
                    while (totalPending >= MAX_PENDING_REQUESTS) {
                        if (!evictOldestLocked()) break
                    }
                    list.add(
                        PendingStart(
                            requestRef = WeakReference(request),
                            modelKey = mKey,
                            startNs = now,
                            tid = tid,
                            visit = visit,
                            startup = startup,
                            sessionGeneration = sessionGeneration,
                            recordingEpoch = recordingEpoch,
                        ),
                    )
                    totalPending++
                }
            } catch (e: VirtualMachineError) {
                throw e
            } catch (t: Throwable) {
                SemanticHookSupport.logHookFailure("glide-start", t)
            }
        }

        fun onRequestCancelled(request: Any, target: Any) {
            try {
                synchronized(pendingLock) {
                    expungeTargetsLocked()
                    val lookup = LookupTargetKey(target)
                    val list = pendingByTarget[lookup] ?: return
                    val iter = list.iterator()
                    while (iter.hasNext()) {
                        val existing = iter.next()
                        val existingReq = existing.requestRef.get()
                        if (existingReq == null || existingReq === request) {
                            iter.remove()
                            totalPending = (totalPending - 1).coerceAtLeast(0)
                        }
                    }
                    if (list.isEmpty()) {
                        pendingByTarget.remove(lookup)
                    }
                }
            } catch (e: VirtualMachineError) {
                throw e
            } catch (t: Throwable) {
                SemanticHookSupport.logHookFailure("glide-cancel", t)
            }
        }

        fun pruneStaleForSessionChange() {
            val recorder = SemanticHookSupport.recorder()
            synchronized(pendingLock) {
                expungeTargetsLocked()
                if (totalPending == 0) return
                val iter = pendingByTarget.entries.iterator()
                while (iter.hasNext()) {
                    val list = iter.next().value
                    val qIter = list.iterator()
                    while (qIter.hasNext()) {
                        val item = qIter.next()
                        val keep = item.requestRef.get() != null &&
                            recorder.isSpanEligible(item.startup, item.sessionGeneration, item.recordingEpoch)
                        if (!keep) {
                            qIter.remove()
                            totalPending = (totalPending - 1).coerceAtLeast(0)
                        }
                    }
                    if (list.isEmpty()) {
                        iter.remove()
                    }
                }
            }
        }

        override fun onResourceReady(
            resource: Any,
            model: Any,
            target: Target<Any>?,
            dataSource: DataSource,
            isFirstResource: Boolean,
        ): Boolean {
            recordCompletion(model = model, target = target, resource = resource, detail = dataSource.name)
            return false
        }

        override fun onLoadFailed(
            e: GlideException?,
            model: Any?,
            target: Target<Any>,
            isFirstResource: Boolean,
        ): Boolean {
            recordCompletion(model = model, target = target, resource = null, detail = "error")
            return false
        }

        private fun recordCompletion(model: Any?, target: Target<Any>?, resource: Any?, detail: String) {
            try {
                if (target == null) return
                val now = SemanticHookSupport.nanoTime().coerceAtLeast(0L)
                val started = popPending(target, model, now) ?: return
                val recorder = SemanticHookSupport.recorder()
                if (!recorder.isSpanEligible(started.startup, started.sessionGeneration, started.recordingEpoch)) {
                    return
                }
                val durNs = (now - started.startNs).coerceAtLeast(0L)
                val targetView = extractView(target)
                val (vw, vh) = ImageSpanNames.extractViewDimensions(targetView)
                val (rw, rh) = if (vw > 0 && vh > 0) vw to vh else ImageSpanNames.extractDrawableDimensions(resource)
                val ctx: Context? = targetView?.context
                val name = ImageSpanNames.formatSpanName(
                    loader = "glide",
                    source = model,
                    width = rw,
                    height = rh,
                    detail = detail,
                    context = ctx,
                )
                val lib = LibraryLookup.libraryForClass("com.bumptech.glide.Glide") ?: GLIDE_DEFAULT_LIB
                recorder.recordSpan(
                    kind = SpanKind.IMAGE,
                    name = name,
                    startNs = started.startNs,
                    durNs = durNs,
                    lib = lib,
                    visit = started.visit,
                    tid = started.tid,
                    async = true,
                    startupOverride = started.startup,
                )
            } catch (e: VirtualMachineError) {
                throw e
            } catch (t: Throwable) {
                SemanticHookSupport.logHookFailure("glide-finish", t)
            }
        }

        private fun popPending(target: Target<Any>, model: Any?, nowNs: Long): PendingStart? {
            val activeRequest = safeGetTargetRequest(target)
            val mKey = modelKey(model)
            synchronized(pendingLock) {
                evictStaleLocked(nowNs)
                val lookup = LookupTargetKey(target)
                val list = pendingByTarget[lookup] ?: return null

                // Priority 1: exact Request identity match via target.request (handles normal loads and restarts).
                if (activeRequest != null) {
                    for (i in list.indices) {
                        if (list[i].requestRef.get() === activeRequest) {
                            val match = list.removeAt(i)
                            totalPending = (totalPending - 1).coerceAtLeast(0)
                            if (list.isEmpty()) pendingByTarget.remove(lookup)
                            return match
                        }
                    }
                    // If target.request is a concrete SingleRequest that has no pending start (e.g. COMPLETE path
                    // restart), never steal another request's start from this target.
                    if (activeRequest.javaClass.name == SINGLE_REQUEST_CLASS_NAME) {
                        return null
                    }
                }

                // Priority 2: coordinator/wrapper targets (e.g. ThumbnailRequestCoordinator) or custom targets whose
                // getRequest() returns null — still scoped strictly to THIS target identity, never another target.
                for (i in list.size - 1 downTo 0) {
                    val candidate = list[i]
                    if (candidate.requestRef.get() != null && candidate.modelKey == mKey) {
                        val match = list.removeAt(i)
                        totalPending = (totalPending - 1).coerceAtLeast(0)
                        if (list.isEmpty()) pendingByTarget.remove(lookup)
                        return match
                    }
                }
                return null
            }
        }

        private fun expungeTargetsLocked() {
            while (true) {
                val stale = targetQueue.poll() ?: break
                if (stale is TargetKey) {
                    val removed = pendingByTarget.remove(stale)
                    if (removed != null) {
                        totalPending = (totalPending - removed.size).coerceAtLeast(0)
                    }
                }
            }
        }

        private fun evictStaleLocked(nowNs: Long) {
            expungeTargetsLocked()
            if (totalPending == 0) return
            val iter = pendingByTarget.entries.iterator()
            while (iter.hasNext()) {
                val list = iter.next().value
                val itemIter = list.iterator()
                while (itemIter.hasNext()) {
                    val item = itemIter.next()
                    if (item.requestRef.get() == null || nowNs - item.startNs > PENDING_TTL_NS) {
                        itemIter.remove()
                        totalPending = (totalPending - 1).coerceAtLeast(0)
                    }
                }
                if (list.isEmpty()) {
                    iter.remove()
                }
            }
        }

        private fun evictOldestLocked(): Boolean {
            val iter = pendingByTarget.entries.iterator()
            while (iter.hasNext()) {
                val list = iter.next().value
                if (list.isNotEmpty()) {
                    list.removeAt(0)
                    totalPending = (totalPending - 1).coerceAtLeast(0)
                    if (list.isEmpty()) {
                        iter.remove()
                    }
                    return true
                }
                iter.remove()
            }
            return false
        }

        private fun safeGetTargetRequest(target: Target<Any>): Any? = try {
            target.request
        } catch (e: VirtualMachineError) {
            throw e
        } catch (_: Throwable) {
            null
        }

        private fun extractView(target: Target<Any>?): View? = try {
            when (target) {
                is ViewTarget<*, *> -> target.view
                is CustomViewTarget<*, *> -> target.view
                else -> null
            }
        } catch (e: VirtualMachineError) {
            throw e
        } catch (_: Throwable) {
            null
        }

        private fun modelKey(model: Any?): Any = model ?: NULL_MODEL_KEY

        fun pendingCount(): Int = synchronized(pendingLock) { totalPending }

        fun clear() {
            synchronized(pendingLock) {
                pendingByTarget.clear()
                totalPending = 0
                while (targetQueue.poll() != null) {
                    // Drain queue.
                }
            }
        }
    }

    private val NULL_MODEL_KEY = Any()
}
