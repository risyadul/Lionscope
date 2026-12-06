package io.github.risyadul.lionscope

import android.database.Cursor
import android.database.sqlite.SQLiteConstraintException
import android.util.Log
import androidx.annotation.VisibleForTesting
import androidx.room.RoomDatabase
import androidx.sqlite.db.SimpleSQLiteQuery
import androidx.sqlite.db.SupportSQLiteDatabase
import java.lang.ref.WeakReference
import java.util.concurrent.Callable

/**
 * The databases tracked by Lionscope (manual `Lionscope.trackDatabase` and automatic `RoomHooks.built`), keyed by
 * instance as well as name: at most [max] (32 on protocol 16 links; [StorageInspector] caps listings at 16 on older
 * links). Registering a name again replaces a manual entry while keeping its insertion position; if a manual name
 * collides with a different live auto-registered instance, that auto instance is shifted to the next `#N` name (or
 * counted in [untracked] when full). A manual registration for an instance that was already auto-registered replaces
 * the automatic entry so the app's name wins, the instance is listed once, and it remains app-owned (`lib = null`,
 * writable and never evicted); automatic registration skips an instance already tracked, prunes collected auto
 * entries, and reuses closed auto entries built under the same base name before choosing a `#N` name or checking the
 * cap. When full, a new app database (`lib == null`) replaces the most recently registered library database
 * (insertion order). Distinct names that could not be kept are counted in [untracked] (bounded in memory).
 * Thread-safe.
 */
internal class DatabaseRegistry(private val max: Int = MAX_STORAGE_DATABASES_V16) {
    private val databases = LinkedHashMap<String, TrackedDatabase>()
    private val autoBaseNames = HashMap<String, String>()
    private val untrackedNames = LinkedHashSet<String>()
    private val untrackedInstances = ArrayList<Pair<WeakReference<Any>, String>>()
    private var untrackedOverflow = 0

    /**
     * Registers [database] under [name] (manual call or direct test registration). False when [max] other databases
     * are registered and none could be evicted (counts distinct names in [untracked]).
     */
    @Synchronized
    fun register(name: String, database: TrackedDatabase): Boolean {
        pruneCollected()
        val instance = database.instance()
        if (instance != null) {
            val existingName = findNameByInstance(instance)
            if (existingName != null) {
                if (existingName == name) {
                    databases[name] = database
                    autoBaseNames.remove(name)
                    untrackedNames.remove(name)
                    removeUntrackedByInstance(instance)
                    return true
                }
                databases.remove(existingName)
                autoBaseNames.remove(existingName)
                untrackedNames.remove(existingName)
            }
            removeUntrackedByInstance(instance)
        }
        val displaced = databases[name]
        if (displaced != null) {
            val displacedBase = autoBaseNames.remove(name)
            databases[name] = database
            untrackedNames.remove(name)
            if (
                !database.auto &&
                displaced.auto &&
                displaced !== database &&
                !displaced.isCollected() &&
                !displaced.isClosed() &&
                (instance == null || displaced.instance() !== instance)
            ) {
                placeAuto(displacedBase ?: name, displaced)
            }
            return true
        }
        if (databases.size < max) {
            databases[name] = database
            autoBaseNames.remove(name)
            untrackedNames.remove(name)
            return true
        }
        // When full, a new app database replaces the most recently registered library database.
        if (database.lib == null) {
            val evicted = databases.entries.lastOrNull { it.value.lib != null }
            if (evicted != null) {
                databases.remove(evicted.key)
                autoBaseNames.remove(evicted.key)
                recordUntracked(evicted.key, evicted.value.instance())
                databases[name] = database
                autoBaseNames.remove(name)
                untrackedNames.remove(name)
                return true
            }
        }
        recordUntracked(name, instance)
        return false
    }

