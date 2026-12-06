package io.github.risyadul.lionscope

import android.graphics.Bitmap
import coil.EventListener
import coil.decode.DecodeResult
import coil.decode.Decoder
import coil.fetch.FetchResult
import coil.fetch.Fetcher
import coil.request.ErrorResult
import coil.request.ImageRequest
import coil.request.Options
import coil.request.SuccessResult
import coil.size.Dimension
import coil.size.Size
import coil.transition.Transition
import io.github.risyadul.lionscope.probe.SemanticSpanRecorder
import java.util.Collections
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicReference

/**
 * Isolated Coil 2.x integration backing `ImageHooks.wrapCoil2EventListenerFactory(Object)` (ADR 0005, issue #82).
 *
 * <p>Loaded lazily only when an app with Coil 2 invokes `coil.ImageLoader.Builder.build()`. Composes Lionscope's
 * [EventListener] with any app-configured [EventListener.Factory], forwards every callback to the app's listener,
 * and is idempotent across `ImageLoader.newBuilder().build()`.
 */
internal object Coil2ImageTracker {
    private const val COIL2_DEFAULT_LIB = "io.coil-kt:coil"
    private const val MAX_OPEN_SPANS = 256

    private val openListeners: MutableSet<LionscopeCoil2EventListener> =
        Collections.newSetFromMap(ConcurrentHashMap())

    @Volatile
    internal var failureForTest: Throwable? = null

    init {
        SemanticHookSupport.registerSessionChangeListener {
            cancelStaleForSessionChange()
        }
    }

    @JvmStatic
    fun wrapEventListenerFactory(existingFactory: Any?): Any {
        failureForTest?.let { throw it }
        if (existingFactory is LionscopeCoil2EventListenerFactory) {
            return existingFactory
        }
        val delegate = existingFactory as? EventListener.Factory
        return LionscopeCoil2EventListenerFactory(delegate)
    }

    private fun cancelStaleForSessionChange() {
        if (openListeners.isEmpty()) return
        val recorder = SemanticHookSupport.recorder()
        val iter = openListeners.iterator()
        while (iter.hasNext()) {
            val listener = iter.next()
            val tok = listener.peekToken()
            if (tok == null) {
                iter.remove()
                continue
            }
            if (!recorder.isSpanEligible(tok.startup, tok.sessionGeneration, tok.recordingEpoch)) {
                iter.remove()
                listener.takeToken()?.let { recorder.cancelSpan(it) }
            }
        }
    }

    internal fun clearForTesting() {
        openListeners.clear()
        failureForTest = null
    }

    internal class LionscopeCoil2EventListenerFactory(
        private val delegate: EventListener.Factory?,
    ) : EventListener.Factory {
        override fun create(request: ImageRequest): EventListener {
            val delegateListener = delegate?.create(request)
            if (!SemanticHookSupport.recorder().active) {
                return delegateListener ?: EventListener.NONE
            }
            return LionscopeCoil2EventListener(delegateListener)
        }
    }

