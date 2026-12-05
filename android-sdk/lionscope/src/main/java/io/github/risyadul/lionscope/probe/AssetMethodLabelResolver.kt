package io.github.risyadul.lionscope.probe

import android.content.Context
import android.util.Log
import io.github.risyadul.lionscope.LOG_TAG
import io.github.risyadul.lionscope.isFatal
import java.io.BufferedReader
import java.io.FileNotFoundException
import java.io.IOException
import java.io.InputStream
import java.io.InputStreamReader
import java.nio.charset.StandardCharsets
import java.util.Arrays

/**
 * Lazy, memory-compact [MethodLabelResolver] backed by the plugin-packaged Android asset
 * (`assets/lionscope/method-labels.tsv`, DEFLATE-compressed in the APK by AGP).
 *
 * - Performs ZERO I/O on construction or on the main thread; the asset is opened and parsed at most once on
 *   the first [resolve] call (which runs exclusively on the recorder's background sender thread).
 * - Stores sorted primitive `IntArray` keys plus interned library strings under bounded entry and character
 *   caps so large apps stay compact in RAM and resolve via O(log N) binary search with zero boxing.
 * - If the asset is absent or corrupt, degrades cleanly to an empty table so the recorder preserves the ADR
 *   0005 fallback (`"#<signed-int>"`, `lib: "unknown"` in `methodStats`, `lib` omitted on spans).
 */
