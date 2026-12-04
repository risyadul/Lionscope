package io.github.risyadul.lionscope

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.util.concurrent.Executor

/**
 * Protocol 16 fixture, encoder bounds, and version-negotiation tests on the Kotlin SDK side.
 */
class Protocol16Test {

    @Test
    fun storageV16GoldenFixtureIsReproducedByteForByte() {
        val prefs = FakePrefsAccess(linkedMapOf("app_settings" to FakePrefs()))
        val appDb = JdbcDatabase()
        val workDb = JdbcDatabase(lib = "androidx.work:work-runtime", auto = true)
        workDb.exec("CREATE TABLE WorkSpec (id TEXT PRIMARY KEY NOT NULL, state INTEGER NOT NULL)")
        val reg = DatabaseRegistry(max = 2)
        reg.register("app.db", appDb)
        reg.register("androidx.work.workdb", workDb)
        // Simulate 8 additional library databases that did not fit the registry cap.
        for (i in 1..8) reg.register("overflow_$i.db", workDb)

        try {
            val inspector = StorageInspector(prefs, reg, ManualCommits(nanoTime = { 0L }).runner, DbInspector(nanoTime = { 0L }))
            inspector.protocol16 = true
            val v16List = inspector.list(501)
            val v16Schema = inspector.read(GatewayMessage.StorageRead(502, "db", "androidx.work.workdb", null, null, null))
            inspector.protocol16 = false
            val v15Schema = inspector.read(GatewayMessage.StorageRead(503, "db", "androidx.work.workdb", null, null, null))

            val actual = listOf(v16List, v16Schema, v15Schema).joinToString("") { "$it\n" }
            val dir = System.getProperty("lionscope.fixtures") ?: "../../protocol/fixtures"
            assertEquals(File(dir, "storage-v16-results.ndjson").readText(Charsets.UTF_8), actual)
        } finally {
            appDb.close()
            workDb.close()
        }
    }

    @Test
    fun helloAnchorIsWrittenAtV16AndOmittedBelow() {
        val anchor = ClockAnchor(monoNs = 9_007_199_254_740_993_123L, wallMs = 1_792_516_397_000L)
        val v16 = TestJson.parse(
            DeviceMessages.hello("com.example.shop", "com.example.shop", 1, 36, 1_792_516_397_000L, 120.0, DEVICE_PROTOCOL_V16, anchor = anchor),
        ) as Map<*, *>
        assertEquals(mapOf("monoNs" to "9007199254740993123", "wallMs" to 1_792_516_397_000.0), v16["anchor"])

        val v15 = TestJson.parse(
            DeviceMessages.hello("com.example.shop", "com.example.shop", 1, 36, 1_792_516_397_000L, 120.0, DEVICE_PROTOCOL_V15, anchor = anchor),
        ) as Map<*, *>
        assertFalse(v15.containsKey("anchor"))
    }

    @Test
    fun heartbeatAnchorAndScreenVisitMonoNsAreGatedOnV16() {
        val anchor = ClockAnchor(monoNs = 1_047_000_000_000L, wallMs = 1_792_516_402_000L)
        val hbV16 = TestJson.parse(DeviceMessages.heartbeat(1_792_516_402_000L, 0, anchor, DEVICE_PROTOCOL_V16)) as Map<*, *>
        assertEquals(mapOf("monoNs" to "1047000000000", "wallMs" to 1_792_516_402_000.0), hbV16["anchor"])

        val hbV15 = TestJson.parse(DeviceMessages.heartbeat(1_792_516_402_000L, 0, anchor, DEVICE_PROTOCOL_V15)) as Map<*, *>
        assertFalse(hbV15.containsKey("anchor"))
        val hbNull = TestJson.parse(DeviceMessages.heartbeat(1_792_516_402_000L, 0, anchor, null)) as Map<*, *>
        assertFalse(hbNull.containsKey("anchor"))

        val screen = ScreenRef("catalog", "com.example.shop.CatalogFragment", ScreenKind.FRAGMENT)
        val scV16 = TestJson.parse(DeviceMessages.screen(1_792_516_397_100L, screen, DEVICE_PROTOCOL_V16, visit = 3, monoNs = 9_007_199_254_740_993_123L)) as Map<*, *>
        assertEquals(3.0, scV16["visit"])
        assertEquals("9007199254740993123", scV16["monoNs"])

        val scV15 = TestJson.parse(DeviceMessages.screen(1_792_516_397_100L, screen, DEVICE_PROTOCOL_V15, visit = 3, monoNs = 9_007_199_254_740_993_123L)) as Map<*, *>
        assertFalse(scV15.containsKey("visit"))
        assertFalse(scV15.containsKey("monoNs"))

        val scNull = TestJson.parse(DeviceMessages.screen(1_792_516_397_100L, screen, null, visit = 3, monoNs = 9_007_199_254_740_993_123L)) as Map<*, *>
        assertFalse(scNull.containsKey("visit"))
        assertFalse(scNull.containsKey("monoNs"))
    }