    /**
     * Automatically registers [database] from `RoomHooks.built` under [baseName] (adding ` #2`, ` #3`, ... when
     * another live instance already uses [baseName]). Drops collected auto entries and reuses closed auto entries
     * built under the same [baseName] before naming or checking the cap. Skips instances already registered manually
     * or automatically.
     */
    @Synchronized
    fun registerAuto(baseName: String, database: TrackedDatabase): Boolean {
        pruneCollected()
        val instance = database.instance()
        if (instance != null) {
            if (findNameByInstance(instance) != null) return true
            if (findUntrackedByInstance(instance) != null) return false
        }
        val normalizedBase = baseName.ifEmpty { "RoomDatabase" }.take(MAX_STORAGE_NAME_CHARS)
        val reusableName = findReusableClosedAutoName(normalizedBase)
        if (reusableName != null) {
            databases[reusableName] = database
            autoBaseNames[reusableName] = normalizedBase
            untrackedNames.remove(reusableName)
            return true
        }
        return placeAuto(normalizedBase, database)
    }

    private fun placeAuto(normalizedBase: String, database: TrackedDatabase): Boolean {
        val name = uniqueAutoName(normalizedBase)
        if (databases.size < max) {
            databases[name] = database
            autoBaseNames[name] = normalizedBase
            return true
        }
        // When full, a new app database replaces the most recently registered library database.
        if (database.lib == null) {
            val evicted = databases.entries.lastOrNull { it.value.lib != null }
            if (evicted != null) {
                databases.remove(evicted.key)
                autoBaseNames.remove(evicted.key)
                recordUntracked(evicted.key, evicted.value.instance())
                databases[name] = database
                autoBaseNames[name] = normalizedBase
                return true
            }
        }
        recordUntracked(name, database.instance())
        return false
    }

    private fun pruneCollected() {
        val dbIterator = databases.entries.iterator()
        while (dbIterator.hasNext()) {
            val entry = dbIterator.next()
            if (entry.value.auto && entry.value.isCollected()) {
                dbIterator.remove()
                autoBaseNames.remove(entry.key)
            }
        }
        pruneUntrackedInstances()
    }

    private fun findReusableClosedAutoName(normalizedBase: String): String? {
        val exact = databases[normalizedBase]
        if (exact != null && exact.auto && autoBaseNames[normalizedBase] == normalizedBase && exact.isClosed()) {
            return normalizedBase
        }
        return databases.entries.firstOrNull { (key, value) ->
            value.auto && autoBaseNames[key] == normalizedBase && value.isClosed()
        }?.key
    }

    private fun findNameByInstance(instance: Any): String? =
        databases.entries.firstOrNull { it.value.instance() === instance }?.key

    private fun findUntrackedByInstance(instance: Any): String? {
        pruneUntrackedInstances()
        return untrackedInstances.firstOrNull { it.first.get() === instance }?.second
    }

    private fun removeUntrackedByInstance(instance: Any) {
        val iterator = untrackedInstances.iterator()
        while (iterator.hasNext()) {
            val (ref, name) = iterator.next()
            val referent = ref.get()
            if (referent == null) {
                iterator.remove()
                untrackedNames.remove(name)
            } else if (referent === instance) {
                iterator.remove()
                untrackedNames.remove(name)
            }
        }
    }

    private fun pruneUntrackedInstances() {
        val iterator = untrackedInstances.iterator()
        while (iterator.hasNext()) {
            val (ref, name) = iterator.next()
            if (ref.get() == null) {
                iterator.remove()
                untrackedNames.remove(name)
            }
        }
    }

    private fun uniqueAutoName(rawBase: String): String {
        val base = rawBase.ifEmpty { "RoomDatabase" }.take(MAX_STORAGE_NAME_CHARS)
        if (!databases.containsKey(base) && base !in untrackedNames) return base
        var index = 2
        while (true) {
            val suffix = " #$index"
            val candidate = base.take(MAX_STORAGE_NAME_CHARS - suffix.length) + suffix
            if (!databases.containsKey(candidate) && candidate !in untrackedNames) return candidate
            index++
        }
    }

