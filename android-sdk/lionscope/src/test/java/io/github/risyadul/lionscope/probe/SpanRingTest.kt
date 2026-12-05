package io.github.risyadul.lionscope.probe

import io.github.risyadul.lionscope.SpanKind
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class SpanRingTest {

    @Test
    fun ringOverflowOverwritesOldestAndReportsDroppedCount() {
        val ring = SpanRing(capacity = 4, isMainThread = { true })
        for (i in 1..6) {
            ring.recordMethodSpan(methodId = i, startNs = i * 1_000_000L, durNs = 500_000L)
        }
        assertEquals(4, ring.size())
        assertEquals(2, ring.pendingDropped())

        val drained = ring.drain(maxCount = 10)
        assertEquals(2, drained.dropped)
        assertEquals(listOf("#3", "#4", "#5", "#6"), drained.spans.map { it.name })
        assertTrue(drained.spans.all { it.lib == null && it.threadId == null })
        assertEquals(0, ring.size())
        assertEquals(0, ring.pendingDropped())
    }

    @Test
    fun drainResolvesMethodLabelsAndLinksSameThreadNestedParents() {
        var onMain = true
        var tid = 0
        val ring = SpanRing(capacity = 16, isMainThread = { onMain }, currentTid = { tid })

        // Inner finishes before outer (realistic method exit order): B [10..20], A [5..25] on main thread.
        ring.recordMethodSpan(methodId = 200, startNs = 10_000_000L, durNs = 10_000_000L)
        ring.recordMethodSpan(methodId = 100, startNs = 5_000_000L, durNs = 20_000_000L)

        // Concurrent background span C [12..18] on tid 4120 must NOT be parented to A.
        onMain = false
        tid = 4120
        ring.recordMethodSpan(methodId = -300, startNs = 12_000_000L, durNs = 6_000_000L)

        val resolver = MethodLabelResolver { id ->
            when (id) {
                100 -> ResolvedMethod("com.example.shop.Outer.run()V", "com.example.shop")
                200 -> ResolvedMethod("com.example.shop.Inner.work()V", "com.example.shop")
                else -> null
            }
        }
        val drained = ring.drain(maxCount = 16, labelResolver = resolver)
        val byName = drained.spans.associateBy { it.name }

        val outer = checkNotNull(byName["com.example.shop.Outer.run()V"])
        val inner = checkNotNull(byName["com.example.shop.Inner.work()V"])
        val bg = checkNotNull(byName["#-300"])

        assertNull(outer.parent)
        assertEquals(outer.id, inner.parent)
        assertEquals("com.example.shop", outer.lib)
        assertNull(bg.parent)
        assertNull(bg.lib)
        assertEquals(4120, bg.threadId)
    }

    @Test
    fun semanticSpansChainParentsAndEmitTraceSectionsOnlyForNonPlatformKinds() {
        var nowNs = 10_000_000L
        val trace = FakeTraceBridge(enabled = true)
        val ring = SpanRing(capacity = 16, isMainThread = { true })
        val recorder = SemanticSpanRecorder(
            isRecording = { true },
            ringProvider = { ring },
            thresholdNs = { 1_000_000L },
            nanoTime = { nowNs },
            trace = trace,
            isStartupMode = { true },
        )

        // Outer Compose span (sectioned) -> inner DB span (platform traces database, so NOT sectioned).
        val compose = recorder.beginSpan(SpanKind.COMPOSE, "ProductList", lib = "com.example.shop")
        nowNs += 500_000L
        val db = recorder.beginSpan(SpanKind.DB, "SELECT * FROM items", lib = "androidx.room:room-runtime")
        nowNs += 2_000_000L
        recorder.endSpan(db)
        nowNs += 1_000_000L
        recorder.endSpan(compose)

        // Inflate span is also never sectioned.
        val inflate = recorder.beginSpan(SpanKind.INFLATE, "fragment_home")
        nowNs += 1_500_000L
        recorder.endSpan(inflate)

        // Async API span uses beginAsyncSection / endAsyncSection with span id as cookie.
        val api = recorder.beginSpan(SpanKind.API, "GET /items", lib = "com.squareup.okhttp3:okhttp", async = true, httpRef = 7)
        nowNs += 5_000_000L
        recorder.endSpan(api)

        // Short span below 1 ms threshold still closes its Trace section without emitting an SDK span.
        val fastTask = recorder.beginSpan(SpanKind.TASK, "fast_work")
        nowNs += 100_000L
        recorder.endSpan(fastTask)

        val drained = ring.drain(maxCount = 16)
        assertEquals(4, drained.spans.size)
        val byName = drained.spans.associateBy { it.name }

        val composeSpan = checkNotNull(byName["ProductList"])
        val dbSpan = checkNotNull(byName["SELECT * FROM items"])
        val inflateSpan = checkNotNull(byName["fragment_home"])
        val apiSpan = checkNotNull(byName["GET /items"])

        assertTrue(composeSpan.sectioned)
        assertTrue(composeSpan.startup)
        assertNull(composeSpan.parent)

        assertFalse(dbSpan.sectioned)
        assertEquals(composeSpan.id, dbSpan.parent)

        assertFalse(inflateSpan.sectioned)
        assertNull(inflateSpan.parent)

        assertTrue(apiSpan.sectioned)
        assertEquals(7, apiSpan.ref?.http)
        assertNull(apiSpan.parent)

        assertEquals(
            listOf(
                "begin:ProductList",
                "end",
                "beginAsync:GET /items:${apiSpan.id}",
                "endAsync:GET /items:${apiSpan.id}",
                "begin:fast_work",
                "end",
            ),
            trace.events,
        )
    }

    private class FakeTraceBridge(var enabled: Boolean) : TraceBridge {
        val events = ArrayList<String>()
        override fun isEnabled(): Boolean = enabled
        override fun beginSection(name: String) {
            events += "begin:$name"
        }
        override fun endSection() {
            events += "end"
        }
        override fun beginAsyncSection(name: String, cookie: Int) {
            events += "beginAsync:$name:$cookie"
        }
        override fun endAsyncSection(name: String, cookie: Int) {
            events += "endAsync:$name:$cookie"
        }
    }
}
