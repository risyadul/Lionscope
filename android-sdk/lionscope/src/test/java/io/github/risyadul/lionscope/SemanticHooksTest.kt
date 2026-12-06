package io.github.risyadul.lionscope

import android.app.Activity
import android.content.Context
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.ColorFilter
import android.graphics.PixelFormat
import android.graphics.drawable.Drawable
import android.view.LayoutInflater
import android.view.View
import android.view.ViewGroup
import androidx.room.InvalidationTracker
import androidx.room.RoomDatabase
import androidx.sqlite.db.SimpleSQLiteQuery
import androidx.sqlite.db.SupportSQLiteDatabase
import androidx.sqlite.db.SupportSQLiteOpenHelper
import androidx.sqlite.db.SupportSQLiteQuery
import androidx.sqlite.db.SupportSQLiteStatement
import coil.EventListener as Coil2EventListener
import coil.decode.DataSource as Coil2DataSource
import coil.request.ErrorResult as Coil2ErrorResult
import coil.request.ImageRequest as Coil2ImageRequest
import coil.request.SuccessResult as Coil2SuccessResult
import coil.size.Dimension as Coil2Dimension
import coil.size.Size as Coil2Size
import coil3.EventListener as Coil3EventListener
import coil3.Image as Coil3Image
import coil3.decode.DataSource as Coil3DataSource
import coil3.request.ErrorResult as Coil3ErrorResult
import coil3.request.ImageRequest as Coil3ImageRequest
import coil3.request.SuccessResult as Coil3SuccessResult
import coil3.size.Dimension as Coil3Dimension
import coil3.size.Size as Coil3Size
import com.bumptech.glide.GlideBuilder
import com.bumptech.glide.load.DataSource as GlideDataSource
import com.bumptech.glide.load.engine.GlideException
import com.bumptech.glide.request.Request as GlideRequest
import com.bumptech.glide.request.RequestListener
import com.bumptech.glide.request.target.Target
import android.database.Cursor
import io.github.risyadul.lionscope.hooks.ImageHooks
import io.github.risyadul.lionscope.hooks.InflateHooks
import io.github.risyadul.lionscope.hooks.SqliteHooks
import io.github.risyadul.lionscope.probe.RecorderConfig
import io.github.risyadul.lionscope.probe.SemanticSpanRecorder
import io.github.risyadul.lionscope.probe.SpanRing
import io.github.risyadul.lionscope.probe.TraceBridge
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.xmlpull.v1.XmlPullParser
import java.io.File
import java.lang.reflect.Proxy
import java.nio.file.Files
import java.util.concurrent.Callable
import java.util.concurrent.atomic.AtomicLong

class SemanticHooksTest {

    private val clock = AtomicLong(1_000_000_000L)
    private var recording = true
    private var onMainThread = true
    private var currentTid = 101
    private var startupMode = false
    private var visitId = 7
    private var sessionGeneration = 1
    private var recordingEpoch = 1
    private lateinit var trace: FakeTraceBridge
    private lateinit var ring: SpanRing
    private lateinit var recorder: SemanticSpanRecorder

    @Before
    fun setUp() {
        clock.set(1_000_000_000L)
        recording = true
        onMainThread = true
        currentTid = 101
        startupMode = false
        visitId = 7
        sessionGeneration = 1
        recordingEpoch = 1
        trace = FakeTraceBridge(enabled = true)
        ring = SpanRing(
            capacity = 64,
            isMainThread = { onMainThread },
            currentTid = { currentTid },
            isStartupMode = { startupMode },
        )
        recorder = SemanticSpanRecorder(
            isRecording = { recording },
            ringProvider = { ring },
            thresholdNs = { RecorderConfig.DEFAULT_SEMANTIC_THRESHOLD_NS },
            nanoTime = clock::get,
            trace = trace,
            isStartupMode = { startupMode },
            currentVisitId = { visitId },
            currentSessionGeneration = { sessionGeneration },
            currentRecordingEpoch = { recordingEpoch },
        )
        SemanticHookSupport.recorderOverride = recorder
        SemanticHookSupport.nanoTimeOverride = clock::get
        LibraryLookup.resolverForTest = null
        SqliteSpanTracker.clearForTesting()
        InflateSpanTracker.clearForTesting()
        GlideImageTracker.clearForTesting()
        Coil2ImageTracker.clearForTesting()
        Coil3ImageTracker.clearForTesting()
    }

    @After
    fun tearDown() {
        SemanticHookSupport.resetForTesting()
        LibraryLookup.resolverForTest = null
        SqliteSpanTracker.clearForTesting()
        InflateSpanTracker.clearForTesting()
        GlideImageTracker.clearForTesting()
        Coil2ImageTracker.clearForTesting()
        Coil3ImageTracker.clearForTesting()
    }

    // -----------------------------------------------------------------------
    // SupportSQLite semantic hooks
    // -----------------------------------------------------------------------

    @Test
    fun sqliteHooksRecordQueryExecInsertAndCompiledStatementsWithoutTraceSections() {
        val db = Any()
        val queryToken = SqliteHooks.beginQuery(db, SimpleSQLiteQuery("SELECT   * \n FROM items WHERE id = ?"))
        assertNotNull(queryToken)
        clock.addAndGet(2_500_000L)
        SqliteHooks.end(queryToken)

        val execToken = SqliteHooks.beginSql(db, "UPDATE users SET token=secret123 WHERE url='https://api.example.com/u?api_key=abc'")
        clock.addAndGet(3_000_000L)
        SqliteHooks.end(execToken)

        val insertToken = SqliteHooks.beginInsert(db, "orders")
        clock.addAndGet(1_500_000L)
        SqliteHooks.end(insertToken)

        val compiledStmt = Any()
        SqliteHooks.onCompileStatement("DELETE FROM items WHERE id = ?", compiledStmt)
        val stmtToken = SqliteHooks.beginStatement(compiledStmt)
        clock.addAndGet(4_000_000L)
        SqliteHooks.end(stmtToken)

        // Fallback to AOSP SQLiteProgram.toString() when statement was created outside compileStatement().
        val unmappedStmt = object {
            override fun toString(): String = "SQLiteProgram: SELECT count(*) FROM items"
        }
        val unmappedToken = SqliteHooks.beginStatement(unmappedStmt)
        clock.addAndGet(2_000_000L)
        SqliteHooks.end(unmappedToken)

        // Below-threshold (< 1 ms) statement is discarded.
        val fastToken = SqliteHooks.beginSql(db, "SELECT 1")
        clock.addAndGet(500_000L)
        SqliteHooks.end(fastToken)

        val spans = ring.drain(32).spans
        assertEquals(5, spans.size)
        assertEquals(SpanKind.DB, spans[0].kind)
        assertEquals("SELECT * FROM items WHERE id = ?", spans[0].name)
        assertEquals(2_500_000L, spans[0].durNs)
        assertFalse("DB spans must never emit Trace sections", spans[0].sectioned)

        assertTrue(spans[1].name.contains("token=$HTTP_REDACTED"))
        assertTrue(spans[1].name.contains("WHERE url=?"))
        assertFalse(spans[1].name.contains("secret123"))
        assertFalse(spans[1].name.contains("api.example.com"))
        assertFalse(spans[1].name.contains("abc"))

        assertEquals("INSERT INTO orders", spans[2].name)
        assertEquals("DELETE FROM items WHERE id = ?", spans[3].name)
        assertEquals("SELECT count(*) FROM items", spans[4].name)
        assertTrue("DB spans must not touch TraceBridge", trace.events.isEmpty())
    }

    @Test
    fun sqliteHooksTruncateLongStatementsAndAttributeLibraryCallers() {
        val longSql = "SELECT " + "col_a, ".repeat(100) + "id FROM items"
        val formatted = SqliteSpanTracker.formatSqlName(longSql)
        assertEquals(MAX_SPAN_NAME_CHARS, formatted.length)
        assertTrue(formatted.endsWith("\u2026"))

        LibraryLookup.resolverForTest = { cls ->
            when {
                cls.startsWith("androidx.work.") -> "androidx.work:work-runtime"
                cls.startsWith("androidx.room.") -> "androidx.room:room-runtime"
                else -> null
            }
        }
        val workFrames = arrayOf(
            StackTraceElement("io.github.risyadul.lionscope.hooks.SqliteHooks", "beginQuery", null, -1),
            StackTraceElement("androidx.sqlite.db.framework.FrameworkSQLiteDatabase", "query", null, -1),
            StackTraceElement("androidx.room.RoomDatabase", "query", null, -1),
            StackTraceElement("androidx.work.impl.model.WorkSpecDao_Impl", "getWorkSpec", null, -1),
        )
        assertEquals("androidx.work:work-runtime", SqliteSpanTracker.resolveCallerLibraryFromFrames(workFrames))

        val appFrames = arrayOf(
            StackTraceElement("io.github.risyadul.lionscope.hooks.SqliteHooks", "beginQuery", null, -1),
            StackTraceElement("androidx.sqlite.db.framework.FrameworkSQLiteDatabase", "query", null, -1),
            StackTraceElement("com.example.shop.ItemDao_Impl", "all", null, -1),
        )
        assertNull(SqliteSpanTracker.resolveCallerLibraryFromFrames(appFrames))
    }

    @Test
    fun sqliteHooksContainInternalFailuresAndSkipWhenOff() {
        recording = false
        assertNull(SqliteHooks.beginSql(Any(), "SELECT 1"))

        recording = true
        SqliteSpanTracker.failureForTest = IllegalStateException("boom")
        assertNull(SqliteHooks.beginQuery(Any(), Any()))
        assertNull(SqliteHooks.beginSql(Any(), "SELECT 1"))
        assertNull(SqliteHooks.beginInsert(Any(), "items"))
        assertNull(SqliteHooks.beginStatement(Any()))
        SqliteHooks.onCompileStatement("SELECT 1", Any())
        SqliteHooks.end(Any())
        assertEquals(0, ring.size())
    }

    // -----------------------------------------------------------------------
    // Layout inflation semantic hooks
    // -----------------------------------------------------------------------