    private fun recordUntracked(name: String, instance: Any? = null) {
        if (name in untrackedNames) return
        if (untrackedNames.size < MAX_UNTRACKED_NAMES) {
            untrackedNames += name
            if (instance != null) {
                pruneUntrackedInstances()
                if (untrackedInstances.size < MAX_UNTRACKED_NAMES) {
                    untrackedInstances += WeakReference(instance) to name
                }
            }
        } else if (untrackedOverflow < Int.MAX_VALUE) {
            untrackedOverflow++
        }
    }

    @Synchronized
    fun get(name: String): TrackedDatabase? = databases[name]

    @Synchronized
    fun all(): List<Pair<String, TrackedDatabase>> = databases.map { it.key to it.value }

    @Synchronized
    fun untracked(): Int =
        (untrackedNames.size.toLong() + untrackedOverflow.toLong()).coerceAtMost(Int.MAX_VALUE.toLong()).toInt()

    /** Test-only reset for [shared]. */
    @VisibleForTesting
    @Synchronized
    internal fun clear() {
        databases.clear()
        autoBaseNames.clear()
        untrackedNames.clear()
        untrackedInstances.clear()
        untrackedOverflow = 0
    }

    companion object {
        private const val MAX_UNTRACKED_NAMES = 1024

        /** The process's registry ([Lionscope.trackDatabase] works before the SDK is installed, too). */
        val shared = DatabaseRegistry()

        fun track(name: String, database: RoomDatabase) {
            try {
                if (name.isEmpty() || name.length > MAX_STORAGE_NAME_CHARS) {
                    Log.w(LOG_TAG, "Lionscope.trackDatabase ignored: the name must be 1-$MAX_STORAGE_NAME_CHARS characters")
                    return
                }
                if (!shared.register(name, RoomTrackedDatabase(database, lib = null, auto = false))) {
                    Log.w(LOG_TAG, "Lionscope.trackDatabase ignored: $MAX_STORAGE_DATABASES_V16 databases are tracked already")
                }
            } catch (t: Throwable) {
                if (isFatal(t)) throw t
                // Never into the app.
            }
        }
    }
}

/**
 * A Room database tracked by Lionscope, reached only through its own instance: every read and write runs in
 * `runInTransaction` on the connection Room hands out (`openHelper.writableDatabase` inside it), which is also what
 * makes Room's InvalidationTracker tell observers (Flow, LiveData) which tables changed. Held weakly. A Room 2.7
 * database built with `setDriver` has no SupportSQLiteOpenHelper: `unsupported:driver`. One the app closed (after it
 * was seen open) is `unsupported:closed`.
 */
internal class RoomTrackedDatabase(
    database: RoomDatabase,
    override val lib: String? = null,
    override val auto: Boolean = false,
) : TrackedDatabase {
    private val reference = WeakReference(database)

    @Volatile
    private var seenOpen = if (auto) false else isOpen(database)

    override fun instance(): Any? = reference.get()

    override fun isCollected(): Boolean = reference.get() == null

    override fun isClosed(): Boolean {
        val database = reference.get() ?: return true
        if (isOpen(database)) {
            seenOpen = true
            return false
        }
        return seenOpen
    }

    override fun status(): String {
        val database = reference.get() ?: return "unsupported:closed"
        if (isOpen(database)) seenOpen = true else if (seenOpen) return "unsupported:closed"
        return try {
            database.openHelper
            "ok"
        } catch (e: RuntimeException) {
            "unsupported:driver"
        }
    }

    override fun <T> inTransaction(block: (SqlConnection) -> T): T {
        val database = reference.get() ?: throw StorageAbort("unsupported:closed")
        val status = status()
        if (status != "ok") throw StorageAbort(status)
        val alreadyOpen = isOpen(database)
        val runTx: () -> T = {
            database.runInTransaction(Callable {
                seenOpen = true
                val connection = SupportConnection(database.openHelper.writableDatabase)
                SqliteSpanTracker.withInternalDbAccess { block(connection) }
            })
        }
        return try {
            // When the database has never been opened yet, let Room's first open (onCreate, migrations, onOpen)
            // execute outside SQL suppression while still suppressing every inspector statement inside block().
            if (alreadyOpen) SqliteSpanTracker.withInternalDbAccess(runTx) else runTx()
        } catch (e: SQLiteConstraintException) {
            // A constraint checked at COMMIT (the statements map theirs in SupportConnection).
            throw SqlConstraintException(e.javaClass.simpleName)
        } catch (e: IllegalStateException) {
            // The pool was closed under it.
            if (!isOpen(database) && seenOpen) throw StorageAbort("unsupported:closed")
            throw e
        }
    }

    private fun isOpen(database: RoomDatabase): Boolean = try {
        database.isOpen
    } catch (e: RuntimeException) {
        false
    }
}

