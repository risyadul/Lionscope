package io.github.risyadul.lionscope

import android.app.Activity
import android.content.Context
import android.content.res.Resources
import android.view.LayoutInflater
import android.view.View
import io.github.risyadul.lionscope.probe.SemanticSpanRecorder
import org.xmlpull.v1.XmlPullParser
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicInteger

/**
 * Layout inflation span tracker backing `io.github.risyadul.lionscope.hooks.InflateHooks` (ADR 0005, issue #82).
 *
 * <p>Records synchronous `inflate` spans for `LayoutInflater.inflate(...)` and `Activity.setContentView(...)`
 * call sites, complementing the API 29+ `LayoutInflater.Factory2` tracker (`InflateTracer`) on all API levels
 * (23+), background inflaters, plain Activities, and custom factories. Nested `inflate` spans are automatically
 * parent-linked by [SemanticSpanRecorder]'s thread-local active stack so `screenSummary.ts` counts top-level
 * inflations once. Caller library attribution for `LayoutInflater.inflate` is deferred to `end` and resolved only
 * when the span passes the 1 ms threshold so sub-threshold inflations never walk the stack.
 */
internal object InflateSpanTracker {
    private const val MAX_RESOURCE_CACHE = 1024
    private const val MAX_STACK_DEPTH = 24
    private const val XML_PARSER_FALLBACK = "XmlPullParser"

    private data class CachedLayout(val entryName: String, val isLibraryLayout: Boolean)

    private class LazyInflateToken(
        val spanToken: SemanticSpanRecorder.Token,
        val context: Context?,
        val isLibraryLayout: Boolean,
    )

    private val resourceNameCache = ConcurrentHashMap<Int, CachedLayout>()

    @Volatile
    internal var failureForTest: Throwable? = null

    internal val stackWalkCountForTest = AtomicInteger(0)

    @JvmStatic
    fun beginInflateRes(inflater: LayoutInflater?, resource: Int): Any? {
        failureForTest?.let { throw it }
        val recorder = SemanticHookSupport.recorder()
        if (!recorder.active) return null
        val ctx = inflater?.context
        val resolved = resolveLayoutResource(ctx, resource)
        val name = resolved?.entryName ?: formatUnknownResId(resource)
        val spanToken = recorder.beginSpan(
            kind = SpanKind.INFLATE,
            name = name,
            lib = null,
            async = false,
        ) ?: return null
        return LazyInflateToken(spanToken, ctx, resolved?.isLibraryLayout ?: false)
    }

    @JvmStatic
    fun beginInflateParser(inflater: LayoutInflater?, parser: XmlPullParser?): Any? {
        failureForTest?.let { throw it }
        val recorder = SemanticHookSupport.recorder()
        if (!recorder.active) return null
        val ctx = inflater?.context
        val name = resolveParserName(parser)
        val spanToken = recorder.beginSpan(
            kind = SpanKind.INFLATE,
            name = name,
            lib = null,
            async = false,
        ) ?: return null
        return LazyInflateToken(spanToken, ctx, isLibraryLayout = false)
    }

    @JvmStatic
    fun beginSetContentViewRes(activity: Activity?, layoutResId: Int): SemanticSpanRecorder.Token? {
        failureForTest?.let { throw it }
        val recorder = SemanticHookSupport.recorder()
        if (!recorder.active) return null
        val resolved = resolveLayoutResource(activity, layoutResId)
        val name = resolved?.entryName ?: formatUnknownResId(layoutResId)
        val lib = resolveActivityLibrary(activity)
        return recorder.beginSpan(
            kind = SpanKind.INFLATE,
            name = name,
            lib = lib,
            async = false,
        )
    }

    @JvmStatic
    fun beginSetContentView(activity: Activity?, view: View?): SemanticSpanRecorder.Token? {
        failureForTest?.let { throw it }
        val recorder = SemanticHookSupport.recorder()
        if (!recorder.active) return null
        val viewName = view?.javaClass?.simpleName?.takeIf { it.isNotEmpty() } ?: "View"
        val name = "setContentView($viewName)"
        val lib = resolveActivityLibrary(activity)
        return recorder.beginSpan(
            kind = SpanKind.INFLATE,
            name = name,
            lib = lib,
            async = false,
        )
    }