internal class AssetMethodLabelResolver(
    private val appPackage: String?,
    private val openStream: () -> InputStream?,
    private val onWarning: (String) -> Unit = ::logWarningSafely,
) : MethodLabelResolver {

    @Volatile
    private var loadedTable: Table? = null

    private val loadLock = Any()

    /** Exposed for unit tests to verify lazy loading (never loaded until first [resolve]). */
    internal val isLoaded: Boolean
        get() = loadedTable != null

    override fun resolve(methodId: Int): ResolvedMethod? {
        val table = loadedTable ?: loadOnce()
        return table.lookup(methodId)
    }

    private fun loadOnce(): Table {
        synchronized(loadLock) {
            loadedTable?.let { return it }
            val parsed = loadTableSafely()
            loadedTable = parsed
            return parsed
        }
    }

    private fun loadTableSafely(): Table {
        val rawStream = try {
            openStream()
        } catch (_: FileNotFoundException) {
            return Table.EMPTY
        } catch (t: Throwable) {
            if (isFatal(t)) throw t
            onWarning("Failed to open method labels asset: ${t.javaClass.simpleName}")
            return Table.EMPTY
        } ?: return Table.EMPTY

        return try {
            BufferedReader(InputStreamReader(rawStream, StandardCharsets.UTF_8), READER_BUFFER_CHARS).use { reader ->
                parseTsv(reader, appPackage, onWarning)
            }
        } catch (t: Throwable) {
            if (isFatal(t)) throw t
            onWarning("Ignoring corrupt method labels asset ($METHOD_LABELS_ASSET_PATH): ${t.javaClass.simpleName}")
            Table.EMPTY
        }
    }

    private class Table(
        private val ids: IntArray,
        private val labels: Array<String>,
        private val libs: Array<String?>,
    ) {
        fun lookup(methodId: Int): ResolvedMethod? {
            if (ids.isEmpty()) return null
            val index = Arrays.binarySearch(ids, methodId)
            if (index < 0) return null
            return ResolvedMethod(label = labels[index], lib = libs[index])
        }

        companion object {
            val EMPTY = Table(IntArray(0), emptyArray(), emptyArray())
        }
    }

    companion object {
        /** Packaged asset path relative to Android `assets/` (DEFLATE-compressed in the APK by AGP). */
        const val METHOD_LABELS_ASSET_PATH = "lionscope/method-labels.tsv"

        /** Expected header line written by the Lionscope Gradle plugin (`MethodLabelTable.HEADER`). */
        const val EXPECTED_HEADER = "# lionscope-method-labels v1"

        private const val APP_FALLBACK_LIB = "app"
        private const val READER_BUFFER_CHARS = 16 * 1024
        private const val INITIAL_CAPACITY = 256
        internal const val MAX_ENTRIES = 250_000
        internal const val MAX_TOTAL_LABEL_CHARS = 16 * 1024 * 1024

        /** Creates a lazy resolver bound to [context]'s [android.content.res.AssetManager] (no I/O here). */
        fun forContext(context: Context): AssetMethodLabelResolver {
            val appContext = context.applicationContext ?: context
            val assets = appContext.assets
            val pkg = appContext.packageName
            return AssetMethodLabelResolver(
                appPackage = pkg,
                openStream = { assets?.open(METHOD_LABELS_ASSET_PATH) },
            )
        }

        private fun logWarningSafely(message: String) {
            try {
                Log.w(LOG_TAG, message)
            } catch (_: Throwable) {
                // Non-Android JVM test or logging unavailable.
            }
        }

        private fun parseTsv(
            reader: BufferedReader,
            appPackage: String?,
            onWarning: (String) -> Unit,
        ): Table {
            val defaultAppLib = appPackage?.takeIf { it.isNotBlank() } ?: APP_FALLBACK_LIB
            var sawHeader = false
            val libPool = HashMap<String, String>(64)
            libPool[defaultAppLib] = defaultAppLib

            var ids = IntArray(INITIAL_CAPACITY)
            val labels = ArrayList<String>(INITIAL_CAPACITY)
            val libs = ArrayList<String?>(INITIAL_CAPACITY)
            var size = 0
            var totalLabelChars = 0L
            var sorted = true
            var prevId = 0

            while (true) {
                val line = reader.readLine() ?: break
                if (line.isEmpty()) continue
                if (!sawHeader) {
                    if (line != EXPECTED_HEADER) {
                        throw IOException("Unexpected method-labels header: $line")
                    }
                    sawHeader = true
                    continue
                }
                if (line[0] == '#') continue

                val firstTab = line.indexOf('\t')
                if (firstTab <= 0) {
                    throw IOException("Malformed method label row (missing tab)")
                }
                val id = parseIntStrict(line, firstTab)
                val secondTab = line.indexOf('\t', firstTab + 1)
                val label = if (secondTab < 0) {
                    line.substring(firstTab + 1)
                } else {
                    line.substring(firstTab + 1, secondTab)
                }
                if (label.isEmpty()) {
                    throw IOException("Malformed method label row (empty label)")
                }
                val rawLib = if (secondTab < 0) "" else line.substring(secondTab + 1)
                val resolvedLib = if (rawLib.isBlank()) {
                    defaultAppLib
                } else {
                    libPool[rawLib] ?: rawLib.also { libPool[it] = it }
                }

                // Fast-path dedupe for sorted plugin output (MethodLabelTable sorts by id, then label).
                if (sorted && size > 0) {
                    if (id == prevId) {
                        continue
                    }
                    if (id < prevId) {
                        sorted = false
                    }
                }
                if (size >= MAX_ENTRIES || totalLabelChars + label.length > MAX_TOTAL_LABEL_CHARS) {
                    onWarning(
                        "Truncated method labels asset ($METHOD_LABELS_ASSET_PATH) at $size entries / " +
                            "$totalLabelChars label chars; remaining ids will use fallback names",
                    )
                    break
                }
                if (size == ids.size) {
                    ids = Arrays.copyOf(ids, ids.size * 2)
                }
                ids[size] = id
                labels.add(label)
                libs.add(resolvedLib)
                totalLabelChars += label.length
                prevId = id
                size++
            }

            if (!sawHeader) {
                throw IOException("Empty or headerless method-labels asset")
            }
            if (size == 0) {
                return Table.EMPTY
            }
            if (sorted) {
                val trimmedIds = if (size == ids.size) ids else Arrays.copyOf(ids, size)
                return Table(trimmedIds, labels.toTypedArray(), libs.toTypedArray())
            }
            return sortAndDedupe(ids, labels, libs, size)
        }

        private fun sortAndDedupe(
            ids: IntArray,
            labels: ArrayList<String>,
            libs: ArrayList<String?>,
            size: Int,
        ): Table {
            val order = Array(size) { it }
            Arrays.sort(order) { a, b ->
                val cmp = ids[a].compareTo(ids[b])
                if (cmp != 0) cmp else labels[a].compareTo(labels[b])
            }
            val outIds = IntArray(size)
            val outLabels = ArrayList<String>(size)
            val outLibs = ArrayList<String?>(size)
            var outSize = 0
            for (idx in order) {
                val id = ids[idx]
                if (outSize > 0 && outIds[outSize - 1] == id) {
                    continue
                }
                outIds[outSize] = id
                outLabels.add(labels[idx])
                outLibs.add(libs[idx])
                outSize++
            }
            val finalIds = if (outSize == outIds.size) outIds else Arrays.copyOf(outIds, outSize)
            return Table(finalIds, outLabels.toTypedArray(), outLibs.toTypedArray())
        }

        private fun parseIntStrict(line: String, endExclusive: Int): Int {
            return try {
                line.substring(0, endExclusive).toInt()
            } catch (e: NumberFormatException) {
                throw IOException("Invalid method id in method-labels asset", e)
            }
        }
    }
}
