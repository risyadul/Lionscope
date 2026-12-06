package io.github.risyadul.lionscope

import androidx.room.InvalidationTracker
import androidx.room.RoomDatabase
import androidx.sqlite.db.SupportSQLiteDatabase
import androidx.sqlite.db.SupportSQLiteOpenHelper
import io.github.risyadul.lionscope.hooks.RoomHooks
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Before
import org.junit.Test
import java.lang.ref.WeakReference
import java.util.concurrent.ConcurrentLinkedQueue
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/**
 * Unit tests for automatic Room database registration (`RoomHooks`, `RoomAutoRegister`, and
 * instance-keyed `DatabaseRegistry`) per ADR 0005 / issue #80.
 */
class RoomAutoRegisterTest {

    private class FakeOpenHelper(
        private val name: String?,
        private val onOpenDbAccess: () -> Unit = { throw AssertionError("RoomHooks.built must not open the database") },
    ) : SupportSQLiteOpenHelper {
        override val databaseName: String? get() = name
        override fun setWriteAheadLoggingEnabled(enabled: Boolean) {}
        override val writableDatabase: SupportSQLiteDatabase get() {
            onOpenDbAccess()
            throw UnsupportedOperationException()
        }
        override val readableDatabase: SupportSQLiteDatabase get() {
            onOpenDbAccess()
            throw UnsupportedOperationException()
        }
        override fun close() {}
    }

    private open class FakeRoomDatabase(
        private val helperProvider: () -> SupportSQLiteOpenHelper,
        var openState: Boolean = false,
        var isOpenCalls: Int = 0,
    ) : RoomDatabase() {
        override val openHelper: SupportSQLiteOpenHelper get() = helperProvider()
        override val isOpen: Boolean
            get() {
                isOpenCalls++
                return openState
            }
        override fun createInvalidationTracker(): InvalidationTracker = throw UnsupportedOperationException()
        override fun clearAllTables() {}
    }

    private open class ShopDatabase(helperProvider: () -> SupportSQLiteOpenHelper) : FakeRoomDatabase(helperProvider)
    private class ShopDatabase_Impl(helperProvider: () -> SupportSQLiteOpenHelper) : ShopDatabase(helperProvider)

    private open class DriverDatabase : FakeRoomDatabase({
        throw IllegalStateException("Cannot return a SupportSQLiteOpenHelper since no SupportSQLiteOpenHelper.Factory was configured with Room.")
    })
    private class DriverDatabase_Impl : DriverDatabase()

    private open class WorkDatabase(helperProvider: () -> SupportSQLiteOpenHelper) : FakeRoomDatabase(helperProvider)
    private class WorkDatabase_Impl(helperProvider: () -> SupportSQLiteOpenHelper) : WorkDatabase(helperProvider)

    @Before
    fun setUp() {
        DatabaseRegistry.shared.clear()
        RoomAutoRegister.resetForTest()
        LibraryLookup.resolverForTest = null
    }

    @After
    fun tearDown() {
        DatabaseRegistry.shared.clear()
        RoomAutoRegister.resetForTest()
        LibraryLookup.resolverForTest = null
    }

    private fun listJson(protocol16: Boolean): Map<*, *> {
        val inspector = StorageInspector(FakePrefsAccess(), DatabaseRegistry.shared, ManualCommits().runner)
        inspector.protocol16 = protocol16
        return TestJson.parse(inspector.list(1)) as Map<*, *>
    }