    @Test
    fun inflateHooksCoverAllOverloadsParentNestingAndExceptionPropagation() {
        val fakeView = View(null)
        val inflater = object : LayoutInflater(null) {
            override fun cloneInContext(newContext: Context?): LayoutInflater = this

            override fun inflate(resource: Int, root: ViewGroup?): View {
                clock.addAndGet(2_000_000L)
                return fakeView
            }

            override fun inflate(resource: Int, root: ViewGroup?, attachToRoot: Boolean): View {
                clock.addAndGet(3_000_000L)
                return fakeView
            }

            override fun inflate(parser: XmlPullParser?, root: ViewGroup?): View {
                clock.addAndGet(2_500_000L)
                return fakeView
            }

            override fun inflate(parser: XmlPullParser?, root: ViewGroup?, attachToRoot: Boolean): View {
                clock.addAndGet(1_500_000L)
                throw IllegalArgumentException("bad layout xml")
            }
        }
        val parser = Proxy.newProxyInstance(
            XmlPullParser::class.java.classLoader,
            arrayOf(XmlPullParser::class.java),
        ) { _, method, _ ->
            if (method.name == "getName") "androidx.constraintlayout.widget.ConstraintLayout" else null
        } as XmlPullParser

        assertSame(fakeView, InflateHooks.inflate(inflater, 0x7f0c0001, null))
        assertSame(fakeView, InflateHooks.inflate(inflater, 0x7f0c0002, null, false))
        assertSame(fakeView, InflateHooks.inflate(inflater, parser, null))

        // Host exception must propagate unchanged AND still close the span.
        var caught: Throwable? = null
        try {
            InflateHooks.inflate(inflater, parser, null, true)
        } catch (e: IllegalArgumentException) {
            caught = e
        }
        assertEquals("bad layout xml", caught?.message)

        // Nested Activity.setContentView -> LayoutInflater.inflate produces parent-linked inflate spans.
        val activity = object : Activity() {
            override fun setContentView(layoutResID: Int) {
                clock.addAndGet(1_000_000L)
                InflateHooks.inflate(inflater, layoutResID, null)
                clock.addAndGet(1_000_000L)
            }

            override fun setContentView(view: View?) {
                clock.addAndGet(1_800_000L)
            }

            override fun setContentView(view: View?, params: ViewGroup.LayoutParams?) {
                clock.addAndGet(1_900_000L)
            }
        }
        InflateHooks.setContentView(activity, 0x7f0c0010)
        InflateHooks.setContentView(activity, fakeView)
        InflateHooks.setContentView(activity, fakeView, ViewGroup.LayoutParams(10, 10))

        val spans = ring.drain(32).spans
        assertEquals(8, spans.size)
        assertTrue(spans.all { it.kind == SpanKind.INFLATE && !it.sectioned })
        assertTrue("Inflate spans must not emit Trace sections", trace.events.isEmpty())
        assertEquals("layout#0x7f0c0001", spans[0].name)
        assertEquals("layout#0x7f0c0002", spans[1].name)
        assertEquals("ConstraintLayout", spans[2].name)
        assertEquals("ConstraintLayout", spans[3].name)

        // Inner inflate (spans[4]) is parented to outer setContentView (spans[5]).
        val innerInflate = spans[4]
        val outerSetContent = spans[5]
        assertEquals("layout#0x7f0c0010", innerInflate.name)
        assertEquals("layout#0x7f0c0010", outerSetContent.name)
        assertEquals(outerSetContent.id, innerInflate.parent)

        assertEquals("setContentView(View)", spans[6].name)
        assertEquals("setContentView(View)", spans[7].name)
    }

    @Test
    fun inflateHooksContainSdkFailuresWithoutBreakingPlatformCall() {
        val fakeView = View(null)
        val inflater = object : LayoutInflater(null) {
            override fun cloneInContext(newContext: Context?): LayoutInflater = this
            override fun inflate(resource: Int, root: ViewGroup?): View = fakeView
        }
        InflateSpanTracker.failureForTest = RuntimeException("sdk boom")
        assertSame(fakeView, InflateHooks.inflate(inflater, 0x7f0c0001, null))
        assertEquals(0, ring.size())
    }

    // -----------------------------------------------------------------------
    // Image loader semantic hooks: Glide 4.x, Coil 2.x, Coil 3.x
    // -----------------------------------------------------------------------

    @Test
    fun imageSpanNamesRedactUrlsAndProtectFilesAndModels() {
        assertEquals(
            "glide https://cdn.example.com/a.jpg?token=$HTTP_REDACTED (200x100, REMOTE)",
            ImageSpanNames.formatSpanName(
                loader = "glide",
                source = "https://user:pass@cdn.example.com/a.jpg?token=secret".replace("user:pass@", ""),
                width = 200,
                height = 100,
                detail = "REMOTE",
            ),
        )
        assertEquals(
            "coil https://$HTTP_REDACTED@cdn.example.com/img.png?api_key=$HTTP_REDACTED (64x64, NETWORK)",
            ImageSpanNames.formatSpanName(
                loader = "coil",
                source = "https://alice:pw@cdn.example.com/img.png?api_key=xyz",
                width = 64,
                height = 64,
                detail = "NETWORK",
            ),
        )
        assertEquals(
            "coil3 file:avatar.webp",
            ImageSpanNames.formatSpanName("coil3", File("/data/user/0/com.app/cache/avatar.webp")),
        )
        data class SecretModel(val token: String)
        val modelName = ImageSpanNames.formatSpanName("glide", SecretModel("top-secret"))
        assertEquals("glide SecretModel", modelName)
        assertFalse(modelName.contains("top-secret"))
    }

    @Test
    fun glideBuilderHookAddsGlobalListenerOnceAndRecordsSuccessAndFailureWithoutDoubleRecording() {
        val builder = GlideBuilder()
        ImageHooks.onGlideBuild(builder)
        ImageHooks.onGlideBuild(builder) // idempotent on same builder

        val field = GlideBuilder::class.java.getDeclaredField("defaultRequestListeners")
        field.isAccessible = true
        @Suppress("UNCHECKED_CAST")
        val listeners = field.get(builder) as List<RequestListener<Any>>
        assertEquals(1, listeners.size)

        val listener = GlideImageTracker.listenerForTest()
        val drawable = FixedSizeDrawable(320, 180)
        val url = "https://cdn.example.com/hero.jpg?token=secret"
        val req1 = fakeGlideRequest()
        val target1 = fakeGlideTarget(req1)

        // Start -> onResourceReady records ONCE and returns false.
        ImageHooks.onGlideRequestStarted(req1, target1, url)
        clock.addAndGet(15_000_000L)
        assertFalse(listener.onResourceReady(drawable, url, target1, GlideDataSource.REMOTE, true))

        // Failure path records an `image` span with `error` and returns false.
        val req2 = fakeGlideRequest()
        val target2 = fakeGlideTarget(req2)
        ImageHooks.onGlideRequestStarted(req2, target2, "https://cdn.example.com/missing.jpg")
        clock.addAndGet(5_000_000L)
        assertFalse(listener.onLoadFailed(GlideException("404"), "https://cdn.example.com/missing.jpg", target2, true))

        val spans = ring.drain(16).spans
        assertEquals(2, spans.size)
        assertEquals(SpanKind.IMAGE, spans[0].kind)
        assertEquals("glide https://cdn.example.com/hero.jpg?token=$HTTP_REDACTED (320x180, REMOTE)", spans[0].name)
        assertEquals("com.github.bumptech.glide:glide", spans[0].lib)
        assertEquals(15_000_000L, spans[0].durNs)
        assertEquals(visitId, spans[0].visit)

        assertEquals(SpanKind.IMAGE, spans[1].kind)
        assertEquals("glide https://cdn.example.com/missing.jpg (error)", spans[1].name)
        assertEquals(5_000_000L, spans[1].durNs)
    }

    @Test
    fun coil2HookComposesWithAppFactoryForwardsCallbacksIsIdempotentAndEmitsAsyncTraceSections() {
        val delegateCalls = ArrayList<String>()
        val appFactory = Coil2EventListener.Factory {
            object : Coil2EventListener {
                override fun onStart(request: Coil2ImageRequest) {
                    delegateCalls += "start"
                }

                override fun resolveSizeEnd(request: Coil2ImageRequest, size: Coil2Size) {
                    delegateCalls += "size:${size.width}x${size.height}"
                }

                override fun onSuccess(request: Coil2ImageRequest, result: Coil2SuccessResult) {
                    delegateCalls += "success"
                }

                override fun onError(request: Coil2ImageRequest, result: Coil2ErrorResult) {
                    delegateCalls += "error"
                }

                override fun onCancel(request: Coil2ImageRequest) {
                    delegateCalls += "cancel"
                }
            }
        }

        val wrapped = ImageHooks.wrapCoil2EventListenerFactory(appFactory) as Coil2EventListener.Factory
        // Idempotent across ImageLoader.newBuilder().build().
        assertSame(wrapped, ImageHooks.wrapCoil2EventListenerFactory(wrapped))

        val req = Coil2ImageRequest.Builder(FakeContext())
            .data("https://cdn.example.com/photo.png?auth=tok")
            .build()
        val listener = wrapped.create(req)
        listener.onStart(req)
        listener.resolveSizeEnd(req, Coil2Size(Coil2Dimension.Pixels(400), Coil2Dimension.Pixels(300)))
        clock.addAndGet(12_000_000L)
        listener.onSuccess(req, Coil2SuccessResult(FixedSizeDrawable(400, 300), req, Coil2DataSource.NETWORK))

        // Cancel path closes async Trace section and records cancelled span if >= threshold.
        val cancelListener = wrapped.create(req)
        cancelListener.onStart(req)
        clock.addAndGet(4_000_000L)
        cancelListener.onCancel(req)

        assertEquals(listOf("start", "size:400x300", "success", "start", "cancel"), delegateCalls)

        val spans = ring.drain(16).spans
        assertEquals(2, spans.size)
        assertEquals(SpanKind.IMAGE, spans[0].kind)
        assertEquals("coil https://cdn.example.com/photo.png?auth=$HTTP_REDACTED (400x300, NETWORK)", spans[0].name)
        assertEquals("io.coil-kt:coil", spans[0].lib)
        assertEquals(12_000_000L, spans[0].durNs)
        assertEquals(visitId, spans[0].visit)
        assertTrue("Coil image spans should emit async Trace sections when Trace is enabled", spans[0].sectioned)

        assertEquals("coil https://cdn.example.com/photo.png?auth=$HTTP_REDACTED (cancelled)", spans[1].name)
        assertEquals(4, trace.events.size) // 2 beginAsync + 2 endAsync
        assertTrue(trace.events[0].startsWith("beginAsync:"))
        assertTrue(trace.events[1].startsWith("endAsync:"))
    }

