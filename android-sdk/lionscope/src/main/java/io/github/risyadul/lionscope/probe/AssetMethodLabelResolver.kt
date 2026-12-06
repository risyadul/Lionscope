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
 * - Retains interned library, package, class, and member tables alongside sorted primitive `IntArray` keys so
 *   full 250k-method tables fit comfortably in RAM and resolve via O(log N) binary search with zero boxing.
 * - Supports both compact v2 (`# lionscope-method-labels v2`) and legacy v1 (`# lionscope-method-labels v1`).
 * - When entry or character budgets are exceeded, drops coarse-probed library methods before precise-probed
 *   library methods and app methods (never by id order), logs one warning, and marks [isTruncated] so
 *   session summaries can flag incomplete resolution.
 * - If the asset is absent or corrupt, degrades cleanly to an empty table so the recorder preserves the ADR
 *   0005 fallback (`"#<signed-int>"`, `lib: "unknown"` in `methodStats`, `lib` omitted on spans).
 */
internal class AssetMethodLabelResolver(
    private val appPackage: String?,
    private val openStream: () -> InputStream?,
    private val onWarning: (String) -> Unit = ::logWarningSafely,
    private val maxEntries: Int = MAX_ENTRIES,
    private val maxTotalLabelChars: Long = MAX_TOTAL_LABEL_CHARS.toLong(),
) : MethodLabelResolver {

    @Volatile
    private var loadedTable: Table? = null

    private val loadLock = Any()

    /** Exposed for unit tests to verify lazy loading (never loaded until first [resolve]). */
    internal val isLoaded: Boolean
        get() = loadedTable != null

    /** True once loaded if any entries had to be dropped under [maxEntries] or [maxTotalLabelChars]. */
    override fun isTruncated(): Boolean = loadedTable?.truncated == true

    /** Number of distinct method ids retained in memory (0 before load). */
    internal val entryCount: Int
        get() = loadedTable?.size ?: 0

    /** Total retained characters across interned library, package, class, and member strings. */
    internal val retainedLabelChars: Long
        get() = loadedTable?.retainedChars ?: 0L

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
                parseTsv(reader, appPackage, onWarning, maxEntries, maxTotalLabelChars)
            }
        } catch (t: Throwable) {
            if (isFatal(t)) throw t
            onWarning("Ignoring corrupt method labels asset ($METHOD_LABELS_ASSET_PATH): ${t.javaClass.simpleName}")
            Table.EMPTY
        }
    }

    private class Table(
        private val ids: IntArray,
        private val classIndices: IntArray,
        private val members: Array<String>,
        private val packages: Array<String>,
        private val classPkgIdx: IntArray,
        private val classSimpleNames: Array<String>,
        private val classLibIdx: IntArray,
        private val libs: Array<String>,
        val truncated: Boolean,
        val retainedChars: Long,
    ) {
        val size: Int
            get() = ids.size

        fun lookup(methodId: Int): ResolvedMethod? {
            if (ids.isEmpty()) return null
            val index = Arrays.binarySearch(ids, methodId)
            if (index < 0) return null
            val classIdx = classIndices[index]
            val pkg = packages[classPkgIdx[classIdx]]
            val simpleClass = classSimpleNames[classIdx]
            val label = formatLabel(pkg, simpleClass, members[index])
            val lib = libs[classLibIdx[classIdx]]
            return ResolvedMethod(label = label, lib = lib)
        }

        companion object {
            val EMPTY = Table(
                ids = IntArray(0),
                classIndices = IntArray(0),
                members = emptyArray(),
                packages = arrayOf(""),
                classPkgIdx = IntArray(0),
                classSimpleNames = emptyArray(),
                classLibIdx = IntArray(0),
                libs = arrayOf(APP_FALLBACK_LIB),
                truncated = false,
                retainedChars = 0L,
            )

            val EMPTY_TRUNCATED = Table(
                ids = IntArray(0),
                classIndices = IntArray(0),
                members = emptyArray(),
                packages = arrayOf(""),
                classPkgIdx = IntArray(0),
                classSimpleNames = emptyArray(),
                classLibIdx = IntArray(0),
                libs = arrayOf(APP_FALLBACK_LIB),
                truncated = true,
                retainedChars = 0L,
            )
        }
    }

    private class InternedMember(val value: String, var refs: Int = 0)

    private class IntStack(initialCapacity: Int = 64) {
        private var data = IntArray(initialCapacity)
        var size: Int = 0
            private set

        fun push(value: Int) {
            if (size == data.size) {
                data = Arrays.copyOf(data, data.size * 2)
            }
            data[size++] = value
        }

        fun pop(): Int = data[--size]

        fun peekAt(index: Int): Int = data[index]

        fun isNotEmpty(): Boolean = size > 0

        fun clear() {
            data = EMPTY_INT
            size = 0
        }
    }

    private class IntList(initialCapacity: Int = 64) {
        private var data = IntArray(initialCapacity)
        var size: Int = 0
            private set

        fun add(value: Int) {
            if (size == data.size) {
                data = Arrays.copyOf(data, if (data.isEmpty()) 16 else data.size * 2)
            }
            data[size++] = value
        }

        operator fun get(index: Int): Int = data[index]

        operator fun set(index: Int, value: Int) {
            data[index] = value
        }

        fun toIntArray(): IntArray = if (size == data.size) data else Arrays.copyOf(data, size)

        fun clear() {
            data = EMPTY_INT
            size = 0
        }
    }

    private data class V1ClassKey(val pkgIdx: Int, val simpleClass: String, val libIdx: Int)

    private class TableBuilder(
        defaultAppLib: String,
        private val maxEntries: Int,
        private val maxTotalLabelChars: Long,
        private val onWarning: (String) -> Unit,
    ) {
        // Parse-time safety ceiling for aux declaration tables (L/P/C) so corrupt multi-hundred-MB sections
        // cannot OOM while custom small maxTotalLabelChars budgets still read all declarations and enforce
        // strict priority-ordered retention across methods.
        private val maxAuxParseChars: Long = maxOf(maxTotalLabelChars, MAX_TOTAL_LABEL_CHARS.toLong())
        private var auxParsedChars = 0L

        private val libs = ArrayList<String>(64).apply { add(defaultAppLib) }
        private val libRefs = IntList(64).apply { add(1) } // index 0 = app fallback, never charged or evicted
        private val packages = ArrayList<String>(256).apply { add("") }
        private val pkgRefs = IntList(256).apply { add(1) } // index 0 = default package, length 0
        private val classPkgIdx = IntList(256)
        private val classSimpleNames = ArrayList<String>(256)
        private val classLibIdx = IntList(256)
        private val classRefs = IntList(256)

        // Lazily populated only when parsing v1 files (v2 carries explicit indices).
        private var v1LibMap: HashMap<String, Int>? = null
        private var v1PkgMap: HashMap<String, Int>? = null
        private var v1ClassMap: HashMap<V1ClassKey, Int>? = null

        private var memberPool: HashMap<String, InternedMember>? = HashMap(1024)

        private val initialSlots = INITIAL_CAPACITY.coerceAtMost(maxEntries.coerceAtLeast(1))
        private var ids = IntArray(initialSlots)
        private var classIndices = IntArray(initialSlots)
        private var members = arrayOfNulls<String>(initialSlots)
        private var priorities = ByteArray(initialSlots)
        private var slotCount = 0
        private var liveCount = 0

        private var freeSlots: IntStack? = IntStack(32)
        private var tier1Slots: IntStack? = IntStack(64)
        private var tier2Slots: IntStack? = IntStack(64)

        private var retainedChars = 0L
        private var truncated = false
        private var droppedCount = 0

        val libCount: Int
            get() = libs.size

        val packageCount: Int
            get() = packages.size

        val classCount: Int
            get() = classSimpleNames.size

        fun addLibrary(coordinate: String) {
            if (auxParsedChars + coordinate.length <= maxAuxParseChars) {
                libs.add(coordinate)
                libRefs.add(0)
                auxParsedChars += coordinate.length
            } else {
                // Keep index alignment with unloaded sentinel; referencing classes become unloaded.
                libs.add(UNLOADED_MARKER)
                libRefs.add(0)
                truncated = true
            }
        }

        fun addPackage(pkg: String) {
            if (auxParsedChars + pkg.length <= maxAuxParseChars) {
                packages.add(pkg)
                pkgRefs.add(0)
                auxParsedChars += pkg.length
            } else {
                packages.add(UNLOADED_MARKER)
                pkgRefs.add(0)
                truncated = true
            }
        }

        fun addClass(pkgIdx: Int, simpleClass: String, libIdx: Int) {
            val pkgLoaded = pkgIdx == 0 || packages[pkgIdx] !== UNLOADED_MARKER
            val libLoaded = libIdx == 0 || libs[libIdx] !== UNLOADED_MARKER
            if (pkgLoaded && libLoaded && auxParsedChars + simpleClass.length <= maxAuxParseChars) {
                classPkgIdx.add(pkgIdx)
                classSimpleNames.add(simpleClass)
                classLibIdx.add(libIdx)
                classRefs.add(0)
                auxParsedChars += simpleClass.length
            } else {
                classPkgIdx.add(UNLOADED_CLASS)
                classSimpleNames.add("")
                classLibIdx.add(0)
                classRefs.add(0)
                truncated = true
            }
        }

        fun addV2Method(id: Int, classIdx: Int, rawMember: String, coarse: Boolean) {
            if (classPkgIdx[classIdx] == UNLOADED_CLASS) {
                truncated = true
                droppedCount++
                return
            }
            val priority = when {
                classLibIdx[classIdx] == 0 -> PRIORITY_APP
                coarse -> PRIORITY_COARSE_LIB
                else -> PRIORITY_PRECISE_LIB
            }
            addMethod(id, classIdx, rawMember, priority)
        }

        fun addV1Method(id: Int, label: String, rawLib: String) {
            val libMap = v1LibMap ?: HashMap<String, Int>(64).also { v1LibMap = it }
            val pkgMap = v1PkgMap ?: HashMap<String, Int>(256).also { v1PkgMap = it }
            val clsMap = v1ClassMap ?: HashMap<V1ClassKey, Int>(512).also { v1ClassMap = it }

            val libBlank = rawLib.isBlank()
            val priority = if (libBlank) PRIORITY_APP else PRIORITY_PRECISE_LIB

            val paren = label.indexOf('(')
            val beforeParen = if (paren >= 0) label.substring(0, paren) else label
            val methodDot = beforeParen.lastIndexOf('.')
            val pkg: String
            val simpleClass: String
            val rawMember: String
            if (methodDot < 0) {
                pkg = ""
                simpleClass = ""
                rawMember = label
            } else {
                val owner = beforeParen.substring(0, methodDot)
                rawMember = label.substring(methodDot + 1)
                val pkgDot = owner.lastIndexOf('.')
                if (pkgDot < 0) {
                    pkg = ""
                    simpleClass = owner
                } else {
                    pkg = owner.substring(0, pkgDot)
                    simpleClass = owner.substring(pkgDot + 1)
                }
            }

            val libIdx = if (libBlank) {
                0
            } else {
                libMap[rawLib] ?: run {
                    if (auxParsedChars + rawLib.length > maxAuxParseChars) {
                        truncated = true
                        droppedCount++
                        return
                    }
                    libs.size.also { idx ->
                        libs.add(rawLib)
                        libRefs.add(0)
                        libMap[rawLib] = idx
                        auxParsedChars += rawLib.length
                    }
                }
            }
            val pkgIdx = if (pkg.isEmpty()) {
                0
            } else {
                pkgMap[pkg] ?: run {
                    if (auxParsedChars + pkg.length > maxAuxParseChars) {
                        truncated = true
                        droppedCount++
                        return
                    }
                    packages.size.also { idx ->
                        packages.add(pkg)
                        pkgRefs.add(0)
                        pkgMap[pkg] = idx
                        auxParsedChars += pkg.length
                    }
                }
            }
            val clsKey = V1ClassKey(pkgIdx, simpleClass, libIdx)
            val clsIdx = clsMap[clsKey] ?: run {
                if (auxParsedChars + simpleClass.length > maxAuxParseChars) {
                    truncated = true
                    droppedCount++
                    return
                }
                classSimpleNames.size.also { idx ->
                    classPkgIdx.add(pkgIdx)
                    classSimpleNames.add(simpleClass)
                    classLibIdx.add(libIdx)
                    classRefs.add(0)
                    clsMap[clsKey] = idx
                    auxParsedChars += simpleClass.length
                }
            }

            addMethod(id, clsIdx, rawMember, priority)
        }

        private fun addMethod(id: Int, classIdx: Int, rawMember: String, priority: Byte) {
            if (maxEntries <= 0) {
                truncated = true
                droppedCount++
                return
            }
            val pIdx = classPkgIdx[classIdx]
            val lIdx = classLibIdx[classIdx]
            val pool = checkNotNull(memberPool)
            val fastAdded =
                (if (classRefs[classIdx] == 0) classSimpleNames[classIdx].length.toLong() else 0L) +
                    (if (pIdx > 0 && pkgRefs[pIdx] == 0) packages[pIdx].length.toLong() else 0L) +
                    (if (lIdx > 0 && libRefs[lIdx] == 0) libs[lIdx].length.toLong() else 0L) +
                    (if ((pool[rawMember]?.refs ?: 0) == 0) rawMember.length.toLong() else 0L)

            if (liveCount < maxEntries && retainedChars + fastAdded <= maxTotalLabelChars) {
                insertSlot(id, classIdx, rawMember, priority)
                return
            }

            // Cap hit: dry-run strict priority eviction (coarse lib -> precise lib -> app) before mutating state
            // so we never overshoot maxTotalLabelChars and never evict entries if the incoming method still cannot fit.
            truncated = true
            if (priority == PRIORITY_COARSE_LIB) {
                droppedCount++
                return
            }
            val singleEntryChars =
                classSimpleNames[classIdx].length.toLong() +
                    (if (pIdx > 0) packages[pIdx].length.toLong() else 0L) +
                    (if (lIdx > 0) libs[lIdx].length.toLong() else 0L) +
                    rawMember.length.toLong()
            if (singleEntryChars > maxTotalLabelChars) {
                droppedCount++
                return
            }

            if (!tryEvictFor(classIdx, pIdx, lIdx, rawMember, priority)) {
                droppedCount++
                return
            }
            insertSlot(id, classIdx, rawMember, priority)
        }

        private fun tryEvictFor(
            inClassIdx: Int,
            inPkgIdx: Int,
            inLibIdx: Int,
            inMember: String,
            incomingPriority: Byte,
        ): Boolean {
            val pool = checkNotNull(memberPool)
            val t2 = checkNotNull(tier2Slots)
            val t1 = checkNotNull(tier1Slots)

            val decMember = HashMap<String, Int>(8)
            val decClass = HashMap<Int, Int>(8)
            val decPkg = HashMap<Int, Int>(8)
            val decLib = HashMap<Int, Int>(4)

            var simLive = liveCount
            var simRetained = retainedChars
            var t2PopCount = 0
            var t1PopCount = 0

            fun simulateSlot(slot: Int): Boolean {
                val m = checkNotNull(members[slot])
                val c = classIndices[slot]
                val p = classPkgIdx[c]
                val l = classLibIdx[c]

                simLive--
                val mDec = (decMember[m] ?: 0) + 1
                decMember[m] = mDec
                if ((pool[m]?.refs ?: 0) - mDec == 0) {
                    simRetained -= m.length
                }
                val cDec = (decClass[c] ?: 0) + 1
                decClass[c] = cDec
                if (classRefs[c] - cDec == 0) {
                    simRetained -= classSimpleNames[c].length
                }
                if (p > 0) {
                    val pDec = (decPkg[p] ?: 0) + 1
                    decPkg[p] = pDec
                    if (pkgRefs[p] - pDec == 0) {
                        simRetained -= packages[p].length
                    }
                }
                if (l > 0) {
                    val lDec = (decLib[l] ?: 0) + 1
                    decLib[l] = lDec
                    if (libRefs[l] - lDec == 0) {
                        simRetained -= libs[l].length
                    }
                }

                val inNeeded =
                    (if (classRefs[inClassIdx] - (decClass[inClassIdx] ?: 0) == 0) classSimpleNames[inClassIdx].length.toLong() else 0L) +
                        (if (inPkgIdx > 0 && pkgRefs[inPkgIdx] - (decPkg[inPkgIdx] ?: 0) == 0) packages[inPkgIdx].length.toLong() else 0L) +
                        (if (inLibIdx > 0 && libRefs[inLibIdx] - (decLib[inLibIdx] ?: 0) == 0) libs[inLibIdx].length.toLong() else 0L) +
                        (if ((pool[inMember]?.refs ?: 0) - (decMember[inMember] ?: 0) == 0) inMember.length.toLong() else 0L)

                return simLive < maxEntries && simRetained + inNeeded <= maxTotalLabelChars
            }

            var found = false
            if (incomingPriority < PRIORITY_COARSE_LIB) {
                var idx = t2.size - 1
                while (idx >= 0) {
                    val slot = t2.peekAt(idx)
                    t2PopCount++
                    idx--
                    if (priorities[slot] == PRIORITY_COARSE_LIB && simulateSlot(slot)) {
                        found = true
                        break
                    }
                }
            }
            if (!found && incomingPriority < PRIORITY_PRECISE_LIB) {
                var idx = t1.size - 1
                while (idx >= 0) {
                    val slot = t1.peekAt(idx)
                    t1PopCount++
                    idx--
                    if (priorities[slot] == PRIORITY_PRECISE_LIB && simulateSlot(slot)) {
                        found = true
                        break
                    }
                }
            }
            if (!found) {
                return false
            }

            repeat(t2PopCount) {
                val slot = t2.pop()
                if (priorities[slot] == PRIORITY_COARSE_LIB) {
                    evictSlot(slot)
                }
            }
            repeat(t1PopCount) {
                val slot = t1.pop()
                if (priorities[slot] == PRIORITY_PRECISE_LIB) {
                    evictSlot(slot)
                }
            }
            return true
        }

        private fun evictSlot(slot: Int) {
            priorities[slot] = SLOT_EMPTY
            val pool = checkNotNull(memberPool)
            val member = members[slot]
            if (member != null) {
                members[slot] = null
                val entry = pool[member]
                if (entry != null) {
                    entry.refs--
                    if (entry.refs <= 0) {
                        retainedChars -= entry.value.length
                        pool.remove(entry.value)
                    }
                }
            }
            val cIdx = classIndices[slot]
            val newClassRefs = classRefs[cIdx] - 1
            classRefs[cIdx] = newClassRefs
            if (newClassRefs == 0) {
                retainedChars -= classSimpleNames[cIdx].length
            }
            val pIdx = classPkgIdx[cIdx]
            if (pIdx > 0) {
                val newPkgRefs = pkgRefs[pIdx] - 1
                pkgRefs[pIdx] = newPkgRefs
                if (newPkgRefs == 0) {
                    retainedChars -= packages[pIdx].length
                }
            }
            val lIdx = classLibIdx[cIdx]
            if (lIdx > 0) {
                val newLibRefs = libRefs[lIdx] - 1
                libRefs[lIdx] = newLibRefs
                if (newLibRefs == 0) {
                    retainedChars -= libs[lIdx].length
                }
            }
            liveCount--
            droppedCount++
            checkNotNull(freeSlots).push(slot)
        }

        private fun insertSlot(id: Int, classIdx: Int, rawMember: String, priority: Byte) {
            val free = checkNotNull(freeSlots)
            val slot = if (free.isNotEmpty()) {
                free.pop()
            } else {
                if (slotCount == ids.size) {
                    val newCap = (ids.size * 2).coerceAtLeast(INITIAL_CAPACITY).coerceAtMost(maxEntries)
                    ids = Arrays.copyOf(ids, newCap)
                    classIndices = Arrays.copyOf(classIndices, newCap)
                    members = Arrays.copyOf(members, newCap)
                    priorities = Arrays.copyOf(priorities, newCap)
                }
                slotCount++
            }
            val pool = checkNotNull(memberPool)
            val interned = pool[rawMember] ?: InternedMember(rawMember).also {
                pool[rawMember] = it
            }
            if (interned.refs == 0) {
                retainedChars += interned.value.length
            }
            interned.refs++

            val prevClassRefs = classRefs[classIdx]
            classRefs[classIdx] = prevClassRefs + 1
            if (prevClassRefs == 0) {
                retainedChars += classSimpleNames[classIdx].length
            }
            val pIdx = classPkgIdx[classIdx]
            if (pIdx > 0) {
                val prevPkgRefs = pkgRefs[pIdx]
                pkgRefs[pIdx] = prevPkgRefs + 1
                if (prevPkgRefs == 0) {
                    retainedChars += packages[pIdx].length
                }
            }
            val lIdx = classLibIdx[classIdx]
            if (lIdx > 0) {
                val prevLibRefs = libRefs[lIdx]
                libRefs[lIdx] = prevLibRefs + 1
                if (prevLibRefs == 0) {
                    retainedChars += libs[lIdx].length
                }
            }

            ids[slot] = id
            classIndices[slot] = classIdx
            members[slot] = interned.value
            priorities[slot] = priority
            liveCount++
            if (priority == PRIORITY_COARSE_LIB) {
                checkNotNull(tier2Slots).push(slot)
            } else if (priority == PRIORITY_PRECISE_LIB) {
                checkNotNull(tier1Slots).push(slot)
            }
        }

        fun build(): Table {
            // Release parse-only interning maps and eviction stacks before sorting and allocating outputs
            // so transient heap stays lower on memory-constrained devices.
            memberPool?.clear()
            memberPool = null
            v1LibMap = null
            v1PkgMap = null
            v1ClassMap = null
            freeSlots?.clear()
            freeSlots = null
            tier1Slots?.clear()
            tier1Slots = null
            tier2Slots?.clear()
            tier2Slots = null

            if (liveCount == 0) {
                ids = EMPTY_INT
                classIndices = EMPTY_INT
                members = emptyArray()
                priorities = EMPTY_BYTE
                if (truncated) {
                    onWarning(
                        "Truncated method labels asset ($METHOD_LABELS_ASSET_PATH) at 0 entries / " +
                            "$retainedChars label chars ($droppedCount dropped); remaining ids will use fallback names",
                    )
                    return Table.EMPTY_TRUNCATED
                }
                return Table.EMPTY
            }

            val order = IntArray(liveCount)
            var pos = 0
            var strictlySorted = true
            var prevId = 0
            for (slot in 0 until slotCount) {
                if (priorities[slot] == SLOT_EMPTY) continue
                val id = ids[slot]
                if (pos > 0 && id <= prevId) {
                    strictlySorted = false
                }
                prevId = id
                order[pos++] = slot
            }

            if (!strictlySorted) {
                val scratch = IntArray(liveCount)
                mergeSort(order, scratch, 0, liveCount)
            }

            // Compact unreferenced aux entries (e.g. classes whose coarse methods were dropped under a cap).
            val libRemap = compactReferencedStrings(libs, libRefs)
            val pkgRemap = compactReferencedStrings(packages, pkgRefs)
            val finalLibs = libRemap.strings
            val finalPackages = pkgRemap.strings
            val classCompaction = compactReferencedClasses(pkgRemap.indexMap, libRemap.indexMap)

            val outIds = IntArray(liveCount)
            val outClassIndices = IntArray(liveCount)
            val outMembers = arrayOfNulls<String>(liveCount)
            val classIndexMap = classCompaction.indexMap
            var outSize = 0
            for (i in 0 until liveCount) {
                val slot = order[i]
                val id = ids[slot]
                if (outSize > 0 && outIds[outSize - 1] == id) {
                    continue
                }
                outIds[outSize] = id
                val rawClassIdx = classIndices[slot]
                outClassIndices[outSize] = if (classIndexMap != null) classIndexMap[rawClassIdx] else rawClassIdx
                outMembers[outSize] = checkNotNull(members[slot])
                outSize++
            }

            // Release builder slot arrays immediately after copying into final arrays.
            ids = EMPTY_INT
            classIndices = EMPTY_INT
            members = emptyArray()
            priorities = EMPTY_BYTE
            libRefs.clear()
            pkgRefs.clear()
            classRefs.clear()
            classPkgIdx.clear()
            classLibIdx.clear()
            classSimpleNames.clear()
            libs.clear()
            packages.clear()

            val finalIds = if (outSize == outIds.size) outIds else Arrays.copyOf(outIds, outSize)
            val finalClassIndices =
                if (outSize == outClassIndices.size) outClassIndices else Arrays.copyOf(outClassIndices, outSize)
            @Suppress("UNCHECKED_CAST")
            val finalMembers = (if (outSize == outMembers.size) outMembers else Arrays.copyOf(outMembers, outSize)) as Array<String>

            if (truncated) {
                onWarning(
                    "Truncated method labels asset ($METHOD_LABELS_ASSET_PATH) at $outSize entries / " +
                        "$retainedChars label chars ($droppedCount dropped); remaining ids will use fallback names",
                )
            }

            return Table(
                ids = finalIds,
                classIndices = finalClassIndices,
                members = finalMembers,
                packages = finalPackages,
                classPkgIdx = classCompaction.pkgIdx,
                classSimpleNames = classCompaction.simpleNames,
                classLibIdx = classCompaction.libIdx,
                libs = finalLibs,
                truncated = truncated,
                retainedChars = retainedChars,
            )
        }

        private class StringCompaction(val strings: Array<String>, val indexMap: IntArray?)

        private class ClassCompaction(
            val pkgIdx: IntArray,
            val simpleNames: Array<String>,
            val libIdx: IntArray,
            val indexMap: IntArray?,
        )

        private fun compactReferencedStrings(source: ArrayList<String>, refs: IntList): StringCompaction {
            var allUsed = true
            var usedCount = 0
            for (i in 0 until source.size) {
                if (refs[i] > 0) {
                    usedCount++
                } else {
                    allUsed = false
                }
            }
            if (allUsed) {
                return StringCompaction(source.toTypedArray(), null)
            }
            val out = arrayOfNulls<String>(usedCount)
            val map = IntArray(source.size) { -1 }
            var next = 0
            for (i in 0 until source.size) {
                if (refs[i] > 0) {
                    out[next] = source[i]
                    map[i] = next
                    next++
                }
            }
            @Suppress("UNCHECKED_CAST")
            return StringCompaction(out as Array<String>, map)
        }

        private fun compactReferencedClasses(pkgMap: IntArray?, libMap: IntArray?): ClassCompaction {
            val count = classSimpleNames.size
            var allUsed = true
            var usedCount = 0
            for (i in 0 until count) {
                if (classRefs[i] > 0) {
                    usedCount++
                } else {
                    allUsed = false
                }
            }
            if (allUsed && pkgMap == null && libMap == null) {
                return ClassCompaction(
                    pkgIdx = classPkgIdx.toIntArray(),
                    simpleNames = classSimpleNames.toTypedArray(),
                    libIdx = classLibIdx.toIntArray(),
                    indexMap = null,
                )
            }
            val outPkg = IntArray(usedCount)
            val outSimple = arrayOfNulls<String>(usedCount)
            val outLib = IntArray(usedCount)
            val map = if (allUsed) null else IntArray(count) { -1 }
            var next = 0
            for (i in 0 until count) {
                if (classRefs[i] > 0) {
                    val p = classPkgIdx[i]
                    val l = classLibIdx[i]
                    outPkg[next] = if (pkgMap != null) pkgMap[p] else p
                    outSimple[next] = classSimpleNames[i]
                    outLib[next] = if (libMap != null) libMap[l] else l
                    if (map != null) {
                        map[i] = next
                    }
                    next++
                }
            }
            @Suppress("UNCHECKED_CAST")
            return ClassCompaction(outPkg, outSimple as Array<String>, outLib, map)
        }

        private fun mergeSort(order: IntArray, scratch: IntArray, start: Int, end: Int) {
            val len = end - start
            if (len <= 1) return
            if (len <= 16) {
                for (i in start + 1 until end) {
                    val key = order[i]
                    var j = i - 1
                    while (j >= start && compareSlots(order[j], key) > 0) {
                        order[j + 1] = order[j]
                        j--
                    }
                    order[j + 1] = key
                }
                return
            }
            val mid = (start + end) ushr 1
            mergeSort(order, scratch, start, mid)
            mergeSort(order, scratch, mid, end)
            if (compareSlots(order[mid - 1], order[mid]) <= 0) return

            var left = start
            var right = mid
            var dest = start
            while (left < mid && right < end) {
                if (compareSlots(order[left], order[right]) <= 0) {
                    scratch[dest++] = order[left++]
                } else {
                    scratch[dest++] = order[right++]
                }
            }
            while (left < mid) scratch[dest++] = order[left++]
            while (right < end) scratch[dest++] = order[right++]
            System.arraycopy(scratch, start, order, start, len)
        }

        private fun compareSlots(a: Int, b: Int): Int {
            val idCmp = ids[a].compareTo(ids[b])
            if (idCmp != 0) return idCmp
            val prioCmp = priorities[a].compareTo(priorities[b])
            if (prioCmp != 0) return prioCmp
            return formatSlotLabel(a).compareTo(formatSlotLabel(b))
        }

        private fun formatSlotLabel(slot: Int): String {
            val cIdx = classIndices[slot]
            return formatLabel(packages[classPkgIdx[cIdx]], classSimpleNames[cIdx], checkNotNull(members[slot]))
        }
    }

    companion object {
        /** Packaged asset path relative to Android `assets/` (DEFLATE-compressed in the APK by AGP). */
        const val METHOD_LABELS_ASSET_PATH = "lionscope/method-labels.tsv"

        /** Legacy v1 header line (still accepted for backwards compatibility). */
        const val EXPECTED_HEADER_V1 = "# lionscope-method-labels v1"

        /** Expected compact v2 header line written by the Lionscope Gradle plugin (`MethodLabelTable.HEADER`). */
        const val EXPECTED_HEADER = "# lionscope-method-labels v2"

        private const val APP_FALLBACK_LIB = "app"
        private const val READER_BUFFER_CHARS = 16 * 1024
        private const val INITIAL_CAPACITY = 256
        internal const val MAX_ENTRIES = 250_000
        internal const val MAX_TOTAL_LABEL_CHARS = 32 * 1024 * 1024

        private const val SLOT_EMPTY: Byte = -1
        private const val PRIORITY_APP: Byte = 0
        private const val PRIORITY_PRECISE_LIB: Byte = 1
        private const val PRIORITY_COARSE_LIB: Byte = 2
        private const val UNLOADED_CLASS = -1
        private val EMPTY_INT = IntArray(0)
        private val EMPTY_BYTE = ByteArray(0)
        private val UNLOADED_MARKER = String(charArrayOf())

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

        private fun formatLabel(pkg: String, simpleClass: String, member: String): String {
            if (pkg.isEmpty()) {
                return if (simpleClass.isEmpty()) member else "$simpleClass.$member"
            }
            if (simpleClass.isEmpty()) {
                return "$pkg.$member"
            }
            val sb = StringBuilder(pkg.length + simpleClass.length + member.length + 2)
            sb.append(pkg).append('.').append(simpleClass).append('.').append(member)
            return sb.toString()
        }

        private fun parseTsv(
            reader: BufferedReader,
            appPackage: String?,
            onWarning: (String) -> Unit,
            maxEntries: Int,
            maxTotalLabelChars: Long,
        ): Table {
            val defaultAppLib = appPackage?.takeIf { it.isNotBlank() } ?: APP_FALLBACK_LIB
            var header: String? = null
            while (true) {
                val line = reader.readLine() ?: break
                if (line.isEmpty()) continue
                header = line
                break
            }
            if (header == null) {
                throw IOException("Empty or headerless method-labels asset")
            }
            val builder = TableBuilder(defaultAppLib, maxEntries, maxTotalLabelChars, onWarning)
            when (header) {
                EXPECTED_HEADER -> parseV2Body(reader, builder)
                EXPECTED_HEADER_V1 -> parseV1Body(reader, builder)
                else -> throw IOException("Unexpected method-labels header: $header")
            }
            return builder.build()
        }

        private fun parseV2Body(reader: BufferedReader, builder: TableBuilder) {
            while (true) {
                val line = reader.readLine() ?: break
                if (line.isEmpty() || line[0] == '#') continue
                if (line.length < 2 || line[1] != '\t') {
                    throw IOException("Malformed v2 method-labels record")
                }
                when (line[0]) {
                    'L' -> builder.addLibrary(line.substring(2))
                    'P' -> builder.addPackage(line.substring(2))
                    'C' -> {
                        val tab2 = line.indexOf('\t', 2)
                        if (tab2 < 0) throw IOException("Malformed C record (missing simpleClass)")
                        val tab3 = line.indexOf('\t', tab2 + 1)
                        if (tab3 < 0) throw IOException("Malformed C record (missing libIdx)")
                        val pkgIdx = parseIntStrict(line, 2, tab2)
                        if (pkgIdx < 0 || pkgIdx >= builder.packageCount) {
                            throw IOException("Out-of-bounds package index in C record: $pkgIdx")
                        }
                        val simpleClass = line.substring(tab2 + 1, tab3)
                        val libIdx = parseIntStrict(line, tab3 + 1, line.length)
                        if (libIdx < 0 || libIdx >= builder.libCount) {
                            throw IOException("Out-of-bounds library index in C record: $libIdx")
                        }
                        builder.addClass(pkgIdx, simpleClass, libIdx)
                    }
                    'M' -> {
                        val tab2 = line.indexOf('\t', 2)
                        if (tab2 < 0) throw IOException("Malformed M record (missing classIdx)")
                        val tab3 = line.indexOf('\t', tab2 + 1)
                        if (tab3 < 0) throw IOException("Malformed M record (missing member)")
                        val id = parseIntStrict(line, 2, tab2)
                        val classIdx = parseIntStrict(line, tab2 + 1, tab3)
                        if (classIdx < 0 || classIdx >= builder.classCount) {
                            throw IOException("Out-of-bounds class index in M record: $classIdx")
                        }
                        val tab4 = line.indexOf('\t', tab3 + 1)
                        val member = if (tab4 < 0) line.substring(tab3 + 1) else line.substring(tab3 + 1, tab4)
                        if (member.isEmpty()) {
                            throw IOException("Malformed M record (empty member)")
                        }
                        val coarse = if (tab4 < 0) {
                            false
                        } else {
                            when (val flag = line.substring(tab4 + 1)) {
                                "c" -> true
                                "", "p" -> false
                                else -> throw IOException("Unknown M record flag: $flag")
                            }
                        }
                        builder.addV2Method(id, classIdx, member, coarse)
                    }
                    else -> throw IOException("Unknown v2 record tag: ${line[0]}")
                }
            }
        }

        private fun parseV1Body(reader: BufferedReader, builder: TableBuilder) {
            while (true) {
                val line = reader.readLine() ?: break
                if (line.isEmpty() || line[0] == '#') continue
                val firstTab = line.indexOf('\t')
                if (firstTab <= 0) {
                    throw IOException("Malformed method label row (missing tab)")
                }
                val id = parseIntStrict(line, 0, firstTab)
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
                builder.addV1Method(id, label, rawLib)
            }
        }

        private fun parseIntStrict(line: String, startInclusive: Int, endExclusive: Int): Int {
            if (startInclusive >= endExclusive) {
                throw IOException("Empty integer field in method-labels asset")
            }
            return try {
                line.substring(startInclusive, endExclusive).toInt()
            } catch (e: NumberFormatException) {
                throw IOException("Invalid integer in method-labels asset", e)
            }
        }
    }
}