    @Test
    fun autoRegistersMultipleFileAndInMemoryDatabasesWithoutManualSetup() {
        val shop = ShopDatabase_Impl { FakeOpenHelper("shop.db") }
        val edge = ShopDatabase_Impl { FakeOpenHelper("edge.db") }
        val mem1 = ShopDatabase_Impl { FakeOpenHelper(null) }
        val mem2 = ShopDatabase_Impl { FakeOpenHelper(null) }
        val mem3 = ShopDatabase_Impl { FakeOpenHelper(null) }
        val dir1 = ShopDatabase_Impl { FakeOpenHelper("/data/user/0/com.example/files/a/cache.db") }
        val dir2 = ShopDatabase_Impl { FakeOpenHelper("/data/user/0/com.example/files/b/cache.db") }

        RoomHooks.built(shop)
        RoomHooks.built(edge)
        RoomHooks.built(mem1)
        RoomHooks.built(mem2)
        RoomHooks.built(mem3)
        RoomHooks.built(dir1)
        RoomHooks.built(dir2)

        // Hook must never call isOpen or open writable/readable DB on the caller's thread.
        assertEquals(0, shop.isOpenCalls)

        val listed = (listJson(protocol16 = true)["databases"] as List<*>).map { it as Map<*, *> }
        assertEquals(
            listOf(
                "shop.db",
                "edge.db",
                "ShopDatabase (in-memory)",
                "ShopDatabase (in-memory) #2",
                "ShopDatabase (in-memory) #3",
                "cache.db",
                "cache.db #2",
            ),
            listed.map { it["name"] },
        )
        assertTrue(listed.all { it["status"] == "ok" && it["auto"] == true && !it.containsKey("lib") })
    }

    @Test
    fun manualTrackDatabaseWinsOverAutomaticRegistrationInEitherOrder() {
        // 1. Hook runs first, then manual Lionscope.trackDatabase under another name: listed once, manual name wins.
        val db1 = ShopDatabase_Impl { FakeOpenHelper("shop.db") }
        RoomHooks.built(db1)
        assertNotNull(DatabaseRegistry.shared.get("shop.db"))
        assertEquals(true, DatabaseRegistry.shared.get("shop.db")!!.auto)

        Lionscope.trackDatabase("primary_shop", db1)
        assertNull(DatabaseRegistry.shared.get("shop.db"))
        val tracked1 = DatabaseRegistry.shared.get("primary_shop")
        assertNotNull(tracked1)
        assertEquals(false, tracked1!!.auto)
        assertEquals(1, DatabaseRegistry.shared.all().size)

        // 2. Manual call runs first, then hook runs for the same instance: hook skips, manual name stays.
        val db2 = ShopDatabase_Impl { FakeOpenHelper("edge.db") }
        Lionscope.trackDatabase("custom_edge", db2)
        RoomHooks.built(db2)
        assertNull(DatabaseRegistry.shared.get("edge.db"))
        val tracked2 = DatabaseRegistry.shared.get("custom_edge")
        assertNotNull(tracked2)
        assertEquals(false, tracked2!!.auto)
        assertEquals(2, DatabaseRegistry.shared.all().size)

        // 3. Re-registering the same name with a different instance replaces it.
        val db2Replacement = ShopDatabase_Impl { FakeOpenHelper("edge.db") }
        Lionscope.trackDatabase("custom_edge", db2Replacement)
        assertTrue(DatabaseRegistry.shared.get("custom_edge")!!.instance() === db2Replacement)
        assertEquals(2, DatabaseRegistry.shared.all().size)
    }

    @Test
    fun manualRenameOfAutoRegisteredInstanceSucceedsEvenWhenRegistryIsFull() {
        val dbs = ArrayList<RoomDatabase>()
        for (i in 1..32) {
            val db = ShopDatabase_Impl { FakeOpenHelper("db_$i.db") }
            dbs += db
            RoomHooks.built(db)
        }
        assertEquals(32, DatabaseRegistry.shared.all().size)
        assertEquals(0, DatabaseRegistry.shared.untracked())

        // Manually naming db_1 under a custom name replaces its auto entry without evicting anything or inflating untracked.
        Lionscope.trackDatabase("renamed_db_1", dbs[0])
        assertNull(DatabaseRegistry.shared.get("db_1.db"))
        assertNotNull(DatabaseRegistry.shared.get("renamed_db_1"))
        assertEquals(32, DatabaseRegistry.shared.all().size)
        assertEquals(0, DatabaseRegistry.shared.untracked())
    }

    @Test
    fun setDriverDatabaseRegistersUnderClassNameAsUnsupportedDriver() {
        val driverDb = DriverDatabase_Impl()
        val driverDb2 = DriverDatabase_Impl()
        RoomHooks.built(driverDb)
        RoomHooks.built(driverDb2)

        val listed = (listJson(protocol16 = true)["databases"] as List<*>).map { it as Map<*, *> }
        assertEquals(
            listOf(
                mapOf("name" to "DriverDatabase", "status" to "unsupported:driver", "auto" to true),
                mapOf("name" to "DriverDatabase #2", "status" to "unsupported:driver", "auto" to true),
            ),
            listed,
        )
    }