    @Test
    fun coil3HookComposesWithAppFactoryForwardsCallbacksIsIdempotentAndEmitsImageSpans() {
        val delegateCalls = ArrayList<String>()
        val appFactory = Coil3EventListener.Factory {
            object : Coil3EventListener() {
                override fun onStart(request: Coil3ImageRequest) {
                    delegateCalls += "start"
                }

                override fun resolveSizeEnd(request: Coil3ImageRequest, size: Coil3Size) {
                    delegateCalls += "size"
                }

                override fun onSuccess(request: Coil3ImageRequest, result: Coil3SuccessResult) {
                    delegateCalls += "success"
                }

                override fun onError(request: Coil3ImageRequest, result: Coil3ErrorResult) {
                    delegateCalls += "error"
                }
            }
        }

        val wrapped = ImageHooks.wrapCoil3EventListenerFactory(appFactory) as Coil3EventListener.Factory
        assertSame(wrapped, ImageHooks.wrapCoil3EventListenerFactory(wrapped))

        val req = Coil3ImageRequest.Builder(FakeContext())
            .data("https://cdn.example.com/c3.webp?token=abc")
            .build()
        val listener = wrapped.create(req)
        listener.onStart(req)
        listener.resolveSizeEnd(req, Coil3Size(Coil3Dimension.Pixels(256), Coil3Dimension.Pixels(128)))
        clock.addAndGet(9_000_000L)
        listener.onSuccess(req, Coil3SuccessResult(FakeCoil3Image(256, 128), req, Coil3DataSource.DISK))

        val errListener = wrapped.create(req)
        errListener.onStart(req)
        clock.addAndGet(3_000_000L)
        errListener.onError(req, Coil3ErrorResult(null, req, RuntimeException("decode failed")))

        assertEquals(listOf("start", "size", "success", "start", "error"), delegateCalls)

        val spans = ring.drain(16).spans
        assertEquals(2, spans.size)
        assertEquals(SpanKind.IMAGE, spans[0].kind)
        assertEquals("coil3 https://cdn.example.com/c3.webp?token=$HTTP_REDACTED (256x128, DISK)", spans[0].name)
        assertEquals("io.coil-kt.coil3:coil", spans[0].lib)
        assertEquals(9_000_000L, spans[0].durNs)
        assertEquals(visitId, spans[0].visit)
        assertTrue(spans[0].sectioned)

        assertEquals("coil3 https://cdn.example.com/c3.webp?token=$HTTP_REDACTED (error)", spans[1].name)
        assertEquals(4, trace.events.size)
    }

    @Test
    fun imageHooksContainInternalFailuresAndReturnOriginalCoilFactory() {
        val original = Any()
        GlideImageTracker.failureForTest = IllegalStateException("glide boom")
        Coil2ImageTracker.failureForTest = IllegalStateException("coil2 boom")
        Coil3ImageTracker.failureForTest = IllegalStateException("coil3 boom")

        ImageHooks.onGlideBuild(GlideBuilder())
        assertSame(original, ImageHooks.wrapCoil2EventListenerFactory(original))
        assertSame(original, ImageHooks.wrapCoil3EventListenerFactory(original))
    }

    @Test
    fun backgroundThreadSpansOmitVisitWhileMainThreadSpansStampCausalVisit() {
        // Off main thread: db, inflate, Glide, Coil2, and Coil3 must all omit visit (null, never 0).
        onMainThread = false
        currentTid = 444
        visitId = 19

        val dbTok = SqliteHooks.beginSql(Any(), "SELECT 1")
        clock.addAndGet(2_000_000L)
        SqliteHooks.end(dbTok)

        val infTok = InflateSpanTracker.beginInflateParser(null, null)
        clock.addAndGet(2_000_000L)
        InflateSpanTracker.end(infTok)

        val glideListener = GlideImageTracker.listenerForTest()
        val bgReq = fakeGlideRequest()
        val bgTarget = fakeGlideTarget(bgReq)
        ImageHooks.onGlideRequestStarted(bgReq, bgTarget, "https://cdn.example.com/bg-glide.png")
        clock.addAndGet(3_000_000L)
        glideListener.onResourceReady(
            FixedSizeDrawable(40, 40),
            "https://cdn.example.com/bg-glide.png",
            bgTarget,
            GlideDataSource.REMOTE,
            true,
        )

        val coil2Factory = ImageHooks.wrapCoil2EventListenerFactory(null) as Coil2EventListener.Factory
        val coil2Req = Coil2ImageRequest.Builder(FakeContext()).data("https://cdn.example.com/bg-coil2.png").build()
        val coil2Listener = coil2Factory.create(coil2Req)
        coil2Listener.onStart(coil2Req)
        clock.addAndGet(3_000_000L)
        coil2Listener.onSuccess(coil2Req, Coil2SuccessResult(FixedSizeDrawable(50, 50), coil2Req, Coil2DataSource.NETWORK))

        val coil3Factory = ImageHooks.wrapCoil3EventListenerFactory(null) as Coil3EventListener.Factory
        val coil3Req = Coil3ImageRequest.Builder(FakeContext()).data("https://cdn.example.com/bg-coil3.png").build()
        val coil3Listener = coil3Factory.create(coil3Req)
        coil3Listener.onStart(coil3Req)
        clock.addAndGet(3_000_000L)
        coil3Listener.onSuccess(coil3Req, Coil3SuccessResult(FakeCoil3Image(60, 60), coil3Req, Coil3DataSource.NETWORK))

        val bgSpans = ring.drain(32).spans
        assertEquals(5, bgSpans.size)
        for (span in bgSpans) {
            assertNull("Off-main span ${span.kind}/${span.name} must omit visit", span.visit)
            assertEquals("Off-main span ${span.kind}/${span.name} must record bg tid", 444, span.threadId)
        }

        // Main thread: all three kinds stamp causal visitId and threadId == null (main).
        onMainThread = true
        val mainDbTok = SqliteHooks.beginSql(Any(), "SELECT 2")
        clock.addAndGet(2_000_000L)
        SqliteHooks.end(mainDbTok)

        val mainInfTok = InflateSpanTracker.beginInflateParser(null, null)
        clock.addAndGet(2_000_000L)
        InflateSpanTracker.end(mainInfTok)

        val mainReq = fakeGlideRequest()
        val mainTarget = fakeGlideTarget(mainReq)
        ImageHooks.onGlideRequestStarted(mainReq, mainTarget, "https://cdn.example.com/main-glide.png")
        clock.addAndGet(3_000_000L)
        glideListener.onResourceReady(
            FixedSizeDrawable(40, 40),
            "https://cdn.example.com/main-glide.png",
            mainTarget,
            GlideDataSource.LOCAL,
            true,
        )

        val mainSpans = ring.drain(32).spans
        assertEquals(3, mainSpans.size)
        for (span in mainSpans) {
            assertEquals("Main-thread span ${span.kind}/${span.name} must stamp visit", 19, span.visit)
            assertNull("Main-thread span ${span.kind}/${span.name} must have null threadId", span.threadId)
        }
    }

    @Test
    fun coilAndGlideCaptureThreadIdAtBeginAcrossThreadHandoffs() {
        // Start on main thread (visit 12), complete on background thread (tid 777): keeps main thread & visit 12.
        onMainThread = true
        visitId = 12

        val glideListener = GlideImageTracker.listenerForTest()
        val glideReq = fakeGlideRequest()
        val glideTarget = fakeGlideTarget(glideReq)
        ImageHooks.onGlideRequestStarted(glideReq, glideTarget, "https://cdn.example.com/handoff-glide.png")

        val coil2Factory = ImageHooks.wrapCoil2EventListenerFactory(null) as Coil2EventListener.Factory
        val coil2Req = Coil2ImageRequest.Builder(FakeContext()).data("https://cdn.example.com/handoff-coil2.png").build()
        val coil2Listener = coil2Factory.create(coil2Req)
        coil2Listener.onStart(coil2Req)

        val coil3Factory = ImageHooks.wrapCoil3EventListenerFactory(null) as Coil3EventListener.Factory
        val coil3Req = Coil3ImageRequest.Builder(FakeContext()).data("https://cdn.example.com/handoff-coil3.png").build()
        val coil3Listener = coil3Factory.create(coil3Req)
        coil3Listener.onStart(coil3Req)

        // Switch thread before completion.
        onMainThread = false
        currentTid = 777
        clock.addAndGet(4_000_000L)

        glideListener.onResourceReady(
            FixedSizeDrawable(80, 80),
            "https://cdn.example.com/handoff-glide.png",
            glideTarget,
            GlideDataSource.MEMORY_CACHE,
            true,
        )
        coil2Listener.onCancel(coil2Req)
        coil3Listener.onCancel(coil3Req)

        val spans = ring.drain(16).spans
        assertEquals(3, spans.size)
        for (span in spans) {
            assertNull("Expected start-thread main (null threadId) for ${span.name}", span.threadId)
            assertEquals("Expected start-thread visit 12 for ${span.name}", 12, span.visit)
            assertNull("Async image span must not get a parent", span.parent)
        }
    }

    @Test
    fun sessionGenerationChangeDropsInFlightSpansAndCancelsCoilAsyncTraceSections() {
        onMainThread = true
        sessionGeneration = 1
        recordingEpoch = 1
        startupMode = false

        val dbTok = SqliteHooks.beginSql(Any(), "SELECT * FROM stale")
        val infTok = InflateSpanTracker.beginInflateParser(null, null)
        val glideListener = GlideImageTracker.listenerForTest()
        val staleGlideReq = fakeGlideRequest()
        val staleGlideTarget = fakeGlideTarget(staleGlideReq)
        ImageHooks.onGlideRequestStarted(staleGlideReq, staleGlideTarget, "https://cdn.example.com/stale-glide.png")

        val coil2Factory = ImageHooks.wrapCoil2EventListenerFactory(null) as Coil2EventListener.Factory
        val coil2Req = Coil2ImageRequest.Builder(FakeContext()).data("https://cdn.example.com/stale-coil2.png").build()
        val coil2Listener = coil2Factory.create(coil2Req)
        coil2Listener.onStart(coil2Req)

        val coil3Factory = ImageHooks.wrapCoil3EventListenerFactory(null) as Coil3EventListener.Factory
        val coil3Req = Coil3ImageRequest.Builder(FakeContext()).data("https://cdn.example.com/stale-coil3.png").build()
        val coil3Listener = coil3Factory.create(coil3Req)
        coil3Listener.onStart(coil3Req)

        assertEquals(2, trace.events.count { it.startsWith("beginAsync:") })
        assertEquals(0, trace.events.count { it.startsWith("endAsync:") })

        // Session ends/changes: generation advances to 2 -> open Coil async Trace sections must close immediately.
        sessionGeneration = 2
        SemanticHookSupport.notifySessionStateChanged()
        assertEquals(2, trace.events.count { it.startsWith("endAsync:") })

        // Completing the stale in-flight spans in session 2 must emit zero spans and zero extra endAsync calls.
        clock.addAndGet(5_000_000L)
        SqliteHooks.end(dbTok)
        InflateSpanTracker.end(infTok)
        glideListener.onResourceReady(
            FixedSizeDrawable(32, 32),
            "https://cdn.example.com/stale-glide.png",
            staleGlideTarget,
            GlideDataSource.REMOTE,
            true,
        )
        coil2Listener.onSuccess(coil2Req, Coil2SuccessResult(FixedSizeDrawable(32, 32), coil2Req, Coil2DataSource.NETWORK))
        coil3Listener.onSuccess(coil3Req, Coil3SuccessResult(FakeCoil3Image(32, 32), coil3Req, Coil3DataSource.NETWORK))

        assertTrue("Stale spans from session 1 must not land in session 2", ring.drain(16).spans.isEmpty())
        assertEquals("No duplicate endAsync calls on late completion", 2, trace.events.count { it.startsWith("endAsync:") })
    }