    private class LionscopeCoil2EventListener(
        private val delegate: EventListener?,
    ) : EventListener {
        private val tokenRef = AtomicReference<SemanticSpanRecorder.Token?>(null)

        @Volatile
        private var resolvedWidth: Int = 0

        @Volatile
        private var resolvedHeight: Int = 0

        fun peekToken(): SemanticSpanRecorder.Token? = tokenRef.get()

        fun takeToken(): SemanticSpanRecorder.Token? = tokenRef.getAndSet(null)

        override fun onStart(request: ImageRequest) {
            delegate?.onStart(request)
            try {
                val recorder = SemanticHookSupport.recorder()
                if (!recorder.active) return
                val initialName = ImageSpanNames.formatSpanName(
                    loader = "coil",
                    source = request.data,
                    context = request.context,
                )
                val lib = LibraryLookup.libraryForClass("coil.ImageLoader") ?: COIL2_DEFAULT_LIB
                // Omit explicit visit so SemanticSpanRecorder stamps visit only on the main thread (null off-main)
                // and resolves tid at beginSpan while skipping ActiveStack (async = true).
                val started = recorder.beginSpan(
                    kind = SpanKind.IMAGE,
                    name = initialName,
                    lib = lib,
                    async = true,
                ) ?: return
                val previous = tokenRef.getAndSet(started)
                if (previous != null) {
                    recorder.cancelSpan(previous)
                }
                if (openListeners.size < MAX_OPEN_SPANS) {
                    openListeners.add(this)
                }
                if (!recorder.isSpanEligible(started.startup, started.sessionGeneration, started.recordingEpoch)) {
                    openListeners.remove(this)
                    if (tokenRef.compareAndSet(started, null)) {
                        recorder.cancelSpan(started)
                    }
                }
            } catch (e: VirtualMachineError) {
                throw e
            } catch (t: Throwable) {
                SemanticHookSupport.logHookFailure("coil2-start", t)
            }
        }

        override fun resolveSizeStart(request: ImageRequest) {
            delegate?.resolveSizeStart(request)
        }

        override fun resolveSizeEnd(request: ImageRequest, size: Size) {
            delegate?.resolveSizeEnd(request, size)
            try {
                val w = (size.width as? Dimension.Pixels)?.px ?: 0
                val h = (size.height as? Dimension.Pixels)?.px ?: 0
                if (w > 0 && h > 0) {
                    resolvedWidth = w
                    resolvedHeight = h
                }
            } catch (e: VirtualMachineError) {
                throw e
            } catch (_: Throwable) {
                // Ignore size reading errors.
            }
        }

        override fun mapStart(request: ImageRequest, input: Any) {
            delegate?.mapStart(request, input)
        }

        override fun mapEnd(request: ImageRequest, output: Any) {
            delegate?.mapEnd(request, output)
        }

        override fun keyStart(request: ImageRequest, input: Any) {
            delegate?.keyStart(request, input)
        }

        override fun keyEnd(request: ImageRequest, output: String?) {
            delegate?.keyEnd(request, output)
        }

        override fun fetchStart(request: ImageRequest, fetcher: Fetcher, options: Options) {
            delegate?.fetchStart(request, fetcher, options)
        }

        override fun fetchEnd(request: ImageRequest, fetcher: Fetcher, options: Options, result: FetchResult?) {
            delegate?.fetchEnd(request, fetcher, options, result)
        }

        override fun decodeStart(request: ImageRequest, decoder: Decoder, options: Options) {
            delegate?.decodeStart(request, decoder, options)
        }

        override fun decodeEnd(request: ImageRequest, decoder: Decoder, options: Options, result: DecodeResult?) {
            delegate?.decodeEnd(request, decoder, options, result)
        }

        override fun transformStart(request: ImageRequest, input: Bitmap) {
            delegate?.transformStart(request, input)
        }

        override fun transformEnd(request: ImageRequest, output: Bitmap) {
            delegate?.transformEnd(request, output)
        }

        override fun transitionStart(request: ImageRequest, transition: Transition) {
            delegate?.transitionStart(request, transition)
        }

        override fun transitionEnd(request: ImageRequest, transition: Transition) {
            delegate?.transitionEnd(request, transition)
        }

        override fun onCancel(request: ImageRequest) {
            delegate?.onCancel(request)
            finish(request = request, fallbackResource = null, detail = "cancelled")
        }

        override fun onError(request: ImageRequest, result: ErrorResult) {
            delegate?.onError(request, result)
            finish(request = request, fallbackResource = null, detail = "error")
        }

        override fun onSuccess(request: ImageRequest, result: SuccessResult) {
            delegate?.onSuccess(request, result)
            finish(request = request, fallbackResource = result.drawable, detail = result.dataSource.name)
        }

        private fun finish(request: ImageRequest, fallbackResource: Any?, detail: String) {
            openListeners.remove(this)
            val active = tokenRef.getAndSet(null) ?: return
            try {
                var w = resolvedWidth
                var h = resolvedHeight
                if (w <= 0 || h <= 0) {
                    val (dw, dh) = ImageSpanNames.extractDrawableDimensions(fallbackResource)
                    w = dw
                    h = dh
                }
                val finalName = ImageSpanNames.formatSpanName(
                    loader = "coil",
                    source = request.data,
                    width = w,
                    height = h,
                    detail = detail,
                    context = request.context,
                )
                SemanticHookSupport.recorder().endSpan(active, nameOverride = finalName)
            } catch (e: VirtualMachineError) {
                throw e
            } catch (t: Throwable) {
                SemanticHookSupport.logHookFailure("coil2-finish", t)
            }
        }
    }
}