    @Test
    fun libraryDatabaseCarriesLibStatusOkAndEvictsLatestLibraryWhenAppDbArrives() {
        LibraryLookup.resolverForTest = { className ->
            if (className.contains("WorkDatabase")) "androidx.work:work-runtime" else null
        }

        val dbs = ArrayList<RoomDatabase>()
        // Fill all 32 slots with 20 library databases and 20 app databases (40 total).
        for (i in 1..20) {
            val libDb = WorkDatabase_Impl { FakeOpenHelper("androidx.work.workdb") }
            dbs += libDb
            RoomHooks.built(libDb)

            val appDb = ShopDatabase_Impl { FakeOpenHelper("shop_$i.db") }
            dbs += appDb
            RoomHooks.built(appDb)
        }

        assertEquals(32, DatabaseRegistry.shared.all().size)
        assertEquals(8, DatabaseRegistry.shared.untracked())

        // Protocol 16: 32 listed (all 20 app DBs first, then the earliest 12 library DBs), with lib, auto, and untracked: 8.
        val v16 = listJson(protocol16 = true)
        val v16Dbs = (v16["databases"] as List<*>).map { it as Map<*, *> }
        assertEquals(32, v16Dbs.size)
        assertEquals(8.0, v16["untracked"])
        assertEquals(20, v16Dbs.take(20).count { !it.containsKey("lib") && it["status"] == "ok" && it["auto"] == true })
        val survivingLibraries = v16Dbs.drop(20)
        assertEquals(12, survivingLibraries.count { it["lib"] == "androidx.work:work-runtime" && it["status"] == "ok" && it["auto"] == true })
        val expectedSurvivingNames = listOf("androidx.work.workdb") + (2..12).map { "androidx.work.workdb #$it" }
        assertEquals(expectedSurvivingNames, survivingLibraries.map { it["name"] })
        for (evictedIndex in 13..20) {
            assertNull(DatabaseRegistry.shared.get("androidx.work.workdb #$evictedIndex"))
        }

        // Protocol 15: 16 listed, app-first, no lib/auto/untracked.
        val v15 = listJson(protocol16 = false)
        val v15Dbs = (v15["databases"] as List<*>).map { it as Map<*, *> }
        assertEquals(16, v15Dbs.size)
        assertFalse(v15.containsKey("untracked"))
        assertTrue(v15Dbs.all { (it["name"] as String).startsWith("shop_") && !it.containsKey("lib") && !it.containsKey("auto") })
    }

    @Test
    fun hookContainsFailuresIgnoresNonRoomObjectsAndRethrowsVirtualMachineError() {
        RoomHooks.built(null)
        RoomHooks.built("not-a-room-database")
        assertTrue(DatabaseRegistry.shared.all().isEmpty())

        RoomAutoRegister.failureForTest = RuntimeException("simulated failure")
        val db = ShopDatabase_Impl { FakeOpenHelper("shop.db") }
        // Must not throw to caller.
        RoomHooks.built(db)
        RoomHooks.built(db)
        assertTrue(DatabaseRegistry.shared.all().isEmpty())

        RoomAutoRegister.failureForTest = OutOfMemoryError("fatal")
        try {
            RoomHooks.built(db)
            fail("VirtualMachineError must propagate")
        } catch (expected: OutOfMemoryError) {
            assertEquals("fatal", expected.message)
        }
    }

    @Test
    fun hookHoldsDatabaseWeaklyAndClosedDatabaseReportsUnsupportedClosed() {
        val db = ShopDatabase_Impl { FakeOpenHelper("ephemeral.db") }
        db.openState = true
        RoomHooks.built(db)
        val tracked = DatabaseRegistry.shared.get("ephemeral.db")!!
        assertEquals("ok", tracked.status())
        db.openState = false
        assertEquals("unsupported:closed", tracked.status())

        // WeakReference check: ensure registry does not strongly retain the RoomDatabase.
        var weak: WeakReference<RoomDatabase>? = null
        fun registerEphemeral() {
            val local = ShopDatabase_Impl { FakeOpenHelper("gc.db") }
            weak = WeakReference(local)
            RoomHooks.built(local)
        }
        registerEphemeral()
        assertNotNull(DatabaseRegistry.shared.get("gc.db"))
        for (i in 0 until 5) {
            if (weak?.get() == null) break
            System.gc()
            Thread.sleep(10)
        }
        if (weak?.get() == null) {
            assertEquals("unsupported:closed", DatabaseRegistry.shared.get("gc.db")!!.status())
        }
    }