    @Test
    fun startupSpansSurviveHandoffIntoFirstSessionAndDropAfterEpochAdvance() {
        onMainThread = true
        startupMode = true
        sessionGeneration = 0
        recordingEpoch = 1

        val glideListener = GlideImageTracker.listenerForTest()
        val startupGlideReq = fakeGlideRequest()
        val startupGlideTarget = fakeGlideTarget(startupGlideReq)
        ImageHooks.onGlideRequestStarted(startupGlideReq, startupGlideTarget, "https://cdn.example.com/startup-ok.png")

        val coil2Factory = ImageHooks.wrapCoil2EventListenerFactory(null) as Coil2EventListener.Factory
        val coil2Req = Coil2ImageRequest.Builder(FakeContext()).data("https://cdn.example.com/startup-ok-coil.png").build()
        val coil2Listener = coil2Factory.create(coil2Req)
        coil2Listener.onStart(coil2Req)

        val staleCoilReq = Coil2ImageRequest.Builder(FakeContext()).data("https://cdn.example.com/startup-stale.png").build()
        val staleCoilListener = coil2Factory.create(staleCoilReq)
        staleCoilListener.onStart(staleCoilReq)

        // Seamless handoff STARTUP_BUFFERING -> SESSION_ACTIVE: sessionGeneration increments, recordingEpoch stays 1.
        startupMode = false
        sessionGeneration = 1
        SemanticHookSupport.notifySessionStateChanged()

        clock.addAndGet(4_000_000L)
        glideListener.onResourceReady(
            FixedSizeDrawable(64, 64),
            "https://cdn.example.com/startup-ok.png",
            startupGlideTarget,
            GlideDataSource.DATA_DISK_CACHE,
            true,
        )
        coil2Listener.onSuccess(coil2Req, Coil2SuccessResult(FixedSizeDrawable(64, 64), coil2Req, Coil2DataSource.DISK))

        val handedOff = ring.drain(16).spans
        assertEquals(2, handedOff.size)
        assertTrue("Handed-off startup spans keep startup=true", handedOff.all { it.startup })

        // Session 1 ends and Session 2 starts (recordingEpoch advances to 2): remaining startup span must cancel & drop.
        sessionGeneration = 3
        recordingEpoch = 2
        SemanticHookSupport.notifySessionStateChanged()
        clock.addAndGet(4_000_000L)
        staleCoilListener.onSuccess(staleCoilReq, Coil2SuccessResult(FixedSizeDrawable(64, 64), staleCoilReq, Coil2DataSource.DISK))

        assertTrue("Startup span must not leak into session 2", ring.drain(16).spans.isEmpty())
    }

    @Test
    fun imageSpansIgnoreComposeLazyAndEagerFramesAndDoNotParentEachOther() {
        onMainThread = true
        visitId = 5

        // Push a Compose lazy frame onto ActiveStack (simulating ProductCard composable).
        val composeStart = clock.get()
        val lazyHandle = recorder.pushLazySyncFrame(composeStart)
        clock.addAndGet(500_000L) // 0.5 ms

        // Start overlapping Glide and Coil 2 image loads inside the Compose lazy frame.
        val glideListener = GlideImageTracker.listenerForTest()
        val glideReq = fakeGlideRequest()
        val glideTarget = fakeGlideTarget(glideReq)
        ImageHooks.onGlideRequestStarted(glideReq, glideTarget, "https://cdn.example.com/tile-glide.png")
        clock.addAndGet(1_000_000L)

        val coil2Factory = ImageHooks.wrapCoil2EventListenerFactory(null) as Coil2EventListener.Factory
        val coil2Req = Coil2ImageRequest.Builder(FakeContext()).data("https://cdn.example.com/tile-coil.png").build()
        val coil2Listener = coil2Factory.create(coil2Req)
        coil2Listener.onStart(coil2Req)

        // Coil finishes inside Glide's window AND while the Compose lazy frame is still open.
        clock.addAndGet(3_000_000L)
        coil2Listener.onSuccess(coil2Req, Coil2SuccessResult(FixedSizeDrawable(100, 100), coil2Req, Coil2DataSource.DISK))

        // Glide also finishes while the Compose lazy frame is still open.
        clock.addAndGet(2_000_000L)
        glideListener.onResourceReady(
            FixedSizeDrawable(120, 120),
            "https://cdn.example.com/tile-glide.png",
            glideTarget,
            GlideDataSource.LOCAL,
            true,
        )

        // Abort the Compose lazy frame (resetLazySyncFrames): because neither Glide nor Coil allocated its lazy id,
        // the Compose frame stays unallocated and image spans stay unparented.
        recorder.resetLazySyncFrames(lazyHandle, composeStart)

        val spans = ring.drain(16).spans
        assertEquals(2, spans.size)
        for (span in spans) {
            assertEquals(SpanKind.IMAGE, span.kind)
            assertNull("Overlapping image span ${span.name} must not have a parent", span.parent)
            assertEquals(5, span.visit)
        }
    }

    // -----------------------------------------------------------------------
    // Round 1 review regression tests (Fixes #1 - #7)
    // -----------------------------------------------------------------------

    @Test
    fun glidePairsByRequestAndTargetIdentityAcrossConcurrentCancelledPausedRestartedAndCompletePaths() {
        val listener = GlideImageTracker.listenerForTest()
        val sharedUrl = "https://cdn.example.com/same-tile.png"

        // 1. Two views load the same URL U: view 1 is cleared mid-load, view 2 completes later in 3 ms.
        // View 2 must get its own 3 ms duration, never view 1's stale start (e.g. 20 s earlier).
        val req1 = fakeGlideRequest()
        val target1 = fakeGlideTarget(req1)
        ImageHooks.onGlideRequestStarted(req1, target1, sharedUrl)
        clock.addAndGet(20_000_000_000L) // 20 s later
        ImageHooks.onGlideRequestCancelled(req1, target1) // clear() / pause()
        assertEquals(0, GlideImageTracker.pendingCountForTest())

        val req2 = fakeGlideRequest()
        val target2 = fakeGlideTarget(req2)
        ImageHooks.onGlideRequestStarted(req2, target2, sharedUrl)
        clock.addAndGet(3_000_000L) // 3 ms
        listener.onResourceReady(FixedSizeDrawable(100, 100), sharedUrl, target2, GlideDataSource.MEMORY_CACHE, true)

        // 2. COMPLETE path (Glide 4.16 SingleRequest.begin offset 131):
        // View 3 has an in-flight load for URL U; View 4 restarts an already-COMPLETE request for URL U
        // (calls onResourceReady(MEMORY_CACHE) WITHOUT onGlideRequestStarted). View 4 must skip cleanly
        // and MUST NOT steal View 3's in-flight start.
        val req3 = fakeGlideRequest()
        val target3 = fakeGlideTarget(req3)
        ImageHooks.onGlideRequestStarted(req3, target3, sharedUrl)
        clock.addAndGet(2_000_000L)

        val completeReq4 = fakeGlideRequest()
        val target4 = fakeGlideTarget(completeReq4)
        listener.onResourceReady(FixedSizeDrawable(100, 100), sharedUrl, target4, GlideDataSource.MEMORY_CACHE, false)

        clock.addAndGet(4_000_000L) // total 6 ms for req3
        listener.onResourceReady(FixedSizeDrawable(100, 100), sharedUrl, target3, GlideDataSource.REMOTE, true)

        // 3. Paused-and-resumed / restarted request without cancel: a second start for the same request replaces
        // the earlier start so duration is measured from the restart (2 ms), not the stale earlier start (10 s).
        val req5 = fakeGlideRequest()
        val target5 = fakeGlideTarget(req5)
        ImageHooks.onGlideRequestStarted(req5, target5, sharedUrl)
        clock.addAndGet(10_000_000_000L) // 10 s
        ImageHooks.onGlideRequestStarted(req5, target5, sharedUrl)
        clock.addAndGet(2_000_000L) // 2 ms
        listener.onResourceReady(FixedSizeDrawable(80, 80), sharedUrl, target5, GlideDataSource.DATA_DISK_CACHE, true)

        // 4. Thumbnail coordinator (two distinct requests sharing one target whose getRequest() is a coordinator):
        // Both complete with their exact individual durations.
        val coordReq = fakeGlideRequest()
        val coordTarget = fakeGlideTarget(coordReq)
        val thumbReq = fakeGlideRequest()
        val fullReq = fakeGlideRequest()
        ImageHooks.onGlideRequestStarted(fullReq, coordTarget, "https://cdn.example.com/full.jpg")
        clock.addAndGet(1_000_000L)
        ImageHooks.onGlideRequestStarted(thumbReq, coordTarget, "https://cdn.example.com/thumb.jpg")
        clock.addAndGet(2_000_000L) // thumb = 2 ms
        listener.onResourceReady(FixedSizeDrawable(60, 60), "https://cdn.example.com/thumb.jpg", coordTarget, GlideDataSource.LOCAL, true)
        clock.addAndGet(5_000_000L) // full = 8 ms
        listener.onResourceReady(FixedSizeDrawable(600, 600), "https://cdn.example.com/full.jpg", coordTarget, GlideDataSource.REMOTE, false)

        val spans = ring.drain(32).spans
        assertEquals(5, spans.size)
        assertEquals(3_000_000L, spans[0].durNs)
        assertEquals(6_000_000L, spans[1].durNs)
        assertEquals(2_000_000L, spans[2].durNs)
        assertEquals(2_000_000L, spans[3].durNs)
        assertTrue(spans[3].name.contains("thumb.jpg"))
        assertEquals(8_000_000L, spans[4].durNs)
        assertTrue(spans[4].name.contains("full.jpg"))
        assertEquals(0, GlideImageTracker.pendingCountForTest())
    }

