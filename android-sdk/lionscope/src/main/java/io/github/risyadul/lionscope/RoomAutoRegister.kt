package io.github.risyadul.lionscope

import android.util.Log
import androidx.room.RoomDatabase
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Runtime backing for `RoomHooks.built(Object)` (ADR 0005, issue #80).
 *
 * Keeps all `androidx.room.*` references out of `RoomHooks` so Room stays strictly `compileOnly`.
 * Performs no I/O and never opens the database on the caller's thread: it only reads the open helper's
 * configured database name (if any), looks up the owning library in `LionscopeLibraries`, and stores a
 * weak reference in [DatabaseRegistry.shared].
 */
internal object RoomAutoRegister {
    private val failureLogged = AtomicBoolean(false)

    /** Test seam to simulate an internal failure and verify log-once containment in `RoomHooks`. */
    @Volatile
    internal var failureForTest: Throwable? = null

    /** Test seam to simulate a failure inside `logHookFailure` (or class init) and verify nested containment. */
    @Volatile
    internal var logFailureForTest: Throwable? = null

    /** Test seam to override the target registry (defaults to [DatabaseRegistry.shared]). */
    @Volatile
    internal var registryOverride: DatabaseRegistry? = null

    @JvmStatic
    fun built(database: Any) {
        failureForTest?.let { throw it }
        if (database !is RoomDatabase) return
        val registry = registryOverride ?: DatabaseRegistry.shared
        val dbClass = resolveDatabaseClass(database.javaClass)
        val lib = resolveLibrary(dbClass, database.javaClass)
        val baseName = resolveAutoName(database, dbClass)
        registry.registerAuto(baseName, RoomTrackedDatabase(database, lib = lib, auto = true))
    }

    @JvmStatic
    fun logHookFailure(t: Throwable) {
        logFailureForTest?.let { throw it }
        if (failureLogged.compareAndSet(false, true)) {
            try {
                Log.w(LOG_TAG, "Lionscope Room auto-registration hook failed (further failures suppressed)", t)
            } catch (e: VirtualMachineError) {
                throw e
            } catch (_: Throwable) {
                // Unit tests without Android Log or restricted environments.
            }
        }
    }

    internal fun resetForTest() {
        failureForTest = null
        logFailureForTest = null
        registryOverride = null
        failureLogged.set(false)
    }

    internal fun resolveDatabaseClass(runtimeClass: Class<*>): Class<*> {
        val simple = runtimeClass.simpleName
        if (simple.endsWith("_Impl")) {
            val superClass = runtimeClass.superclass
            if (
                superClass != null &&
                superClass != RoomDatabase::class.java &&
                RoomDatabase::class.java.isAssignableFrom(superClass)
            ) {
                return superClass
            }
        }
        return runtimeClass
    }

    internal fun resolveLibrary(dbClass: Class<*>, runtimeClass: Class<*>): String? =
        LibraryLookup.libraryForClass(dbClass.name) ?: LibraryLookup.libraryForClass(runtimeClass.name)

    internal fun resolveAutoName(database: RoomDatabase, dbClass: Class<*>): String {
        val className = simpleDatabaseClassName(dbClass)
        val openHelper: androidx.sqlite.db.SupportSQLiteOpenHelper? = try {
            database.openHelper
        } catch (e: VirtualMachineError) {
            throw e
        } catch (_: RuntimeException) {
            // Room 2.7+ setDriver(...) has no SupportSQLiteOpenHelper: register under class name (unsupported:driver).
            return className.take(MAX_STORAGE_NAME_CHARS)
        }
        if (openHelper == null) {
            return className.take(MAX_STORAGE_NAME_CHARS)
        }
        val rawName = try {
            openHelper.databaseName
        } catch (e: VirtualMachineError) {
            throw e
        } catch (_: RuntimeException) {
            null
        }
        if (rawName.isNullOrBlank()) {
            val suffix = " (in-memory)"
            return className.take(MAX_STORAGE_NAME_CHARS - suffix.length) + suffix
        }
        val fileName = rawName.substringAfterLast('/').substringAfterLast('\\').ifBlank { rawName }
        return fileName.take(MAX_STORAGE_NAME_CHARS)
    }

    private fun simpleDatabaseClassName(dbClass: Class<*>): String {
        val raw = dbClass.simpleName.ifEmpty {
            dbClass.name.substringAfterLast('.').substringAfterLast('$').ifEmpty { "RoomDatabase" }
        }
        return raw.removeSuffix("_Impl").ifEmpty { "RoomDatabase" }
    }
}
