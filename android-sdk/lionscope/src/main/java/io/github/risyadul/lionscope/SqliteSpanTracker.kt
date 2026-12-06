package io.github.risyadul.lionscope

import androidx.sqlite.db.SupportSQLiteQuery
import io.github.risyadul.lionscope.probe.SemanticSpanRecorder
import java.util.concurrent.atomic.AtomicInteger

/**
 * SupportSQLite execution span tracker backing `io.github.risyadul.lionscope.hooks.SqliteHooks` (ADR 0005,
 * issue #82).
 *
 * <p>Records synchronous `db` spans on `FrameworkSQLiteDatabase` (`query`, `execSQL`, `insert`) and
 * `FrameworkSQLiteStatement` (`execute`, `executeUpdateDelete`, `executeInsert`, `simpleQueryForLong`,
 * `simpleQueryForString`) with SQL string literals replaced by `?`, free-text redaction, truncation to
 * [MAX_SPAN_NAME_CHARS], and lazy caller library attribution resolved only after a span passes the 1 ms threshold.
 * Suppresses Lionscope's own Storage Inspector and Query Console SQL via [withInternalDbAccess]. Kept completely
 * separate from Room database registration (#80).
 */
internal object SqliteSpanTracker {
    private const val MAX_COMPILED_STATEMENTS = 2048
    private const val SQLITE_PROGRAM_PREFIX = "SQLiteProgram: "
    private const val FALLBACK_SQL = "SQLite"
    private const val MAX_STACK_DEPTH = 32
    private const val MAX_RAW_SQL_SCAN_CHARS = 16_384

    private val compiledSqlByStatement = ConcurrentWeakIdentityMap<String>(MAX_COMPILED_STATEMENTS)

    private val internalSuppressionDepth = object : ThreadLocal<Int>() {
        override fun initialValue(): Int = 0
    }

    @Volatile
    internal var failureForTest: Throwable? = null

    internal val stackWalkCountForTest = AtomicInteger(0)

    internal fun isInternalDbAccess(): Boolean = (internalSuppressionDepth.get() ?: 0) > 0

    internal fun enterInternalDbAccess() {
        internalSuppressionDepth.set((internalSuppressionDepth.get() ?: 0) + 1)
    }

    internal fun exitInternalDbAccess() {
        val next = (internalSuppressionDepth.get() ?: 0) - 1
        if (next <= 0) {
            internalSuppressionDepth.remove()
        } else {
            internalSuppressionDepth.set(next)
        }
    }

    /** Executes [block] while suppressing `db` span recording on the current thread (used by StorageDatabases). */
    internal inline fun <T> withInternalDbAccess(block: () -> T): T {
        enterInternalDbAccess()
        return try {
            block()
        } finally {
            exitInternalDbAccess()
        }
    }

    @JvmStatic
    fun onCompileStatement(sql: String?, statement: Any?) {
        failureForTest?.let { throw it }
        if (statement == null || sql.isNullOrBlank()) return
        if (isInternalDbAccess() || !SemanticHookSupport.recorder().active) return
        compiledSqlByStatement[statement] = sql
    }

    @JvmStatic
    fun beginQuery(database: Any?, supportQuery: Any?): SemanticSpanRecorder.Token? {
        failureForTest?.let { throw it }
        if (isInternalDbAccess()) return null
        val recorder = SemanticHookSupport.recorder()
        if (!recorder.active) return null
        val sql = extractQuerySql(supportQuery)
        return beginDbSpan(recorder, sql)
    }

    @JvmStatic
    fun beginSql(database: Any?, sql: String?): SemanticSpanRecorder.Token? {
        failureForTest?.let { throw it }
        if (isInternalDbAccess()) return null
        val recorder = SemanticHookSupport.recorder()
        if (!recorder.active) return null
        return beginDbSpan(recorder, sql)
    }