    @Test
    fun sqliteHooksSuppressStorageInspectorAndQueryConsoleSql() {
        // Fake SupportSQLiteDatabase that invokes SqliteHooks just like the ASM-hooked FrameworkSQLiteDatabase.
        val emptyCursor = Proxy.newProxyInstance(
            Cursor::class.java.classLoader,
            arrayOf(Cursor::class.java),
        ) { _, method, _ ->
            when (method.name) {
                "getColumnNames" -> arrayOf("id")
                "getColumnCount" -> 1
                "moveToNext" -> false
                "close" -> null
                else -> 0
            }
        } as Cursor
        val fakeStmt = Proxy.newProxyInstance(
            SupportSQLiteStatement::class.java.classLoader,
            arrayOf(SupportSQLiteStatement::class.java),
        ) { proxy, method, _ ->
            when (method.name) {
                "executeUpdateDelete" -> {
                    val tok = SqliteHooks.beginStatement(proxy)
                    clock.addAndGet(3_000_000L)
                    SqliteHooks.end(tok)
                    1
                }
                "close" -> null
                else -> null
            }
        } as SupportSQLiteStatement
        val fakeDb = Proxy.newProxyInstance(
            SupportSQLiteDatabase::class.java.classLoader,
            arrayOf(SupportSQLiteDatabase::class.java),
        ) { proxy, method, args ->
            when (method.name) {
                "query" -> {
                    val tok = SqliteHooks.beginQuery(proxy, args?.firstOrNull())
                    clock.addAndGet(3_000_000L)
                    SqliteHooks.end(tok)
                    emptyCursor
                }
                "compileStatement" -> {
                    SqliteHooks.onCompileStatement(args?.firstOrNull() as? String, fakeStmt)
                    fakeStmt
                }
                else -> null
            }
        } as SupportSQLiteDatabase

        val conn = SupportConnection(fakeDb)
        conn.query("SELECT * FROM item WHERE secret = 'inspector'", emptyList())
        conn.queryConsole("SELECT * FROM vault WHERE secret = 'console'", 10)
        conn.updateDelete("UPDATE item SET name = 'edited' WHERE id = 1", emptyList())

        assertTrue("Storage inspector and Query console SQL must emit zero db spans", ring.drain(16).spans.isEmpty())

        // App SQL immediately after must still be recorded normally.
        val appTok = SqliteHooks.beginQuery(fakeDb, SimpleSQLiteQuery("SELECT * FROM item"))
        clock.addAndGet(3_000_000L)
        SqliteHooks.end(appTok)
        val appSpans = ring.drain(16).spans
        assertEquals(1, appSpans.size)
        assertEquals("SELECT * FROM item", appSpans[0].name)
    }

    @Test
    fun subThresholdDbAndInflateCallsNeverWalkStackWhileAboveThresholdAttributesCaller() {
        val seenClasses = mutableListOf<String>()
        LibraryLookup.resolverForTest = { cls ->
            seenClasses.add(cls)
            "com.example:test-lib"
        }

        // Sub-threshold (< 1 ms) db and inflate calls must NOT walk the stack.
        val fastDb = SqliteHooks.beginSql(Any(), "SELECT 1")
        clock.addAndGet(500_000L)
        SqliteHooks.end(fastDb)
        assertEquals(0, SqliteSpanTracker.stackWalkCountForTest.get())
        assertTrue(seenClasses.isEmpty())

        val fastInflate = InflateSpanTracker.beginInflateParser(null, null)
        clock.addAndGet(500_000L)
        InflateSpanTracker.end(fastInflate)
        assertEquals(0, InflateSpanTracker.stackWalkCountForTest.get())
        assertTrue(seenClasses.isEmpty())

        // Above-threshold (>= 1 ms) calls walk the stack once on end and attribute the caller library.
        val slowDb = SqliteHooks.beginSql(Any(), "SELECT 2")
        clock.addAndGet(2_000_000L)
        SqliteHooks.end(slowDb)
        assertEquals(1, SqliteSpanTracker.stackWalkCountForTest.get())

        val slowInflate = InflateSpanTracker.beginInflateParser(null, null)
        clock.addAndGet(2_000_000L)
        InflateSpanTracker.end(slowInflate)
        assertEquals(1, InflateSpanTracker.stackWalkCountForTest.get())

        val spans = ring.drain(16).spans
        assertEquals(2, spans.size)
        assertEquals("com.example:test-lib", spans[0].lib)
        assertEquals("com.example:test-lib", spans[1].lib)
        assertTrue(seenClasses.all { !it.startsWith("io.github.risyadul.lionscope.") })
    }

    @Test
    fun startupEpochAdvanceDropsSyncDbInflateAndApiSpansWithoutNotification() {
        // Kills mutant M3 (currentRecordingEpoch() == recordingEpoch replaced with true) AND verifies api spans
        // follow the unified startup-epoch rule.
        onMainThread = true
        startupMode = true
        sessionGeneration = 0
        recordingEpoch = 1

        // 1. Seamless handoff STARTUP_BUFFERING -> SESSION_ACTIVE (recordingEpoch stays 1): db, inflate, api commit.
        val handedDb = SqliteHooks.beginSql(Any(), "SELECT 1")
        val handedInf = InflateSpanTracker.beginInflateParser(null, null)
        val handedApi = recorder.beginSpan(SpanKind.API, "GET /boot", async = true, startupOverride = true)
        startupMode = false
        sessionGeneration = 1
        clock.addAndGet(3_000_000L)
        SqliteHooks.end(handedDb)
        InflateSpanTracker.end(handedInf)
        recorder.endSpan(handedApi)
        val handedSpans = ring.drain(16).spans
        assertEquals(3, handedSpans.size)
        assertTrue(handedSpans.all { it.startup })

        // 2. Startup spans from epoch 1 finishing after Session 2 starts (recordingEpoch = 2) WITHOUT any
        // notifySessionStateChanged() call MUST be dropped by SemanticSpanRecorder.isSpanEligible.
        startupMode = true
        sessionGeneration = 0
        recordingEpoch = 1
        val staleDb = SqliteHooks.beginSql(Any(), "SELECT stale")
        val staleInf = InflateSpanTracker.beginInflateParser(null, null)
        val staleApi = recorder.beginSpan(SpanKind.API, "GET /stale-boot", async = true, startupOverride = true)

        startupMode = false
        sessionGeneration = 3
        recordingEpoch = 2
        clock.addAndGet(4_000_000L)
        SqliteHooks.end(staleDb)
        InflateSpanTracker.end(staleInf)
        recorder.endSpan(staleApi)

        assertTrue("Startup db/inflate/api spans must drop when recordingEpoch advances", ring.drain(16).spans.isEmpty())
    }

    @Test
    fun glideCompletionInsideOpenEagerAndLazySyncSpansStaysUnparented() {
        // Kills mutant M5 (recordSpan async -> 0 replaced with activeParentIdFor(startNs)).
        onMainThread = true
        visitId = 9

        // 1. Open eager synchronous span (inflate) on main thread.
        val eagerToken = recorder.beginSpan(SpanKind.INFLATE, "activity_main", async = false)
        assertNotNull(eagerToken)
        clock.addAndGet(1_000_000L)

        // 2. Open a Compose lazy frame that will complete ABOVE threshold (NOT resetLazySyncFrames).
        val composeStart = clock.get()
        val lazyHandle = recorder.pushLazySyncFrame(composeStart)
        clock.addAndGet(1_000_000L)

        // Start AND finish a Glide request while BOTH eager inflate and lazy Compose frames are open.
        val listener = GlideImageTracker.listenerForTest()
        val req = fakeGlideRequest()
        val target = fakeGlideTarget(req)
        ImageHooks.onGlideRequestStarted(req, target, "https://cdn.example.com/inside-sync.png")
        clock.addAndGet(2_000_000L)
        listener.onResourceReady(
            FixedSizeDrawable(90, 90),
            "https://cdn.example.com/inside-sync.png",
            target,
            GlideDataSource.LOCAL,
            true,
        )

        clock.addAndGet(1_000_000L)
        recorder.endLazySyncSpan(
            handle = lazyHandle,
            kind = SpanKind.COMPOSE,
            name = "HeroCard",
            lib = null,
            startNs = composeStart,
            endNs = clock.get(),
            sectioned = false,
            startup = false,
            visit = visitId,
        )
        clock.addAndGet(1_000_000L)
        recorder.endSpan(eagerToken)

        val spans = ring.drain(16).spans
        assertEquals(3, spans.size)
        val glideSpan = spans.single { it.kind == SpanKind.IMAGE }
        val composeSpan = spans.single { it.kind == SpanKind.COMPOSE }
        val inflateSpan = spans.single { it.kind == SpanKind.INFLATE }
        assertNull("Glide async image span must stay unparented inside open eager/lazy sync frames", glideSpan.parent)
        assertEquals(inflateSpan.id, composeSpan.parent)
    }

    @Test
    fun glideCompletionDropsStaleSessionWithoutNotification() {
        // Kills mutant M8 (GlideImageTracker eligibility check replaced with false / skipped).
        onMainThread = true
        startupMode = false
        sessionGeneration = 1
        recordingEpoch = 1

        val listener = GlideImageTracker.listenerForTest()
        val liveReq = fakeGlideRequest()
        val liveTarget = fakeGlideTarget(liveReq)
        ImageHooks.onGlideRequestStarted(liveReq, liveTarget, "https://cdn.example.com/m8-live.png")

        startupMode = true
        val startupReq = fakeGlideRequest()
        val startupTarget = fakeGlideTarget(startupReq)
        ImageHooks.onGlideRequestStarted(startupReq, startupTarget, "https://cdn.example.com/m8-startup.png")

        // Advance both sessionGeneration and recordingEpoch WITHOUT calling notifySessionStateChanged().
        startupMode = false
        sessionGeneration = 2
        recordingEpoch = 2
        clock.addAndGet(4_000_000L)

        listener.onResourceReady(FixedSizeDrawable(40, 40), "https://cdn.example.com/m8-live.png", liveTarget, GlideDataSource.REMOTE, true)
        listener.onResourceReady(FixedSizeDrawable(40, 40), "https://cdn.example.com/m8-startup.png", startupTarget, GlideDataSource.REMOTE, true)

        assertTrue("Stale Glide spans must be dropped even without a session notification", ring.drain(16).spans.isEmpty())
    }