    @Test
    fun httpRequestLibAndStartupAreGatedOnV16() {
        val v16 = TestJson.parse(
            checkNotNull(
                HttpMessages.httpRequest(
                    id = 1,
                    ts = 1_792_516_397_050L,
                    method = "GET",
                    url = "https://api.example.test/config",
                    headers = emptyList(),
                    body = null,
                    mockId = null,
                    dropped = 0,
                    originalValues = true,
                    lib = "com.squareup.okhttp3:okhttp\n",
                    startup = true,
                    protocol16 = true,
                ),
            ),
        ) as Map<*, *>
        assertEquals("com.squareup.okhttp3:okhttp", v16["lib"])
        assertEquals(true, v16["startup"])

        val v15 = TestJson.parse(
            checkNotNull(
                HttpMessages.httpRequest(
                    id = 1,
                    ts = 1_792_516_397_050L,
                    method = "GET",
                    url = "https://api.example.test/config",
                    headers = emptyList(),
                    body = null,
                    mockId = null,
                    dropped = 0,
                    originalValues = true,
                    lib = "com.squareup.okhttp3:okhttp",
                    startup = true,
                    protocol16 = false,
                ),
            ),
        ) as Map<*, *>
        assertFalse(v15.containsKey("lib"))
        assertFalse(v15.containsKey("startup"))
    }

    @Test
    fun spansAndMethodStatsEnforceLineCapsBoundsAndDecimalNanoseconds() {
        val bigNs = 9_223_372_036_854_775_807L // Long.MAX_VALUE
        val manySpans = List(MAX_SPANS_PER_BATCH + 10) { i ->
            SdkSpan(
                id = i + 1,
                kind = SpanKind.METHOD,
                name = "com.example.shop.Work.step$i\t" + "x".repeat(300),
                threadId = if (i % 2 == 0) null else 1000 + i,
                startNs = bigNs,
                durNs = 5_000_000L,
                lib = "com.example.lib:core\u200E",
            )
        }
        val spansLine = DeviceMessages.spans(ClockAnchor(bigNs, 1_792_516_397_500L), seq = 2, dropped = 3, spans = manySpans)
        assertTrue(utf8Bytes(spansLine) <= MAX_DEVICE_LINE_BYTES)
        val spansJson = TestJson.parse(spansLine) as Map<*, *>
        val sentSpans = spansJson["spans"] as List<*>
        assertTrue(sentSpans.size in 1..MAX_SPANS_PER_BATCH)
        assertEquals((3 + (manySpans.size - sentSpans.size)).toDouble(), spansJson["dropped"])
        val first = sentSpans.first() as Map<*, *>
        assertEquals(MAX_SPAN_NAME_CHARS, (first["name"] as String).length)
        assertEquals("com.example.lib:core", first["lib"])
        assertEquals("main", first["thread"])
        assertEquals("9223372036854775807", first["startNs"])

        val manyRows = List(MAX_METHOD_STATS_ROWS + 25) { i ->
            MethodStatsRow(
                lib = "com.example.lib:mod$i",
                method = "com.example.lib.M$i." + "f".repeat(300),
                count = 10L + i,
                totalNs = bigNs,
                maxNs = 1_000_000L,
            )
        }
        val statsLine = DeviceMessages.methodStats(
            visit = 4,
            truncated = false,
            rows = manyRows,
            calls = 50_000L,
            probeNsPerCall = 4.6,
            untracked = 12L,
            maxLineBytes = 4096,
        )
        assertTrue(utf8Bytes(statsLine) <= 4096)
        val statsJson = TestJson.parse(statsLine) as Map<*, *>
        assertEquals(true, statsJson["truncated"])
        assertEquals(50_000.0, statsJson["calls"])
        assertEquals(4.6, statsJson["probeNsPerCall"])
        assertEquals(12.0, statsJson["untracked"])
        val firstRow = (statsJson["rows"] as List<*>).first() as Map<*, *>
        assertEquals(MAX_METHOD_NAME_CHARS, (firstRow["method"] as String).length)
        assertEquals("9223372036854775807", firstRow["totalNs"])
    }