    @Test
    fun rebuildingSameDatabaseMoreThan32TimesReusesNameAndNeverStarvesCap() {
        // 1. Closed rebuilds (all prior instances retained strongly so GC cannot run): reuses "app.db" every time.
        val retained = ArrayList<FakeRoomDatabase>()
        for (i in 1..40) {
            val db = ShopDatabase_Impl { FakeOpenHelper("app.db") }
            retained += db
            RoomHooks.built(db)
            if (i < 40) {
                db.openState = true
                assertEquals("ok", DatabaseRegistry.shared.get("app.db")!!.status())
                db.openState = false
                assertEquals("unsupported:closed", DatabaseRegistry.shared.get("app.db")!!.status())
            }
        }
        assertEquals(1, DatabaseRegistry.shared.all().size)
        assertEquals(0, DatabaseRegistry.shared.untracked())
        val finalClosedRebuild = DatabaseRegistry.shared.get("app.db")
        assertNotNull(finalClosedRebuild)
        assertEquals("ok", finalClosedRebuild!!.status())
        assertTrue(finalClosedRebuild.instance() === retained.last())

        // 2. Collected weak references (> 32 rebuilds): pruned before naming and cap checks, zero #N growth.
        val registry = DatabaseRegistry(max = 32)
        class ControllableAutoDb(
            private val token: Any = Any(),
            var collected: Boolean = false,
            var closed: Boolean = false,
            override val lib: String? = null,
        ) : TrackedDatabase {
            override val auto: Boolean = true
            override fun instance(): Any? = if (collected) null else token
            override fun isCollected(): Boolean = collected
            override fun isClosed(): Boolean = collected || closed
            override fun status(): String = if (collected || closed) "unsupported:closed" else "ok"
            override fun <T> inTransaction(block: (SqlConnection) -> T): T = throw UnsupportedOperationException()
        }

        var latest: ControllableAutoDb? = null
        for (i in 1..40) {
            latest?.collected = true
            val next = ControllableAutoDb()
            assertTrue(registry.registerAuto("app.db", next))
            latest = next
        }
        assertEquals(listOf("app.db"), registry.all().map { it.first })
        assertTrue(registry.get("app.db") === latest)
        assertEquals(0, registry.untracked())

        // 3. untrackedNames cleans up entries whose untracked weak instances were garbage-collected.
        DatabaseRegistry.shared.clear()
        val liveCap = (1..32).map { i ->
            ShopDatabase_Impl { FakeOpenHelper("live_$i.db") }.also { RoomHooks.built(it) }
        }
        assertEquals(32, liveCap.size)
        var weakOverflow: WeakReference<RoomDatabase>? = null
        fun buildEphemeralOverflow() {
            val overflow = ShopDatabase_Impl { FakeOpenHelper("overflow_ephemeral.db") }
            weakOverflow = WeakReference(overflow)
            RoomHooks.built(overflow)
        }
        buildEphemeralOverflow()
        assertEquals(1, DatabaseRegistry.shared.untracked())
        for (attempt in 0 until 20) {
            if (weakOverflow?.get() == null) break
            System.gc()
            Thread.sleep(10)
        }
        if (weakOverflow?.get() == null) {
            // Re-invoking registerAuto prunes the collected untracked entry and frees its name in untrackedNames.
            RoomHooks.built(liveCap[0])
            assertEquals(0, DatabaseRegistry.shared.untracked())
        }
    }