    @Test
    fun outOfOrderSessionNotificationNeverCancelsValidLiveImageSpans() {
        // Simulates startup expiry on sender thread being preempted before notifySessionStateChanged(), while
        // a new verified session starts on link thread and begins Glide/Coil2/Coil3 image loads.
        onMainThread = true
        startupMode = true
        sessionGeneration = 0
        recordingEpoch = 1

        val coil2Factory = ImageHooks.wrapCoil2EventListenerFactory(null) as Coil2EventListener.Factory
        val staleCoil2Req = Coil2ImageRequest.Builder(FakeContext()).data("https://cdn.example.com/old-startup.png").build()
        val staleCoil2Listener = coil2Factory.create(staleCoil2Req)
        staleCoil2Listener.onStart(staleCoil2Req)

        // New verified Session 1 starts (recordingEpoch = 2, sessionGeneration = 1, recording = true).
        startupMode = false
        sessionGeneration = 1
        recordingEpoch = 2

        val glideListener = GlideImageTracker.listenerForTest()
        val validGlideReq = fakeGlideRequest()
        val validGlideTarget = fakeGlideTarget(validGlideReq)
        ImageHooks.onGlideRequestStarted(validGlideReq, validGlideTarget, "https://cdn.example.com/valid-glide.png")

        val validCoil2Req = Coil2ImageRequest.Builder(FakeContext()).data("https://cdn.example.com/valid-coil2.png").build()
        val validCoil2Listener = coil2Factory.create(validCoil2Req)
        validCoil2Listener.onStart(validCoil2Req)

        val coil3Factory = ImageHooks.wrapCoil3EventListenerFactory(null) as Coil3EventListener.Factory
        val validCoil3Req = Coil3ImageRequest.Builder(FakeContext()).data("https://cdn.example.com/valid-coil3.png").build()
        val validCoil3Listener = coil3Factory.create(validCoil3Req)
        validCoil3Listener.onStart(validCoil3Req)

        // Late out-of-order notification arrives from the preempted sender thread.
        SemanticHookSupport.notifySessionStateChanged()

        // Only the 1 stale startup Coil2 span should be cancelled; the 3 valid live spans stay active.
        assertEquals(1, trace.events.count { it.startsWith("endAsync:") })

        clock.addAndGet(4_000_000L)
        staleCoil2Listener.onSuccess(staleCoil2Req, Coil2SuccessResult(FixedSizeDrawable(20, 20), staleCoil2Req, Coil2DataSource.DISK))
        glideListener.onResourceReady(FixedSizeDrawable(40, 40), "https://cdn.example.com/valid-glide.png", validGlideTarget, GlideDataSource.LOCAL, true)
        validCoil2Listener.onSuccess(validCoil2Req, Coil2SuccessResult(FixedSizeDrawable(50, 50), validCoil2Req, Coil2DataSource.DISK))
        validCoil3Listener.onSuccess(validCoil3Req, Coil3SuccessResult(FakeCoil3Image(60, 60), validCoil3Req, Coil3DataSource.DISK))

        val spans = ring.drain(16).spans
        assertEquals("All 3 valid live image spans must survive out-of-order notification", 3, spans.size)
        assertTrue(spans.none { it.name.contains("old-startup.png") })
    }

    @Test
    fun glide411And412DegradeSafelyWithNoCrashAndNoSpans() {
        // LinkageError (such as NoClassDefFoundError / NoSuchMethodError on older Glide) must be contained.
        GlideImageTracker.failureForTest = NoClassDefFoundError("com/bumptech/glide/request/ExperimentalRequestListener")
        ImageHooks.onGlideBuild(GlideBuilder())
        GlideImageTracker.failureForTest = null

        // On Glide 4.11/4.12, SingleRequest has no experimentalNotifyRequestStarted, so completions fire without a
        // prior onGlideRequestStarted: must return false and emit zero spans without crashing.
        val listener = GlideImageTracker.listenerForTest()
        val target = fakeGlideTarget(fakeGlideRequest())
        assertFalse(listener.onResourceReady(FixedSizeDrawable(50, 50), "https://cdn.example.com/old.png", target, GlideDataSource.REMOTE, true))
        assertFalse(listener.onLoadFailed(GlideException("err"), "https://cdn.example.com/old.png", target, true))
        assertTrue(ring.drain(16).spans.isEmpty())
    }

    @Test
    fun roomTrackedDatabaseInTransactionSuppressesInspectorSqlButRecordsFirstOpenAppCallbacks() {
        val fakeStmt = Proxy.newProxyInstance(
            SupportSQLiteStatement::class.java.classLoader,
            arrayOf(SupportSQLiteStatement::class.java),
        ) { proxy, method, _ ->
            when (method.name) {
                "executeUpdateDelete" -> {
                    val tok = SqliteHooks.beginStatement(proxy)
                    clock.addAndGet(3_000_000L)
                    SqliteHooks.end(tok)
                    1
                }
                "close" -> null
                else -> null
            }
        } as SupportSQLiteStatement
        val emptyCursor = Proxy.newProxyInstance(
            Cursor::class.java.classLoader,
            arrayOf(Cursor::class.java),
        ) { _, method, _ ->
            when (method.name) {
                "getColumnNames" -> arrayOf("id")
                "getColumnCount" -> 1
                "moveToNext" -> false
                "close" -> null
                else -> 0
            }
        } as Cursor
        val fakeSqlDb = Proxy.newProxyInstance(
            SupportSQLiteDatabase::class.java.classLoader,
            arrayOf(SupportSQLiteDatabase::class.java),
        ) { proxy, method, args ->
            when (method.name) {
                "query" -> {
                    val tok = SqliteHooks.beginQuery(proxy, args?.firstOrNull())
                    clock.addAndGet(3_000_000L)
                    SqliteHooks.end(tok)
                    emptyCursor
                }
                "compileStatement" -> {
                    SqliteHooks.onCompileStatement(args?.firstOrNull() as? String, fakeStmt)
                    fakeStmt
                }
                else -> null
            }
        } as SupportSQLiteDatabase

        class FakeOpenHelper(private val onFirstOpen: () -> Unit) : SupportSQLiteOpenHelper {
            var opened = false
            override val databaseName: String = "room_test.db"
            override fun setWriteAheadLoggingEnabled(enabled: Boolean) {}
            override val writableDatabase: SupportSQLiteDatabase
                get() {
                    if (!opened) {
                        opened = true
                        onFirstOpen()
                    }
                    return fakeSqlDb
                }
            override val readableDatabase: SupportSQLiteDatabase get() = writableDatabase
            override fun close() {
                opened = false
            }
        }

        class FakeRoomDb(
            private val onFirstOpen: () -> Unit,
            private val onTxSetup: () -> Unit,
        ) : RoomDatabase() {
            var openState = false
            private val helper = FakeOpenHelper {
                onFirstOpen()
                openState = true
            }
            override val openHelper: SupportSQLiteOpenHelper get() = helper
            override val isOpen: Boolean get() = openState
            override fun createInvalidationTracker(): InvalidationTracker = throw UnsupportedOperationException()
            override fun clearAllTables() {}
            override fun <V> runInTransaction(body: Callable<V>): V {
                if (!openState) {
                    helper.writableDatabase
                } else {
                    onTxSetup()
                }
                return body.call()
            }
        }

        val roomDb = FakeRoomDb(
            onFirstOpen = {
                // Simulates app RoomDatabase.Callback.onCreate, Migration.migrate, and onOpen SQL.
                for (sql in listOf(
                    "CREATE TABLE item (id INTEGER PRIMARY KEY, name TEXT)",
                    "ALTER TABLE item ADD COLUMN note TEXT",
                    "PRAGMA foreign_keys = ON",
                )) {
                    val tok = SqliteHooks.beginSql(fakeSqlDb, sql)
                    clock.addAndGet(3_000_000L)
                    SqliteHooks.end(tok)
                }
            },
            onTxSetup = {
                // Simulates Room's InvalidationTracker.syncTriggers() inside runInTransaction on an already-open DB.
                val tok = SqliteHooks.beginSql(fakeSqlDb, "CREATE TEMP TABLE IF NOT EXISTS room_table_modification_log (id INTEGER)")
                clock.addAndGet(3_000_000L)
                SqliteHooks.end(tok)
            },
        )
        val tracked = RoomTrackedDatabase(roomDb, auto = true)

        // 1. Never-opened database: first open records app onCreate/migration/onOpen SQL, while inspector SQL
        // inside block() (both direct SupportConnection calls and any nested SQLite hook calls) is suppressed.
        assertFalse(roomDb.isOpen)
        tracked.inTransaction { conn ->
            val rawInspectorTok = SqliteHooks.beginSql(fakeSqlDb, "SELECT * FROM sqlite_master")
            clock.addAndGet(3_000_000L)
            SqliteHooks.end(rawInspectorTok)
            conn.query("SELECT * FROM item WHERE secret = 'inspector'", emptyList())
            conn.queryConsole("SELECT * FROM item", 10)
            conn.updateDelete("UPDATE item SET name = 'edited' WHERE id = 1", emptyList())
        }
        val firstOpenSpans = ring.drain(16).spans
        assertEquals(
            listOf(
                "CREATE TABLE item (id INTEGER PRIMARY KEY, name TEXT)",
                "ALTER TABLE item ADD COLUMN note TEXT",
                "PRAGMA foreign_keys = ON",
            ),
            firstOpenSpans.map { it.name },
        )

        // 2. Already-open database: the outer inTransaction suppression wrap suppresses BOTH runInTransaction
        // setup SQL (InvalidationTracker.syncTriggers) AND inspector statements inside block().
        assertTrue(roomDb.isOpen)
        tracked.inTransaction { conn ->
            val rawInspectorTok = SqliteHooks.beginSql(fakeSqlDb, "PRAGMA table_info(`item`)")
            clock.addAndGet(3_000_000L)
            SqliteHooks.end(rawInspectorTok)
            conn.query("SELECT * FROM item", emptyList())
        }
        assertTrue(
            "Already-open inTransaction setup and inspector SQL must emit zero db spans",
            ring.drain(16).spans.isEmpty(),
        )

        // 3. App SQL immediately after inTransaction returns is still recorded normally.
        val appTok = SqliteHooks.beginQuery(fakeSqlDb, SimpleSQLiteQuery("SELECT * FROM item"))
        clock.addAndGet(3_000_000L)
        SqliteHooks.end(appTok)
        val afterSpans = ring.drain(16).spans
        assertEquals(1, afterSpans.size)
        assertEquals("SELECT * FROM item", afterSpans[0].name)
    }