    @Test
    fun v16StorageNegotiatesDatabaseCapLibraryLabelsAndReadOnlyReason() {
        val link = FakeLink()
        val tasks = ArrayList<Runnable>()
        val worker = Executor { tasks += it }
        val prefs = FakePrefsAccess()
        val reg = DatabaseRegistry(max = MAX_STORAGE_DATABASES_V16)
        val dbs = ArrayList<JdbcDatabase>()

        try {
            // Register 40 databases (20 app + 20 library interleaved): 32 fit the registry, 8 are untracked.
            // The first 32 contain 16 app + 16 library databases.
            for (i in 1..20) {
                val libDb = JdbcDatabase(lib = "com.example.sdk:lib$i", auto = true)
                libDb.exec("CREATE TABLE WorkSpec (id INTEGER PRIMARY KEY, label TEXT)", "INSERT INTO WorkSpec VALUES (1, 'a')")
                dbs += libDb
                reg.register("lib_$i.db", libDb)

                val appDb = JdbcDatabase()
                appDb.exec("CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT)")
                dbs += appDb
                reg.register("app_$i.db", appDb)
            }
            assertEquals(32, reg.all().size)
            assertEquals(8, reg.untracked())

            val inspector = StorageInspector(prefs, reg, ManualCommits(nanoTime = { 0L }).runner, DbInspector(nanoTime = { 0L }))
            StorageRequests(link, inspector, worker)

            // 1. Negotiated at protocol 15: at most 16 databases, app-first, no lib/auto/untracked,
            //    and library tables report readOnly = "unsupported:library" and refuse writes with "unsupported:library".
            link.welcome(true, DEVICE_PROTOCOL_V15)
            link.config(SdkOptions.DEFAULT.copy(storageConsent = StorageConsent.READ_WRITE))
            link.storage(GatewayMessage.StorageList(10))
            link.storage(GatewayMessage.StorageRead(11, "db", "lib_1.db", null, null, null))
            link.storage(GatewayMessage.StorageRead(12, "db", "lib_1.db", null, null, """[{"table":"WorkSpec"}]"""))
            link.storage(GatewayMessage.StorageQuery(13, "00000000-0000-4000-8000-000000000013", "lib_1.db", "UPDATE WorkSpec SET label = 'b' WHERE id = 1", 50, 0))
            link.storage(
                GatewayMessage.StorageWrite(
                    14, "00000000-0000-4000-8000-000000000014", "db", "lib_1.db", "update",
                    null, "WorkSpec", "label", """[{"t":"integer","v":"1"}]""",
                    """{"t":"string","v":"a"}""", """{"t":"string","v":"b"}""", null,
                ),
            )
            while (tasks.isNotEmpty()) tasks.removeAt(0).run()

            val v15List = TestJson.parse(link.v11Lines[0]) as Map<*, *>
            val v15Dbs = (v15List["databases"] as List<*>).map { it as Map<*, *> }
            assertEquals(MAX_STORAGE_DATABASES, v15Dbs.size)
            assertFalse(v15List.containsKey("untracked"))
            assertTrue("app databases must come first", v15Dbs.all { (it["name"] as String).startsWith("app_") })
            assertTrue(v15Dbs.none { it.containsKey("lib") || it.containsKey("auto") })

            val v15Schema = TestJson.parse(link.v11Lines[1]) as Map<*, *>
            assertEquals("ok", v15Schema["code"])
            val v15Table = (v15Schema["tables"] as List<*>).single() as Map<*, *>
            assertEquals("unsupported:library", v15Table["readOnly"])

            val v15Page = ((TestJson.parse(link.v11Lines[2]) as Map<*, *>)["pages"] as List<*>).single() as Map<*, *>
            assertEquals("unsupported:library", v15Page["readOnly"])
            assertNull(((v15Page["rows"] as List<*>).single() as Map<*, *>)["digest"])

            val v15SqlWrite = TestJson.parse(link.v11Lines[3]) as Map<*, *>
            assertEquals("unsupported:library", v15SqlWrite["code"])

            val v15RowWrite = TestJson.parse(link.v11Lines[4]) as Map<*, *>
            assertEquals("unsupported:library", v15RowWrite["code"])

            // 2. Negotiated at protocol 16: all 32 databases (app-first), library metadata, untracked = 8,
            //    library tables report readOnly = "library", SELECT works, writes refused with read_only:library.
            link.v11Lines.clear()
            link.welcome(true, DEVICE_PROTOCOL_V16)
            link.config(SdkOptions.DEFAULT.copy(storageConsent = StorageConsent.READ_WRITE))
            link.storage(GatewayMessage.StorageList(20))
            link.storage(GatewayMessage.StorageRead(21, "db", "lib_1.db", null, null, null))
            link.storage(GatewayMessage.StorageRead(22, "db", "lib_1.db", null, null, """[{"table":"WorkSpec"}]"""))
            link.storage(GatewayMessage.StorageQuery(23, "00000000-0000-4000-8000-000000000023", "lib_1.db", "SELECT label FROM WorkSpec", 50, 0))
            link.storage(GatewayMessage.StorageQuery(24, "00000000-0000-4000-8000-000000000024", "lib_1.db", "UPDATE WorkSpec SET label = 'b' WHERE id = 1", 50, 0))
            link.storage(
                GatewayMessage.StorageWrite(
                    25, "00000000-0000-4000-8000-000000000025", "db", "lib_1.db", "update",
                    null, "WorkSpec", "label", """[{"t":"integer","v":"1"}]""",
                    """{"t":"string","v":"a"}""", """{"t":"string","v":"b"}""", null,
                ),
            )
            while (tasks.isNotEmpty()) tasks.removeAt(0).run()

            val v16List = TestJson.parse(link.v11Lines[0]) as Map<*, *>
            val v16Dbs = (v16List["databases"] as List<*>).map { it as Map<*, *> }
            assertEquals(MAX_STORAGE_DATABASES_V16, v16Dbs.size)
            assertEquals(8.0, v16List["untracked"])
            assertTrue(v16Dbs.take(20).all { (it["name"] as String).startsWith("app_") && !it.containsKey("lib") })
            assertTrue(v16Dbs.drop(20).all { (it["name"] as String).startsWith("lib_") && it["lib"] is String && it["auto"] == true })

            val v16Schema = TestJson.parse(link.v11Lines[1]) as Map<*, *>
            assertEquals("library", ((v16Schema["tables"] as List<*>).single() as Map<*, *>)["readOnly"])

            val v16Page = ((TestJson.parse(link.v11Lines[2]) as Map<*, *>)["pages"] as List<*>).single() as Map<*, *>
            assertEquals("library", v16Page["readOnly"])

            val v16Select = TestJson.parse(link.v11Lines[3]) as Map<*, *>
            assertEquals("ok", v16Select["code"])

            val v16SqlWrite = TestJson.parse(link.v11Lines[4]) as Map<*, *>
            assertEquals("read_only:library", v16SqlWrite["code"])

            val v16RowWrite = TestJson.parse(link.v11Lines[5]) as Map<*, *>
            assertEquals("read_only:library", v16RowWrite["code"])
        } finally {
            dbs.forEach { it.close() }
        }
    }