    @JvmStatic
    fun beginInsert(database: Any?, table: String?): SemanticSpanRecorder.Token? {
        failureForTest?.let { throw it }
        if (isInternalDbAccess()) return null
        val recorder = SemanticHookSupport.recorder()
        if (!recorder.active) return null
        val label = if (table.isNullOrBlank()) "INSERT" else "INSERT INTO $table"
        return beginDbSpan(recorder, label)
    }

    @JvmStatic
    fun beginStatement(statement: Any?): SemanticSpanRecorder.Token? {
        failureForTest?.let { throw it }
        if (isInternalDbAccess()) return null
        val recorder = SemanticHookSupport.recorder()
        if (!recorder.active) return null
        val sql = resolveStatementSql(statement)
        return beginDbSpan(recorder, sql)
    }

    @JvmStatic
    fun end(token: Any?) {
        failureForTest?.let { throw it }
        val spanToken = token as? SemanticSpanRecorder.Token ?: return
        SemanticHookSupport.recorder().endSpan(
            token = spanToken,
            libResolver = ::resolveCallerLibrary,
        )
    }

    private fun beginDbSpan(recorder: SemanticSpanRecorder, rawSql: String?): SemanticSpanRecorder.Token? {
        val name = formatSqlName(rawSql)
        return recorder.beginSpan(
            kind = SpanKind.DB,
            name = name,
            lib = null,
            async = false,
        )
    }

    private fun extractQuerySql(supportQuery: Any?): String? {
        if (supportQuery == null) return null
        if (supportQuery is SupportSQLiteQuery) {
            return supportQuery.sql
        }
        return try {
            supportQuery.javaClass.getMethod("getSql").invoke(supportQuery) as? String
        } catch (e: VirtualMachineError) {
            throw e
        } catch (_: Throwable) {
            null
        }
    }

    private fun resolveStatementSql(statement: Any?): String? {
        if (statement == null) return null
        compiledSqlByStatement[statement]?.let { return it }
        // Fallback if FrameworkSQLiteStatement was created outside compileStatement() or before recording started:
        // AOSP SQLiteProgram.toString() returns "SQLiteProgram: <sql>".
        val text = try {
            statement.toString()
        } catch (e: VirtualMachineError) {
            throw e
        } catch (_: Throwable) {
            null
        }
        if (text != null && text.startsWith(SQLITE_PROGRAM_PREFIX)) {
            return text.substring(SQLITE_PROGRAM_PREFIX.length)
        }
        return null
    }