/** The allowlisted statements on the connection of the app's own transaction. */
internal class SupportConnection(private val db: SupportSQLiteDatabase) : SqlConnection {
    override fun queryConsole(sql: String, limit: Int): ConsoleRows = SqliteSpanTracker.withInternalDbAccess {
        StorageTestHooks.touched()
        db.query(SimpleSQLiteQuery(sql)).use { cursor ->
            consoleRows(cursor.columnNames.toList(), limit) {
                if (!cursor.moveToNext()) null else (0 until minOf(cursor.columnCount, MAX_STORAGE_COLUMNS)).map { index ->
                    when (cursor.getType(index)) {
                        Cursor.FIELD_TYPE_NULL -> null
                        Cursor.FIELD_TYPE_INTEGER -> cursor.getLong(index)
                        Cursor.FIELD_TYPE_FLOAT -> cursor.getDouble(index)
                        Cursor.FIELD_TYPE_STRING -> cursor.getString(index)
                        else -> cursor.getBlob(index)
                    }
                }
            }
        }
    }

    override fun query(sql: String, args: List<Any?>): SqlRows = SqliteSpanTracker.withInternalDbAccess {
        StorageTestHooks.touched()
        db.query(SimpleSQLiteQuery(sql, args.toTypedArray())).use { cursor ->
            val columns = cursor.columnNames.toList()
            val rows = ArrayList<List<Any?>>()
            while (cursor.moveToNext()) {
                rows += (0 until cursor.columnCount).map { index ->
                    when (cursor.getType(index)) {
                        Cursor.FIELD_TYPE_NULL -> null
                        Cursor.FIELD_TYPE_INTEGER -> cursor.getLong(index)
                        Cursor.FIELD_TYPE_FLOAT -> cursor.getDouble(index)
                        Cursor.FIELD_TYPE_STRING -> cursor.getString(index)
                        else -> cursor.getBlob(index)
                    }
                }
            }
            SqlRows(columns, rows)
        }
    }

    override fun updateDelete(sql: String, args: List<Any?>): Int = SqliteSpanTracker.withInternalDbAccess {
        StorageTestHooks.touched()
        val statement = db.compileStatement(sql)
        try {
            args.forEachIndexed { i, arg ->
                val index = i + 1
                when (arg) {
                    null -> statement.bindNull(index)
                    is Long -> statement.bindLong(index, arg)
                    is Double -> statement.bindDouble(index, arg)
                    is String -> statement.bindString(index, arg)
                    is ByteArray -> statement.bindBlob(index, arg)
                    else -> throw IllegalArgumentException("not a SQLite value")
                }
            }
            statement.executeUpdateDelete()
        } catch (e: SQLiteConstraintException) {
            throw SqlConstraintException(e.javaClass.simpleName)
        } finally {
            statement.close()
        }
    }
}