    @Test
    fun manualTrackDatabaseKeepsLibraryClassWritableAndNeverEvicted() {
        LibraryLookup.resolverForTest = { className ->
            if (className.contains("WorkDatabase")) "androidx.work:work-runtime" else null
        }

        // 1. Direct manual trackDatabase on a library-package class keeps lib = null.
        val manualOnly = WorkDatabase_Impl { FakeOpenHelper("work_manual.db") }
        Lionscope.trackDatabase("my_work.db", manualOnly)
        val trackedManual = DatabaseRegistry.shared.get("my_work.db")!!
        assertNull(trackedManual.lib)
        assertFalse(trackedManual.auto)

        // 2. Auto-registered library DB promoted by manual trackDatabase switches to lib = null and manual name.
        val autoThenManual = WorkDatabase_Impl { FakeOpenHelper("androidx.work.workdb") }
        RoomHooks.built(autoThenManual)
        assertEquals("androidx.work:work-runtime", DatabaseRegistry.shared.get("androidx.work.workdb")!!.lib)

        Lionscope.trackDatabase("promoted_work.db", autoThenManual)
        assertNull(DatabaseRegistry.shared.get("androidx.work.workdb"))
        val promoted = DatabaseRegistry.shared.get("promoted_work.db")!!
        assertNull(promoted.lib)
        assertFalse(promoted.auto)
        assertTrue(promoted.instance() === autoThenManual)

        // 3. Neither manual DB is evicted even when 32 app DBs arrive (only 30 fit; 2 overflow into untracked).
        val appDbs = (1..32).map { i ->
            ShopDatabase_Impl { FakeOpenHelper("app_$i.db") }.also { RoomHooks.built(it) }
        }
        assertEquals(32, appDbs.size)
        assertNotNull(DatabaseRegistry.shared.get("my_work.db"))
        assertNotNull(DatabaseRegistry.shared.get("promoted_work.db"))
        assertEquals(32, DatabaseRegistry.shared.all().size)
        assertEquals(2, DatabaseRegistry.shared.untracked())

        val listed = (listJson(protocol16 = true)["databases"] as List<*>).map { it as Map<*, *> }
        val byName = listed.associateBy { it["name"] }
        assertFalse((byName["my_work.db"] as Map<*, *>).containsKey("lib"))
        assertFalse((byName["promoted_work.db"] as Map<*, *>).containsKey("lib"))
    }

    @Test
    fun manualNameCollisionWithDifferentAutoInstanceShiftsAutoInstanceToNextSuffix() {
        val autoA = ShopDatabase_Impl { FakeOpenHelper("cache.db") }
        val manualB = ShopDatabase_Impl { FakeOpenHelper("other.db") }

        RoomHooks.built(autoA)
        Lionscope.trackDatabase("cache.db", manualB)

        val primary = DatabaseRegistry.shared.get("cache.db")
        val shifted = DatabaseRegistry.shared.get("cache.db #2")
        assertNotNull(primary)
        assertNotNull(shifted)
        assertTrue(primary!!.instance() === manualB)
        assertFalse(primary.auto)
        assertTrue(shifted!!.instance() === autoA)
        assertTrue(shifted.auto)
        assertEquals(2, DatabaseRegistry.shared.all().size)
        assertEquals(0, DatabaseRegistry.shared.untracked())

        // At full capacity (32 app DBs), a colliding manual DB takes the name and counts the displaced auto DB in untracked.
        DatabaseRegistry.shared.clear()
        val fullAuto = (1..32).map { i ->
            ShopDatabase_Impl { FakeOpenHelper("slot_$i.db") }.also { RoomHooks.built(it) }
        }
        val manualOverride = ShopDatabase_Impl { FakeOpenHelper("manual_override.db") }
        Lionscope.trackDatabase("slot_1.db", manualOverride)
        assertTrue(DatabaseRegistry.shared.get("slot_1.db")!!.instance() === manualOverride)
        assertFalse(DatabaseRegistry.shared.get("slot_1.db")!!.auto)
        assertEquals(32, DatabaseRegistry.shared.all().size)
        assertEquals(1, DatabaseRegistry.shared.untracked())
        assertEquals(32, fullAuto.size)
    }