    @Test
    fun glideCompletePathConcreteSingleRequestNeverStealsAnotherPendingStartOnSameTarget() {
        // Kills mutant N1: when target.getRequest() is a concrete com.bumptech.glide.request.SingleRequest
        // with no pending start (COMPLETE memory-cache fast path), popPending must return null immediately
        // instead of falling through to Priority 2 and stealing another request's pending start on the same target.
        val listener = GlideImageTracker.listenerForTest()
        val sameUrl = "https://cdn.example.com/hero.png"
        val inFlightReq = instantiateNamedSingleRequest()
        val completeReq = instantiateNamedSingleRequest()
        assertEquals("com.bumptech.glide.request.SingleRequest", inFlightReq.javaClass.name)
        assertEquals("com.bumptech.glide.request.SingleRequest", completeReq.javaClass.name)

        var activeRequest: GlideRequest = inFlightReq
        @Suppress("UNCHECKED_CAST")
        val sharedTarget = Proxy.newProxyInstance(
            Target::class.java.classLoader,
            arrayOf(Target::class.java),
        ) { _, method, _ ->
            if (method.name == "getRequest") activeRequest else null
        } as Target<Any>

        // Start inFlightReq on sharedTarget at t=0.
        ImageHooks.onGlideRequestStarted(inFlightReq, sharedTarget, sameUrl)
        clock.addAndGet(5_000_000L)

        // Now completeReq finishes via COMPLETE memory-cache fast path (never called onGlideRequestStarted)
        // on the SAME target with the SAME URL. It must emit zero spans and must NOT steal inFlightReq's start.
        activeRequest = completeReq
        listener.onResourceReady(FixedSizeDrawable(100, 100), sameUrl, sharedTarget, GlideDataSource.MEMORY_CACHE, true)
        assertTrue(
            "COMPLETE SingleRequest without pending start must emit zero spans and never steal",
            ring.drain(16).spans.isEmpty(),
        )

        // Now inFlightReq completes 10 ms later (15 ms total) and must still claim its original start.
        activeRequest = inFlightReq
        clock.addAndGet(10_000_000L)
        listener.onResourceReady(FixedSizeDrawable(100, 100), sameUrl, sharedTarget, GlideDataSource.REMOTE, true)
        val spans = ring.drain(16).spans
        assertEquals(1, spans.size)
        assertEquals(15_000_000L, spans[0].durNs)
        assertTrue(spans[0].name.contains("REMOTE"))
    }

    @Test
    fun sqliteFormatReplacesQuotedLiteralsEscapedQuotesHexBlobsAndTruncatedLiterals() {
        // Basic single-quoted literals, doubled '' escapes, and hex blobs.
        assertEquals(
            "SELECT * FROM u WHERE pw=?",
            SqliteSpanTracker.formatSqlName("SELECT * FROM u WHERE pw='hunter2'"),
        )
        assertEquals(
            "SELECT * FROM u WHERE pw=?",
            SqliteSpanTracker.formatSqlName("SELECT * FROM u WHERE pw='it''s secret'"),
        )
        assertEquals(
            "SELECT * FROM users WHERE name=? AND note=? AND empty=?",
            SqliteSpanTracker.formatSqlName("SELECT * FROM users WHERE name='O''Brien' AND note='it''s ''quoted''' AND empty=''"),
        )
        assertEquals(
            "INSERT INTO t VALUES (?, ?, ?)",
            SqliteSpanTracker.formatSqlName("INSERT INTO t VALUES (X'DEADBEEF', x'00', 'tail')"),
        )
        assertEquals(
            "SELECT * FROM u WHERE email = ? AND auth_token = ?",
            SqliteSpanTracker.formatSqlName("SELECT * FROM u WHERE email = 'alice@example.com' AND auth_token = 'eyJhbGciOi.payload.sig'"),
        )

        // Double-quoted tokens (Android SQLite accepts "..." as string literals) are replaced with '?' including "" escapes.
        assertEquals(
            "SELECT * FROM u WHERE pw=?",
            SqliteSpanTracker.formatSqlName("SELECT * FROM u WHERE pw=\"hunter2\""),
        )
        assertEquals(
            "SELECT ? AS n FROM u WHERE pw=? AND x=1",
            SqliteSpanTracker.formatSqlName("SELECT \"o'neil\" AS n FROM u WHERE pw='hunter2' AND x=1"),
        )
        assertEquals(
            "SELECT ? FROM u WHERE pw=?",
            SqliteSpanTracker.formatSqlName("SELECT \"a\"\"b'c\" FROM u WHERE pw=\"d\"\"e\""),
        )

        // Comments (-- and /* */) containing apostrophes are stripped without throwing quote tracking out of step.
        assertEquals(
            "SELECT * FROM u WHERE pw=? AND id=1",
            SqliteSpanTracker.formatSqlName("/* user's lookup */ SELECT * FROM u WHERE pw='hunter2' AND id=1"),
        )
        assertEquals(
            "SELECT 1 UPDATE u SET pw=? WHERE id=2",
            SqliteSpanTracker.formatSqlName("SELECT 1 -- don't\nUPDATE u SET pw='hunter2' WHERE id=2"),
        )
        assertEquals(
            "SELECT 1 UPDATE u SET pw=? WHERE id=2",
            SqliteSpanTracker.formatSqlName("SELECT 1 -- don't\r\nUPDATE u SET pw='hunter2' WHERE id=2"),
        )
        assertEquals(
            "SELECT 1 WHERE x=1",
            SqliteSpanTracker.formatSqlName("SELECT 1--note\r\nWHERE x=1"),
        )
        // SQLite ends `--` comments only at `\n` (not at a lone `\r`).
        val loneCrComment = SqliteSpanTracker.formatSqlName("SELECT 1 -- note\r it's 'hunter2'\nWHERE x=1")
        assertEquals("SELECT 1 WHERE x=1", loneCrComment)
        assertFalse(loneCrComment.contains("hunter2"))
        assertEquals(
            "SELECT 1",
            SqliteSpanTracker.formatSqlName("SELECT/*c*/1"),
        )

        // Backtick and bracket identifiers containing apostrophes stay intact without breaking following literals.
        assertEquals(
            "SELECT `it's` FROM u WHERE pw=? LIMIT 1",
            SqliteSpanTracker.formatSqlName("SELECT `it's` FROM u WHERE pw='hunter2' LIMIT 1"),
        )
        assertEquals(
            "SELECT `col``name` FROM u WHERE pw=?",
            SqliteSpanTracker.formatSqlName("SELECT `col``name` FROM u WHERE pw='hunter2'"),
        )
        assertEquals(
            "SELECT [it's] FROM u WHERE pw=? LIMIT 1",
            SqliteSpanTracker.formatSqlName("SELECT [it's] FROM u WHERE pw='hunter2' LIMIT 1"),
        )

        // Numeric literals are kept per docs.
        assertEquals(
            "SELECT * FROM cards WHERE number=4111111111111111 AND cvv=123",
            SqliteSpanTracker.formatSqlName("SELECT * FROM cards WHERE number=4111111111111111 AND cvv=123"),
        )

        // Standard SQLite does not use backslash escaping in string literals (a trailing '\' before closing quote
        // terminates the literal cleanly so subsequent literals never leak).
        assertEquals(
            "SELECT * FROM u WHERE path=? AND pw=?",
            SqliteSpanTracker.formatSqlName("SELECT * FROM u WHERE path='C:\\' AND pw='hunter2'"),
        )
        val backslashProbe = SqliteSpanTracker.formatSqlName("SELECT * FROM u WHERE pw='a\\'b' AND token='zzz'")
        assertTrue(backslashProbe.startsWith("SELECT * FROM u WHERE pw=?"))

        // Long single-quoted literal crossing 256 chars is replaced with '?' BEFORE truncation.
        assertEquals(
            "SELECT * FROM t WHERE a = ? AND b = ?",
            SqliteSpanTracker.formatSqlName("SELECT * FROM t WHERE a = '${"s".repeat(300)}' AND b = 'secret'"),
        )
        val prefix = "SELECT " + "col_name_".repeat(23) + "id FROM users WHERE secret = "
        val crossBoundary = SqliteSpanTracker.formatSqlName("$prefix'super_secret_token_crossing_256' AND extra_col = 1")
        assertTrue("Length must not exceed MAX_SPAN_NAME_CHARS", crossBoundary.length <= MAX_SPAN_NAME_CHARS)
        assertFalse("Secret literal must not leak at boundary: $crossBoundary", crossBoundary.contains("super_secret"))
        assertTrue("Expected '?' placeholder in: $crossBoundary", crossBoundary.contains("secret = ?"))

        // Huge (>16 KiB) or unterminated single/double-quoted literals never leak any character.
        assertEquals("SELECT ?\u2026", SqliteSpanTracker.formatSqlName("SELECT '${"q".repeat(20_000)}'"))
        val hugeSecret = "TOPSECRET_" + "X".repeat(20_000)
        val hugeFormatted = SqliteSpanTracker.formatSqlName("INSERT INTO vault VALUES ('$hugeSecret')")
        assertFalse("Huge literal must not leak: $hugeFormatted", hugeFormatted.contains("TOPSECRET"))
        assertFalse("Huge literal must not leak payload: $hugeFormatted", hugeFormatted.contains("XXXX"))
        assertTrue("Huge literal must become '?': $hugeFormatted", hugeFormatted.startsWith("INSERT INTO vault VALUES (?"))

        val unterminatedSingle = SqliteSpanTracker.formatSqlName("SELECT * FROM users WHERE pwd = 'unterminated_secret")
        assertFalse("Unterminated literal must not leak: $unterminatedSingle", unterminatedSingle.contains("unterminated_secret"))
        assertEquals("SELECT * FROM users WHERE pwd = ?\u2026", unterminatedSingle)

        val unterminatedDouble = SqliteSpanTracker.formatSqlName("SELECT * FROM users WHERE pwd = \"unterminated_secret")
        assertFalse("Unterminated double-quoted token must not leak: $unterminatedDouble", unterminatedDouble.contains("unterminated_secret"))
        assertEquals("SELECT * FROM users WHERE pwd = ?\u2026", unterminatedDouble)

        // Unterminated block comments and comments cut off by truncation or the 16 KiB scan limit never leak.
        assertEquals("SQLite", SqliteSpanTracker.formatSqlName("/* unterminated 'hunter2'"))
        val unterminatedBlock = SqliteSpanTracker.formatSqlName("SELECT * FROM u /* unterminated 'hunter2'")
        assertEquals("SELECT * FROM u\u2026", unterminatedBlock)
        assertFalse(unterminatedBlock.contains("hunter2"))

        val hugeBlockComment = SqliteSpanTracker.formatSqlName("SELECT * FROM u /* ${"c".repeat(20_000)} */ WHERE pw='hunter2'")
        assertEquals("SELECT * FROM u\u2026", hugeBlockComment)
        assertFalse(hugeBlockComment.contains("hunter2"))
        assertFalse(hugeBlockComment.contains("ccc"))

        val hugeLineComment = SqliteSpanTracker.formatSqlName("SELECT 1 -- ${"z".repeat(20_000)}\nUPDATE u SET pw='hunter2'")
        assertEquals("SELECT 1\u2026", hugeLineComment)
        assertFalse(hugeLineComment.contains("hunter2"))
        assertFalse(hugeLineComment.contains("zzz"))

        val commentAcross256 = SqliteSpanTracker.formatSqlName(
            "SELECT " + "col_name_".repeat(24) + "/* hidden 'secret_in_comment' */ id FROM u WHERE pw='hunter2'",
        )
        assertTrue(commentAcross256.length <= MAX_SPAN_NAME_CHARS)
        assertFalse(commentAcross256.contains("secret_in_comment"))
        assertFalse(commentAcross256.contains("hunter2"))

        // Unterminated backtick or bracket identifiers never leak a following literal.
        val unterminatedBacktick = SqliteSpanTracker.formatSqlName("SELECT `unterminated 'hunter2'")
        assertEquals("SELECT\u2026", unterminatedBacktick)
        assertFalse(unterminatedBacktick.contains("hunter2"))
        val unterminatedBracket = SqliteSpanTracker.formatSqlName("SELECT [unterminated 'hunter2'")
        assertEquals("SELECT\u2026", unterminatedBracket)
        assertFalse(unterminatedBracket.contains("hunter2"))
    }