    @Test
    fun v16MessagesNeedProtocol16AndLinkProof() {
        val item = DeviceLink.V2Item(64, DEVICE_PROTOCOL_V16) {
            DeviceMessages.methodStats(1, false, emptyList())
        }
        assertNull(DeviceLink.encode(item, DEVICE_PROTOCOL_V15, networkAuthenticated = true))
        var withheld = 0
        assertNull(DeviceLink.encode(item, DEVICE_PROTOCOL_V16, networkAuthenticated = false) { withheld++ })
        assertEquals(1, withheld)
        val encoded = DeviceLink.encode(item, DEVICE_PROTOCOL_V16, networkAuthenticated = true)
        assertTrue(encoded != null && encoded.startsWith("""{"type":"methodStats""""))
    }

    @Test
    fun sharedRegistryHoldsThirtyTwoOnV16AndCapsAtSixteenBelow() {
        val db = JdbcDatabase()
        DatabaseRegistry.shared.clear()
        try {
            for (i in 1..35) DatabaseRegistry.shared.register("app_$i.db", db)
            assertEquals(MAX_STORAGE_DATABASES_V16, DatabaseRegistry.shared.all().size)
            assertEquals(3, DatabaseRegistry.shared.untracked())

            val link = FakeLink()
            val tasks = ArrayList<Runnable>()
            val inspector = StorageInspector(FakePrefsAccess(), DatabaseRegistry.shared, ManualCommits(nanoTime = { 0L }).runner)
            StorageRequests(link, inspector, Executor { tasks += it })

            link.welcome(true, DEVICE_PROTOCOL_V16)
            link.config(SdkOptions.DEFAULT.copy(storageConsent = StorageConsent.READ))
            link.storage(GatewayMessage.StorageList(1))
            while (tasks.isNotEmpty()) tasks.removeAt(0).run()
            val v16 = TestJson.parse(link.v11Lines.single()) as Map<*, *>
            assertEquals(32, (v16["databases"] as List<*>).size)
            assertEquals(3.0, v16["untracked"])

            link.v11Lines.clear()
            link.welcome(true, DEVICE_PROTOCOL_V15)
            link.config(SdkOptions.DEFAULT.copy(storageConsent = StorageConsent.READ))
            link.storage(GatewayMessage.StorageList(2))
            while (tasks.isNotEmpty()) tasks.removeAt(0).run()
            val v15 = TestJson.parse(link.v11Lines.single()) as Map<*, *>
            assertEquals(16, (v15["databases"] as List<*>).size)
            assertFalse(v15.containsKey("untracked"))
        } finally {
            DatabaseRegistry.shared.clear()
            db.close()
        }
    }

    @Test
    fun untrackedCountsDistinctMissingDatabasesAndAppEvictsLatestLibrary() {
        val appDb = JdbcDatabase()
        val libDb = JdbcDatabase(lib = "com.example.sdk:lib", auto = true)
        try {
            val reg = DatabaseRegistry(max = 2)
            assertTrue(reg.register("lib_1.db", libDb))
            assertTrue(reg.register("lib_2.db", libDb))

            // Repeat rejected calls with the same name count once, not once per call.
            for (i in 1..50) assertFalse(reg.register("cache.db", libDb))
            assertEquals(1, reg.untracked())
            assertFalse(reg.register("other.db", libDb))
            assertEquals(2, reg.untracked())

            // Re-registering an already tracked name never inflates untracked.
            assertTrue(reg.register("lib_1.db", libDb))
            assertEquals(2, reg.untracked())

            // A new app database evicts the most recently registered library database (lib_2.db) and counts it once.
            assertTrue(reg.register("app_1.db", appDb))
            assertEquals(listOf("lib_1.db", "app_1.db"), reg.all().map { it.first })
            assertEquals(3, reg.untracked())
            // Calling again for the evicted library name does not double-count it.
            assertFalse(reg.register("lib_2.db", libDb))
            assertEquals(3, reg.untracked())
        } finally {
            appDb.close()
            libDb.close()
        }
    }

    @Test
    fun methodStatsClampsCountersToJsonSafeInteger() {
        val line = DeviceMessages.methodStats(
            visit = 1,
            truncated = false,
            rows = listOf(MethodStatsRow("com.example.shop", "Hot.loop", count = Long.MAX_VALUE, totalNs = 100L, maxNs = 50L)),
            calls = Long.MAX_VALUE,
            probeNsPerCall = 4.5,
            untracked = Long.MAX_VALUE,
        )
        assertTrue(line, line.contains("\"count\":9007199254740991"))
        assertTrue(line, line.contains("\"calls\":9007199254740991"))
        assertTrue(line, line.contains("\"untracked\":9007199254740991"))
    }
}