    /**
     * Tokenizes SQLite SQL to remove `--` line comments and `/* ... */` block comments, preserve `` `backtick` `` and
     * `[bracket]` identifiers, replace single-quoted string literals (including `''` escapes and `X'...'`/`x'...'` hex
     * blobs) and double-quoted tokens (including `""` escapes) with `?` before truncation (never emitting characters
     * from unterminated or scan-truncated literals/comments), collapse whitespace, apply [HttpRedaction.redactFreeText]
     * to unquoted chunks, and truncate to [MAX_SPAN_NAME_CHARS].
     */
    internal fun formatSqlName(rawSql: String?): String {
        if (rawSql.isNullOrBlank()) return FALLBACK_SQL
        val scrubbed = scrubLiteralsAndCollapseWhitespace(rawSql)
        if (scrubbed.isEmpty()) return FALLBACK_SQL
        return if (scrubbed.length <= MAX_SPAN_NAME_CHARS) {
            scrubbed
        } else {
            scrubbed.substring(0, MAX_SPAN_NAME_CHARS - 1) + "\u2026"
        }
    }

    private fun scrubLiteralsAndCollapseWhitespace(text: String): String {
        val maxOutputChars = MAX_SPAN_NAME_CHARS * 2
        val scanLimit = minOf(text.length, MAX_RAW_SQL_SCAN_CHARS)
        val out = StringBuilder(minOf(text.length, maxOutputChars))
        val unquotedChunk = StringBuilder(minOf(text.length, maxOutputChars))
        var prevSpace = true
        var i = 0
        var truncatedByScan = false

        fun flushUnquotedChunk() {
            if (unquotedChunk.isEmpty()) return
            val redacted = HttpRedaction.redactFreeText(unquotedChunk.toString())
            val remaining = maxOutputChars - out.length
            if (remaining > 0) {
                if (redacted.length <= remaining) {
                    out.append(redacted)
                } else {
                    out.append(redacted, 0, remaining)
                }
            }
            unquotedChunk.setLength(0)
        }

        fun appendSeparatorSpace() {
            val totalLen = out.length + unquotedChunk.length
            if (!prevSpace && totalLen > 0 && totalLen < maxOutputChars) {
                unquotedChunk.append(' ')
                prevSpace = true
            }
        }

        while (i < scanLimit) {
            val c = text[i]

            // Single-line comment: `-- ...` through `\n` (or EOF), matching SQLite's lexer (lone `\r` does not end
            // a line comment; CRLF terminates at `\n`). Stripped from span name.
            if (c == '-' && i + 1 < scanLimit && text[i + 1] == '-') {
                i += 2
                while (i < scanLimit && text[i] != '\n') {
                    i++
                }
                if (i < scanLimit) {
                    // Consume `\n` terminator and treat comment as whitespace separator.
                    i++
                    appendSeparatorSpace()
                } else if (scanLimit < text.length) {
                    truncatedByScan = true
                    break
                }
                continue
            }

            // Block comment: `/* ... */`. Stripped from span name; unterminated or scan-truncated stops immediately.
            if (c == '/' && i + 1 < scanLimit && text[i + 1] == '*') {
                i += 2
                var closed = false
                while (i + 1 < scanLimit) {
                    if (text[i] == '*' && text[i + 1] == '/') {
                        i += 2
                        closed = true
                        break
                    }
                    i++
                }
                if (!closed) {
                    truncatedByScan = true
                    break
                }
                appendSeparatorSpace()
                continue
            }

            // Backtick-quoted identifier: `` `...` `` (doubled `` `` `` escape). Preserved verbatim when closed.
            if (c == '`') {
                var end = i + 1
                var closed = false
                while (end < scanLimit) {
                    if (text[end] == '`') {
                        if (end + 1 < scanLimit && text[end + 1] == '`') {
                            end += 2
                            continue
                        }
                        end++
                        closed = true
                        break
                    }
                    end++
                }
                if (!closed) {
                    truncatedByScan = true
                    break
                }
                var hitLimit = false
                var j = i
                while (j < end) {
                    if ((out.length + unquotedChunk.length) >= maxOutputChars) {
                        truncatedByScan = true
                        hitLimit = true
                        break
                    }
                    unquotedChunk.append(text[j])
                    prevSpace = false
                    j++
                }
                if (hitLimit) break
                i = end
                continue
            }

            // Bracket-quoted identifier: `[...]`. Preserved verbatim when closed.
            if (c == '[') {
                var end = i + 1
                var closed = false
                while (end < scanLimit) {
                    if (text[end] == ']') {
                        end++
                        closed = true
                        break
                    }
                    end++
                }
                if (!closed) {
                    truncatedByScan = true
                    break
                }
                var hitLimit = false
                var j = i
                while (j < end) {
                    if ((out.length + unquotedChunk.length) >= maxOutputChars) {
                        truncatedByScan = true
                        hitLimit = true
                        break
                    }
                    unquotedChunk.append(text[j])
                    prevSpace = false
                    j++
                }
                if (hitLimit) break
                i = end
                continue
            }

            // Single-quoted string literal (including `X'...'`/`x'...'` hex blobs) and double-quoted token (`"..."`).
            // Privacy wins over readability for double-quoted identifiers since Android SQLite accepts `"..."` as
            // string literals while Room uses backticks for identifiers.
            if (c == '\'' || c == '"') {
                if (c == '\'') {
                    // Replace optional standalone hex blob prefix X'...' / x'...' with a single '?'.
                    if (unquotedChunk.isNotEmpty()) {
                        val cLen = unquotedChunk.length
                        if (unquotedChunk[cLen - 1] == 'X' || unquotedChunk[cLen - 1] == 'x') {
                            val beforeX = if (cLen >= 2) unquotedChunk[cLen - 2] else if (out.isNotEmpty()) out[out.length - 1] else ' '
                            if (!isSqlIdentChar(beforeX)) {
                                unquotedChunk.setLength(cLen - 1)
                            }
                        }
                    } else if (out.isNotEmpty()) {
                        val oLen = out.length
                        if (out[oLen - 1] == 'X' || out[oLen - 1] == 'x') {
                            val beforeX = if (oLen >= 2) out[oLen - 2] else ' '
                            if (!isSqlIdentChar(beforeX)) {
                                out.setLength(oLen - 1)
                            }
                        }
                    }
                }
                flushUnquotedChunk()
                if (out.length < maxOutputChars) {
                    out.append('?')
                    prevSpace = false
                }
                // Consume through closing quote, honoring SQLite doubled quote escapes ('' or "").
                // Never emit literal characters even if the literal extends past scanLimit or is unterminated.
                i++
                var closed = false
                while (i < scanLimit) {
                    if (text[i] == c) {
                        if (i + 1 < scanLimit && text[i + 1] == c) {
                            i += 2
                            continue
                        }
                        i++
                        closed = true
                        break
                    }
                    i++
                }
                if (!closed) {
                    truncatedByScan = true
                    break
                }
                continue
            }

            if (c <= ' ' || Character.isWhitespace(c)) {
                appendSeparatorSpace()
            } else {
                if ((out.length + unquotedChunk.length) >= maxOutputChars) {
                    truncatedByScan = true
                    break
                }
                unquotedChunk.append(c)
                prevSpace = false
            }
            i++
        }

        flushUnquotedChunk()
        if (i < text.length) {
            truncatedByScan = true
        }
        val len = out.length
        if (len > 0 && out[len - 1] == ' ') {
            out.setLength(len - 1)
        }
        if (truncatedByScan && out.isNotEmpty() && out.length < MAX_SPAN_NAME_CHARS) {
            out.append('\u2026')
        }
        return out.toString()
    }

    private fun isSqlIdentChar(c: Char): Boolean =
        c == '_' || c == '$' || (c in 'a'..'z') || (c in 'A'..'Z') || (c in '0'..'9')

    private fun resolveCallerLibrary(stack: Array<StackTraceElement>? = null): String? {
        if (!LibraryLookup.isAvailable) return null
        val frames = stack ?: run {
            stackWalkCountForTest.incrementAndGet()
            Thread.currentThread().stackTrace
        }
        return resolveCallerLibraryFromFrames(frames)
    }

    internal fun resolveCallerLibraryFromFrames(frames: Array<StackTraceElement>): String? {
        if (!LibraryLookup.isAvailable) return null
        val limit = minOf(frames.size, MAX_STACK_DEPTH)
        var roomFallbackLib: String? = null
        for (i in 0 until limit) {
            val cls = frames[i].className
            if (isSkippedDbInfraFrame(cls)) {
                if (roomFallbackLib == null && cls.startsWith("androidx.room.")) {
                    roomFallbackLib = LibraryLookup.libraryForClass(cls)
                }
                continue
            }
            // First non-infra frame: either app code (libraryForClass returns null) or a third-party library
            // such as WorkManager (`androidx.work:work-runtime`).
            return LibraryLookup.libraryForClass(cls)
        }
        return roomFallbackLib
    }

    private fun isSkippedDbInfraFrame(className: String): Boolean {
        if (LibraryLookup.isOwnSdkClass(className)) return true
        return className.startsWith("java.") ||
            className.startsWith("javax.") ||
            className.startsWith("dalvik.") ||
            className.startsWith("android.database.") ||
            className.startsWith("android.os.") ||
            className.startsWith("androidx.sqlite.") ||
            className.startsWith("androidx.room.") ||
            className.startsWith("kotlin.") ||
            className.startsWith("kotlinx.coroutines.")
    }

    internal fun clearForTesting() {
        compiledSqlByStatement.clear()
        internalSuppressionDepth.remove()
        stackWalkCountForTest.set(0)
        failureForTest = null
    }
}