    @Test
    fun concurrentBuildsProduceUniqueContiguousNamesWithinCap() {
        fun runConcurrent(threads: Int, perThread: Int, baseName: String) {
            DatabaseRegistry.shared.clear()
            val ready = CountDownLatch(threads)
            val start = CountDownLatch(1)
            val done = CountDownLatch(threads)
            val errors = ConcurrentLinkedQueue<Throwable>()
            val retained = ConcurrentLinkedQueue<RoomDatabase>()

            repeat(threads) {
                Thread {
                    val locals = (1..perThread).map { ShopDatabase_Impl { FakeOpenHelper(baseName) } }
                    retained.addAll(locals)
                    ready.countDown()
                    try {
                        assertTrue(start.await(5, TimeUnit.SECONDS))
                        locals.forEach { RoomHooks.built(it) }
                    } catch (t: Throwable) {
                        errors.add(t)
                    } finally {
                        done.countDown()
                    }
                }.start()
            }

            assertTrue(ready.await(5, TimeUnit.SECONDS))
            start.countDown()
            assertTrue(done.await(10, TimeUnit.SECONDS))
            assertTrue("Unexpected concurrency errors: $errors", errors.isEmpty())

            val total = threads * perThread
            val expectedTracked = minOf(total, MAX_STORAGE_DATABASES_V16)
            val all = DatabaseRegistry.shared.all()
            assertEquals(expectedTracked, all.size)
            assertEquals(total - expectedTracked, DatabaseRegistry.shared.untracked())
            val expectedNames = (listOf(baseName) + (2..expectedTracked).map { "$baseName #$it" }).toSet()
            assertEquals(expectedNames, all.map { it.first }.toSet())
            assertEquals(total, retained.size)
        }

        runConcurrent(threads = 16, perThread = 1, baseName = "concurrent.db")
        runConcurrent(threads = 16, perThread = 4, baseName = "shared.db")
    }

    @Test
    fun pruneCollectedDropsDistinctBaseCollectedEntriesBeforeCapCheck() {
        val registry = DatabaseRegistry(max = 32)
        class ControllableAutoDb(
            private val token: Any = Any(),
            var collected: Boolean = false,
            override val lib: String? = null,
        ) : TrackedDatabase {
            override val auto: Boolean = true
            override fun instance(): Any? = if (collected) null else token
            override fun isCollected(): Boolean = collected
            override fun isClosed(): Boolean = collected
            override fun status(): String = if (collected) "unsupported:closed" else "ok"
            override fun <T> inTransaction(block: (SqlConnection) -> T): T = throw UnsupportedOperationException()
        }

        val initial = (1..32).map { i ->
            ControllableAutoDb().also { assertTrue(registry.registerAuto("distinct_$i.db", it)) }
        }
        assertEquals(32, registry.all().size)
        assertEquals(0, registry.untracked())

        // Mark all 32 distinct-base auto entries as garbage-collected.
        initial.forEach { it.collected = true }

        // A brand-new database with a DIFFERENT base name must prune the collected entries instead of hitting the cap.
        val fresh = ControllableAutoDb()
        assertTrue(
            "Collected distinct-base auto entries must be pruned before cap check",
            registry.registerAuto("fresh_brand_new.db", fresh),
        )
        assertEquals(listOf("fresh_brand_new.db"), registry.all().map { it.first })
        assertTrue(registry.get("fresh_brand_new.db") === fresh)
        assertEquals(0, registry.untracked())
    }

    @Test
    fun hookNestedContainmentSwallowsLoggingFailuresAndRethrowsVirtualMachineError() {
        val db = ShopDatabase_Impl { FakeOpenHelper("shop.db") }
        RoomAutoRegister.failureForTest = RuntimeException("outer hook failure")

        // 1. RuntimeException from logHookFailure must not escape RoomHooks.built.
        RoomAutoRegister.logFailureForTest = RuntimeException("logger boom")
        RoomHooks.built(db)
        assertTrue(DatabaseRegistry.shared.all().isEmpty())

        // 2. Linkage/init error (e.g. ExceptionInInitializerError) from logHookFailure must not escape RoomHooks.built.
        RoomAutoRegister.logFailureForTest = ExceptionInInitializerError("clinit boom")
        RoomHooks.built(db)
        assertTrue(DatabaseRegistry.shared.all().isEmpty())

        // 3. VirtualMachineError from logHookFailure must still propagate.
        RoomAutoRegister.logFailureForTest = OutOfMemoryError("fatal logger oom")
        try {
            RoomHooks.built(db)
            fail("VirtualMachineError from logHookFailure must propagate")
        } catch (expected: OutOfMemoryError) {
            assertEquals("fatal logger oom", expected.message)
        }
    }
}