    @Test
    fun asyncImageAndTaskSpansCarryAsyncFlagOnWireWhileSyncSpansOmitIt() {
        onMainThread = true
        visitId = 15

        // Synchronous DB span on main thread.
        val dbTok = SqliteHooks.beginSql(Any(), "SELECT id FROM items")
        clock.addAndGet(2_000_000L)
        SqliteHooks.end(dbTok)

        // Glide async image span started on main.
        val glideListener = GlideImageTracker.listenerForTest()
        val glideReq = fakeGlideRequest()
        val glideTarget = fakeGlideTarget(glideReq)
        ImageHooks.onGlideRequestStarted(glideReq, glideTarget, "https://cdn.example.com/async-flag.webp")

        // Coil 2 async image span started on main.
        val coil2Factory = ImageHooks.wrapCoil2EventListenerFactory(null) as Coil2EventListener.Factory
        val coil2Req = Coil2ImageRequest.Builder(FakeContext()).data("https://cdn.example.com/c2.webp").build()
        val coil2Listener = coil2Factory.create(coil2Req)
        coil2Listener.onStart(coil2Req)

        // Coil 3 async image span started on main.
        val coil3Factory = ImageHooks.wrapCoil3EventListenerFactory(null) as Coil3EventListener.Factory
        val coil3Req = Coil3ImageRequest.Builder(FakeContext()).data("https://cdn.example.com/c3.webp").build()
        val coil3Listener = coil3Factory.create(coil3Req)
        coil3Listener.onStart(coil3Req)

        // Generic async task span started on main overlapping a synchronous method span.
        val asyncTaskTok = recorder.beginSpan(SpanKind.TASK, "PrefetchTask", lib = "com.example.lib:prefetch", async = true)
        assertNotNull(asyncTaskTok)
        clock.addAndGet(1_000_000L)
        ring.recordMethodSpan(42, clock.get(), 2_000_000L)
        clock.addAndGet(3_000_000L)

        glideListener.onResourceReady(
            FixedSizeDrawable(120, 80),
            "https://cdn.example.com/async-flag.webp",
            glideTarget,
            GlideDataSource.REMOTE,
            true,
        )
        coil2Listener.onCancel(coil2Req)
        coil3Listener.onCancel(coil3Req)
        recorder.endSpan(asyncTaskTok)

        // Blocking main-thread API span (OkHttp execute() / HttpURLConnection on main) stays non-async on wire
        // and still parents nested synchronous main-thread work.
        clock.addAndGet(1_000_000L)
        val mainApiTok = recorder.beginSpan(SpanKind.API, "GET /blocking-main", lib = "com.squareup.okhttp3:okhttp", async = true)
        assertNotNull(mainApiTok)
        clock.addAndGet(1_000_000L)
        ring.recordMethodSpan(43, clock.get(), 2_000_000L)
        clock.addAndGet(3_000_000L)
        recorder.endSpan(mainApiTok)

        // Worker-thread API span keeps async=true on wire.
        onMainThread = false
        currentTid = 4120
        val workerApiTok = recorder.beginSpan(SpanKind.API, "GET /worker", lib = "com.squareup.okhttp3:okhttp", async = true)
        assertNotNull(workerApiTok)
        clock.addAndGet(2_000_000L)
        recorder.endSpan(workerApiTok)

        val drained = ring.drain(16).spans
        assertEquals(9, drained.size)
        val byKind = drained.groupBy { it.kind }

        val imageSpans = byKind.getValue(SpanKind.IMAGE)
        assertEquals(3, imageSpans.size)
        for (span in imageSpans) {
            assertTrue("Expected async=true for ${span.name}", span.async)
            assertNull("Async image span must stay unparented", span.parent)
        }

        val taskSpan = byKind.getValue(SpanKind.TASK).single()
        assertTrue("Expected async=true for async task span", taskSpan.async)
        assertNull("Async task span must stay unparented", taskSpan.parent)

        val apiSpans = byKind.getValue(SpanKind.API)
        val mainApiSpan = apiSpans.single { it.name == "GET /blocking-main" }
        val workerApiSpan = apiSpans.single { it.name == "GET /worker" }
        assertFalse("Blocking main-thread API span must not be marked async", mainApiSpan.async)
        assertTrue("Worker-thread API span must be marked async", workerApiSpan.async)

        val dbSpan = byKind.getValue(SpanKind.DB).single()
        assertFalse("Sync DB span must not be marked async", dbSpan.async)

        val methodSpans = byKind.getValue(SpanKind.METHOD)
        assertEquals(2, methodSpans.size)
        val methodUnderAsyncTask = methodSpans.single { it.name == "#42" }
        val methodUnderMainApi = methodSpans.single { it.name == "#43" }
        assertFalse("Sync method span must not be marked async", methodUnderAsyncTask.async)
        assertNull("Sync method span must not be parented under overlapping async task", methodUnderAsyncTask.parent)
        assertFalse("Sync method span must not be marked async", methodUnderMainApi.async)
        assertEquals("Sync method span inside blocking main-thread API should parent under it", mainApiSpan.id, methodUnderMainApi.parent)

        // Wire JSON emits `"async":true` for async spans and omits `"async"` for synchronous spans.
        val line = DeviceMessages.spans(ClockAnchor(clock.get(), 1_792_516_397_500L), seq = 1, dropped = 0, spans = drained)
        @Suppress("UNCHECKED_CAST")
        val parsed = (TestJson.parse(line) as Map<String, Any?>)["spans"] as List<Map<String, Any?>>
        val asyncWire = parsed.filter {
            it["kind"] == "image" || it["kind"] == "task" || it["name"] == "GET /worker"
        }
        assertEquals(5, asyncWire.size)
        for (entry in asyncWire) {
            assertEquals("Expected wire async:true on ${entry["name"]}", true, entry["async"])
        }
        val syncWire = parsed.filter {
            it["kind"] == "db" || it["kind"] == "method" || it["name"] == "GET /blocking-main"
        }
        assertEquals(4, syncWire.size)
        for (entry in syncWire) {
            assertFalse("Expected sync span ${entry["name"]} to omit async key", entry.containsKey("async"))
        }
    }

    private fun instantiateNamedSingleRequest(): GlideRequest {
        val classBytes = cachedSingleRequestBytes
        val loader = object : ClassLoader(GlideRequest::class.java.classLoader) {
            override fun loadClass(name: String, resolve: Boolean): Class<*> {
                if (name == "com.bumptech.glide.request.SingleRequest") {
                    val defined = defineClass(name, classBytes, 0, classBytes.size)
                    if (resolve) resolveClass(defined)
                    return defined
                }
                return super.loadClass(name, resolve)
            }
        }
        return loader.loadClass("com.bumptech.glide.request.SingleRequest").getDeclaredConstructor().newInstance() as GlideRequest
    }

    companion object {
        private val cachedSingleRequestBytes: ByteArray by lazy {
            val tempDir = Files.createTempDirectory("lionscope-single-request-test").toFile()
            try {
                val pkgDir = File(tempDir, "com/bumptech/glide/request").apply { mkdirs() }
                val src = File(pkgDir, "SingleRequest.java")
                src.writeText(
                    """
                    package com.bumptech.glide.request;
                    public final class SingleRequest implements Request {
                        @Override public void begin() {}
                        @Override public void clear() {}
                        @Override public void pause() {}
                        @Override public boolean isRunning() { return false; }
                        @Override public boolean isComplete() { return false; }
                        @Override public boolean isCleared() { return false; }
                        @Override public boolean isAnyResourceSet() { return false; }
                        @Override public boolean isEquivalentTo(Request other) { return this == other; }
                    }
                    """.trimIndent(),
                )
                val javac = File(System.getProperty("java.home"), "bin/javac").absolutePath
                val cp = System.getProperty("java.class.path")
                val proc = ProcessBuilder(javac, "-cp", cp, "-d", tempDir.absolutePath, src.absolutePath)
                    .redirectErrorStream(true)
                    .start()
                val out = proc.inputStream.bufferedReader().readText()
                val rc = proc.waitFor()
                assertEquals("SingleRequest test double must compile:\n$out", 0, rc)
                File(pkgDir, "SingleRequest.class").readBytes()
            } finally {
                tempDir.deleteRecursively()
            }
        }
    }

    private fun fakeGlideRequest(): GlideRequest = Proxy.newProxyInstance(
        GlideRequest::class.java.classLoader,
        arrayOf(GlideRequest::class.java),
    ) { _, method, _ ->
        when (method.returnType) {
            java.lang.Boolean.TYPE -> false
            else -> null
        }
    } as GlideRequest

    @Suppress("UNCHECKED_CAST")
    private fun fakeGlideTarget(request: GlideRequest?): Target<Any> = Proxy.newProxyInstance(
        Target::class.java.classLoader,
        arrayOf(Target::class.java),
    ) { _, method, _ ->
        if (method.name == "getRequest") request else null
    } as Target<Any>

    private class FakeTraceBridge(private val enabled: Boolean) : TraceBridge {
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

    private class FixedSizeDrawable(
        private val w: Int,
        private val h: Int,
    ) : Drawable() {
        override fun getIntrinsicWidth(): Int = w
        override fun getIntrinsicHeight(): Int = h
        override fun draw(canvas: Canvas) {}
        override fun setAlpha(alpha: Int) {}
        override fun setColorFilter(colorFilter: ColorFilter?) {}
        @Deprecated("Deprecated in Android API")
        override fun getOpacity(): Int = PixelFormat.OPAQUE
    }

    private class FakeCoil3Image(
        override val width: Int,
        override val height: Int,
    ) : Coil3Image {
        override val size: Long = (width * height * 4).toLong()
        override val shareable: Boolean = true
        override fun draw(canvas: Canvas) {}
    }

    private class FakeContext : android.content.ContextWrapper(null) {
        override fun getApplicationContext(): Context = this
    }
}
