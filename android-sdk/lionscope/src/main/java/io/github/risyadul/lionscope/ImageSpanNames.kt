package io.github.risyadul.lionscope

import android.content.Context
import android.content.res.Resources
import android.graphics.Bitmap
import android.graphics.drawable.BitmapDrawable
import android.graphics.drawable.Drawable
import android.net.Uri
import android.view.View
import java.io.File
import java.net.URI
import java.net.URL

/**
 * Shared formatting and redaction helpers for `image` semantic spans produced by Glide, Coil 2, and Coil 3
 * listeners (ADR 0005, issue #82).
 *
 * <p>Formats `<loader> <source>` with optional `(<WxH>, <detail>)` suffix, redacting URLs (userinfo, sensitive
 * query/fragment parameters) through [HttpRedaction.redactUrl], keeping only filenames for local [File]s, and
 * avoiding arbitrary `toString()` on unknown app models.
 */
internal object ImageSpanNames {

    fun formatSpanName(
        loader: String,
        source: Any?,
        width: Int = 0,
        height: Int = 0,
        detail: String? = null,
        context: Context? = null,
    ): String {
        val sourceText = formatSource(source, context)
        val meta = buildMeta(width, height, detail)
        val raw = if (meta != null) "$loader $sourceText ($meta)" else "$loader $sourceText"
        return truncate(raw)
    }

    internal fun formatSource(source: Any?, context: Context? = null): String {
        if (source == null) return "null"
        return when (source) {
            is String -> formatStringSource(source)
            is URL -> formatStringSource(source.toString())
            is URI -> formatStringSource(source.toString())
            is Uri -> formatStringSource(source.toString())
            is File -> "file:${source.name.ifEmpty { "unknown" }}"
            is Int -> formatResourceId(source, context)
            is ByteArray -> "bytes[${source.size}]"
            is Bitmap -> "bitmap(${source.width}x${source.height})"
            is Drawable -> "drawable:${source.javaClass.simpleName.ifEmpty { "Drawable" }}"
            else -> {
                val cls = source.javaClass.name
                if (cls == "okhttp3.HttpUrl" || cls == "coil3.Uri" || cls == "com.bumptech.glide.load.model.GlideUrl") {
                    formatStringSource(safeToString(source))
                } else {
                    val simple = source.javaClass.simpleName.ifEmpty { "Model" }
                    HttpRedaction.redactFreeText(simple)
                }
            }
        }
    }

    internal fun extractDrawableDimensions(resource: Any?): Pair<Int, Int> {
        if (resource == null) return 0 to 0
        return try {
            when (resource) {
                is Bitmap -> positivePair(resource.width, resource.height)
                is BitmapDrawable -> {
                    val bmp = resource.bitmap
                    if (bmp != null) {
                        positivePair(bmp.width, bmp.height)
                    } else {
                        positivePair(resource.intrinsicWidth, resource.intrinsicHeight)
                    }
                }
                is Drawable -> positivePair(resource.intrinsicWidth, resource.intrinsicHeight)
                else -> 0 to 0
            }
        } catch (e: VirtualMachineError) {
            throw e
        } catch (_: Throwable) {
            0 to 0
        }
    }

    internal fun extractViewDimensions(view: View?): Pair<Int, Int> {
        if (view == null) return 0 to 0
        return try {
            positivePair(view.width, view.height)
        } catch (e: VirtualMachineError) {
            throw e
        } catch (_: Throwable) {
            0 to 0
        }
    }

    private fun positivePair(w: Int, h: Int): Pair<Int, Int> =
        if (w > 0 && h > 0) w to h else 0 to 0

    private fun buildMeta(width: Int, height: Int, detail: String?): String? {
        val sizePart = if (width > 0 && height > 0) "${width}x${height}" else null
        val detailPart = detail?.takeIf { it.isNotBlank() }
        return when {
            sizePart != null && detailPart != null -> "$sizePart, $detailPart"
            sizePart != null -> sizePart
            detailPart != null -> detailPart
            else -> null
        }
    }

    private fun formatStringSource(text: String): String {
        val trimmed = text.trim()
        if (trimmed.isEmpty()) return "empty"
        val lower = trimmed.lowercase()
        return when {
            lower.startsWith("http://") || lower.startsWith("https://") -> HttpRedaction.redactUrl(trimmed)
            lower.startsWith("data:") -> {
                val comma = trimmed.indexOf(',')
                if (comma > 0) trimmed.substring(0, minOf(comma, 48)) else "data:"
            }
            lower.startsWith("file://") -> {
                val lastSlash = trimmed.lastIndexOf('/')
                val name = if (lastSlash >= 0 && lastSlash + 1 < trimmed.length) trimmed.substring(lastSlash + 1) else trimmed
                "file:$name"
            }
            lower.startsWith("content://") -> HttpRedaction.redactUrl(trimmed)
            lower.startsWith("android.resource://") -> HttpRedaction.redactUrl(trimmed)
            else -> HttpRedaction.redactFreeText(trimmed)
        }
    }

    private fun formatResourceId(resId: Int, context: Context?): String {
        if (resId == 0) return "res:0x0"
        val entry = try {
            context?.resources?.getResourceEntryName(resId)
        } catch (_: Resources.NotFoundException) {
            null
        } catch (e: VirtualMachineError) {
            throw e
        } catch (_: Throwable) {
            null
        }
        return if (!entry.isNullOrBlank()) "res:$entry" else "res:0x${Integer.toHexString(resId)}"
    }

    private fun safeToString(value: Any): String = try {
        value.toString()
    } catch (e: VirtualMachineError) {
        throw e
    } catch (_: Throwable) {
        value.javaClass.simpleName
    }

    private fun truncate(text: String): String =
        if (text.length <= MAX_SPAN_NAME_CHARS) text else text.substring(0, MAX_SPAN_NAME_CHARS - 1) + "\u2026"
}