    @JvmStatic
    fun end(token: Any?) {
        failureForTest?.let { throw it }
        when (token) {
            is LazyInflateToken -> SemanticHookSupport.recorder().endSpan(
                token = token.spanToken,
                libResolver = { resolveInflateLibrary(token.context, token.isLibraryLayout) },
            )
            is SemanticSpanRecorder.Token -> SemanticHookSupport.recorder().endSpan(token)
        }
    }

    private fun resolveLayoutResource(context: Context?, resId: Int): CachedLayout? {
        if (resId == 0) return null
        resourceNameCache[resId]?.let { return it }
        val resources = try {
            context?.resources
        } catch (e: VirtualMachineError) {
            throw e
        } catch (_: Throwable) {
            null
        } ?: return null
        val resolved = try {
            val entry = resources.getResourceEntryName(resId)
            val pkg = try {
                resources.getResourcePackageName(resId)
            } catch (_: Throwable) {
                null
            }
            if (entry.isNullOrBlank()) null else CachedLayout(entry, LayoutNames.isLibrary(pkg, entry))
        } catch (_: Resources.NotFoundException) {
            null
        } catch (e: VirtualMachineError) {
            throw e
        } catch (_: Throwable) {
            null
        } ?: return null
        if (resourceNameCache.size < MAX_RESOURCE_CACHE) {
            resourceNameCache.putIfAbsent(resId, resolved)
        }
        return resolved
    }

    private fun resolveParserName(parser: XmlPullParser?): String {
        if (parser == null) return XML_PARSER_FALLBACK
        return try {
            val tag = parser.name
            if (!tag.isNullOrBlank()) {
                val simple = tag.substringAfterLast('.')
                if (simple.isNotEmpty()) simple else XML_PARSER_FALLBACK
            } else {
                XML_PARSER_FALLBACK
            }
        } catch (e: VirtualMachineError) {
            throw e
        } catch (_: Throwable) {
            XML_PARSER_FALLBACK
        }
    }

    private fun resolveActivityLibrary(activity: Activity?): String? {
        if (activity == null || !LibraryLookup.isAvailable) return null
        return LibraryLookup.libraryForClass(activity.javaClass.name)
    }

    private fun resolveInflateLibrary(context: Context?, isLibraryLayout: Boolean): String? {
        if (!LibraryLookup.isAvailable) return null
        stackWalkCountForTest.incrementAndGet()
        return resolveInflateLibraryFromFrames(Thread.currentThread().stackTrace, context, isLibraryLayout)
    }

    internal fun resolveInflateLibraryFromFrames(
        frames: Array<StackTraceElement>,
        context: Context?,
        isLibraryLayout: Boolean,
    ): String? {
        if (!LibraryLookup.isAvailable) return null
        val limit = minOf(frames.size, MAX_STACK_DEPTH)
        for (i in 0 until limit) {
            val cls = frames[i].className
            if (isSkippedInflateFrame(cls)) continue
            // When AndroidX Fragment/AppCompat inflates an app-owned layout (e.g. Fragment(R.layout.fragment_home)
            // or AppCompatDelegateImpl.setContentView), keep app attribution instead of blaming the AndroidX wrapper.
            if (!isLibraryLayout && isAndroidxHostInflateWrapper(cls)) {
                return if (context != null) LibraryLookup.libraryForClass(context.javaClass.name) else null
            }
            return LibraryLookup.libraryForClass(cls)
        }
        return null
    }

    private fun isSkippedInflateFrame(className: String): Boolean {
        if (LibraryLookup.isOwnSdkClass(className)) return true
        return className.startsWith("java.") ||
            className.startsWith("javax.") ||
            className.startsWith("dalvik.") ||
            className.startsWith("android.view.") ||
            className.startsWith("android.app.") ||
            className.startsWith("android.widget.") ||
            className.startsWith("com.android.internal.")
    }

    private fun isAndroidxHostInflateWrapper(className: String): Boolean =
        className.startsWith("androidx.fragment.app.Fragment") ||
            className.startsWith("androidx.appcompat.app.AppCompatDelegate")

    private fun formatUnknownResId(resId: Int): String = "layout#0x${Integer.toHexString(resId)}"

    internal fun clearForTesting() {
        resourceNameCache.clear()
        stackWalkCountForTest.set(0)
        failureForTest = null
    }
}
