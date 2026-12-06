package io.github.risyadul.lionscope

import android.content.Context
import android.graphics.Bitmap
import coil3.EventListener
import coil3.Image
import coil3.decode.DecodeResult
import coil3.decode.Decoder
import coil3.fetch.FetchResult
import coil3.fetch.Fetcher
import coil3.request.ErrorResult
import coil3.request.ImageRequest
import coil3.request.Options
import coil3.request.SuccessResult
import coil3.size.Dimension
import coil3.size.Size
import coil3.size.SizeResolver
import coil3.transition.Transition
import io.github.risyadul.lionscope.probe.SemanticSpanRecorder
import java.util.Collections
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicReference

/**
 * Isolated Coil 3.x integration backing `ImageHooks.wrapCoil3EventListenerFactory(Object)` (ADR 0005, issue #82).
 *
 * <p>Loaded lazily only when an app with Coil 3 invokes `coil3.ImageLoader.Builder.build()`. Composes Lionscope's
 * [EventListener] with any app-configured [EventListener.Factory], forwards every callback to the app's listener,
 * and is idempotent across `ImageLoader.newBuilder().build()`.
 */
internal object Coil3ImageTracker {
    private const val COIL3_DEFAULT_LIB = "io.coil-kt.coil3:coil"
    private const val MAX_OPEN_SPANS = 256

    private val openListeners: MutableSet<LionscopeCoil3EventListener> =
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
        if (existingFactory is LionscopeCoil3EventListenerFactory) {
            return existingFactory
        }
        val delegate = existingFactory as? EventListener.Factory
        return LionscopeCoil3EventListenerFactory(delegate)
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

    internal class LionscopeCoil3EventListenerFactory(
        private val delegate: EventListener.Factory?,
    ) : EventListener.Factory {
        override fun create(request: ImageRequest): EventListener {
            val delegateListener = delegate?.create(request)
            if (!SemanticHookSupport.recorder().active) {
                return delegateListener ?: EventListener.NONE
            }
            return LionscopeCoil3EventListener(delegateListener)
        }
    }

    private class LionscopeCoil3EventListener(
        private val delegate: EventListener?,
    ) : EventListener() {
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
                    loader = "coil3",
                    source = request.data,
                    context = request.context as? Context,
                )
                val lib = LibraryLookup.libraryForClass("coil3.ImageLoader") ?: COIL3_DEFAULT_LIB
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
                SemanticHookSupport.logHookFailure("coil3-start", t)
            }
        }

        override fun resolveSizeStart(request: ImageRequest, sizeResolver: SizeResolver) {
            delegate?.resolveSizeStart(request, sizeResolver)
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
            finish(request = request, image = null, detail = "cancelled")
        }

        override fun onError(request: ImageRequest, result: ErrorResult) {
            delegate?.onError(request, result)
            finish(request = request, image = null, detail = "error")
        }

        override fun onSuccess(request: ImageRequest, result: SuccessResult) {
            delegate?.onSuccess(request, result)
            finish(request = request, image = result.image, detail = result.dataSource.name)
        }

        private fun finish(request: ImageRequest, image: Image?, detail: String) {
            openListeners.remove(this)
            val active = tokenRef.getAndSet(null) ?: return
            try {
                var w = resolvedWidth
                var h = resolvedHeight
                if ((w <= 0 || h <= 0) && image != null && image.width > 0 && image.height > 0) {
                    w = image.width
                    h = image.height
                }
                val finalName = ImageSpanNames.formatSpanName(
                    loader = "coil3",
                    source = request.data,
                    width = w,
                    height = h,
                    detail = detail,
                    context = request.context as? Context,
                )
                SemanticHookSupport.recorder().endSpan(active, nameOverride = finalName)
            } catch (e: VirtualMachineError) {
                throw e
            } catch (t: Throwable) {
                SemanticHookSupport.logHookFailure("coil3-finish", t)
            }
        }
    }
}
