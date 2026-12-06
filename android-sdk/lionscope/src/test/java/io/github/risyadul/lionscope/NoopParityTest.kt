package io.github.risyadul.lionscope

import io.github.risyadul.lionscope.hooks.ImageHooks
import io.github.risyadul.lionscope.hooks.InflateHooks
import io.github.risyadul.lionscope.hooks.NavHooks
import io.github.risyadul.lionscope.hooks.OkHttpHooks
import io.github.risyadul.lionscope.hooks.RoomHooks
import io.github.risyadul.lionscope.hooks.SqliteHooks
import io.github.risyadul.lionscope.hooks.UrlHooks
import io.github.risyadul.lionscope.probe.Probe
import okhttp3.Interceptor
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.Assert.assertEquals
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.io.InputStream
import java.lang.reflect.Modifier
import java.net.InetAddress
import java.net.Proxy
import java.net.URL
import java.net.URLClassLoader
import java.net.URLConnection

/**
 * `lionscope-noop` must keep the debug artifact's public API, so release builds compile against it unchanged. Its
 * compiled classes (same package and names) are loaded in their own class loader; everything else (Android, Kotlin,
 * OkHttp) comes from this test's classpath, so the no-op interceptor runs in a real OkHttp client.
 */
class NoopParityTest {

    private val noopLoader: ClassLoader by lazy {
        val raw = checkNotNull(System.getProperty("lionscope.noopClasses")) { "run via Gradle" }
        val dirs = raw.split(File.pathSeparator).filter { it.isNotBlank() }.map(::File)
        assertTrue(
            "no-op classes missing in $dirs",
            dirs.any { File(it, "io/github/risyadul/lionscope/Lionscope.class").isFile },
        )
        val urls = dirs.map { it.toURI().toURL() }.toTypedArray()
        val parent = javaClass.classLoader
        object : URLClassLoader(urls, parent) {
            override fun loadClass(name: String, resolve: Boolean): Class<*> = synchronized(this) {
                if (!name.startsWith(PACKAGE)) return super.loadClass(name, resolve)
                findLoadedClass(name) ?: findClass(name)
            }
        }
    }

    /** Public members as Kotlin callers see them (`internal` ones compile to public methods with a `$module` suffix). */
    private fun publicApi(type: Class<*>): Set<String> {
        val methods = type.declaredMethods.filter { Modifier.isPublic(it.modifiers) && !it.isSynthetic && '$' !in it.name }
            .map { method -> "fun ${method.name}(${method.parameterTypes.joinToString { it.name }}): ${method.returnType.name}" }
        val fields = type.declaredFields.filter { Modifier.isPublic(it.modifiers) && !it.isSynthetic }
            .map { "val ${it.name}: ${it.type.name}" }
        return (methods + fields).toSet()
    }

    @Test
    fun theNoopArtifactHasTheSamePublicApi() {
        val noop = noopLoader.loadClass("$PACKAGE.Lionscope")
        assertTrue(noop.classLoader === noopLoader)
        val api = publicApi(Lionscope::class.java)
        assertTrue(api.contains("fun okHttpInterceptor(): okhttp3.Interceptor"))
        assertTrue(api.contains("fun trackDatabase(java.lang.String, androidx.room.RoomDatabase): void"))
        assertTrue(api.contains("fun reportFullyDrawn(): void"))
        assertTrue(api.contains("fun markStartupMilestone(java.lang.String): void"))
        assertEquals(api, publicApi(noop))
    }

    @Test
    fun theNoopArtifactHasTheSameProbeAndHookAbi() {
        val abiClasses = listOf(
            Probe::class.java to "$PACKAGE.probe.Probe",
            OkHttpHooks::class.java to "$PACKAGE.hooks.OkHttpHooks",
            UrlHooks::class.java to "$PACKAGE.hooks.UrlHooks",
            RoomHooks::class.java to "$PACKAGE.hooks.RoomHooks",
            NavHooks::class.java to "$PACKAGE.hooks.NavHooks",
            SqliteHooks::class.java to "$PACKAGE.hooks.SqliteHooks",
            InflateHooks::class.java to "$PACKAGE.hooks.InflateHooks",
            ImageHooks::class.java to "$PACKAGE.hooks.ImageHooks",
        )
        for ((debugClass, className) in abiClasses) {
            val noopClass = noopLoader.loadClass(className)
            assertTrue("expected noop class loader for $className", noopClass.classLoader === noopLoader)
            assertEquals("ABI mismatch for $className", publicApi(debugClass), publicApi(noopClass))
        }

        val probeApi = publicApi(Probe::class.java)
        assertEquals(
            setOf(
                "val OFF: long",
                "fun i(): long",
                "fun o(long, int): void",
                "fun ci(): long",
                "fun co(long, int): void",
            ),
            probeApi,
        )
        assertEquals(
            setOf(
                "fun interceptors(java.lang.Object, java.util.List): java.util.List",
                "fun markExcluded(java.lang.Object): void",
                "fun onNewBuilder(java.lang.Object, java.lang.Object): void",
                "fun onBuild(java.lang.Object, java.lang.Object): void",
            ),
            publicApi(OkHttpHooks::class.java),
        )
        assertEquals(
            setOf(
                "fun openConnection(java.net.URL): java.net.URLConnection",
                "fun openConnection(java.net.URL, java.net.Proxy): java.net.URLConnection",
                "fun openStream(java.net.URL): java.io.InputStream",
            ),
            publicApi(UrlHooks::class.java),
        )
        assertEquals(
            setOf("fun built(java.lang.Object): void"),
            publicApi(RoomHooks::class.java),
        )
        assertEquals(
            setOf("fun created(java.lang.Object): void"),
            publicApi(NavHooks::class.java),
        )
        assertEquals(
            setOf(
                "fun onCompileStatement(java.lang.String, java.lang.Object): void",
                "fun beginQuery(java.lang.Object, java.lang.Object): java.lang.Object",
                "fun beginSql(java.lang.Object, java.lang.String): java.lang.Object",
                "fun beginInsert(java.lang.Object, java.lang.String): java.lang.Object",
                "fun beginStatement(java.lang.Object): java.lang.Object",
                "fun end(java.lang.Object): void",
            ),
            publicApi(SqliteHooks::class.java),
        )
        assertEquals(
            setOf(
                "fun inflate(android.view.LayoutInflater, int, android.view.ViewGroup): android.view.View",
                "fun inflate(android.view.LayoutInflater, int, android.view.ViewGroup, boolean): android.view.View",
                "fun inflate(android.view.LayoutInflater, org.xmlpull.v1.XmlPullParser, android.view.ViewGroup): android.view.View",
                "fun inflate(android.view.LayoutInflater, org.xmlpull.v1.XmlPullParser, android.view.ViewGroup, boolean): android.view.View",
                "fun setContentView(android.app.Activity, int): void",
                "fun setContentView(android.app.Activity, android.view.View): void",
                "fun setContentView(android.app.Activity, android.view.View, android.view.ViewGroup\$LayoutParams): void",
            ),
            publicApi(InflateHooks::class.java),
        )
        assertEquals(
            setOf(
                "fun onGlideBuild(java.lang.Object): void",
                "fun onGlideRequestStarted(java.lang.Object, java.lang.Object, java.lang.Object): void",
                "fun onGlideRequestCancelled(java.lang.Object, java.lang.Object): void",
                "fun wrapCoil2EventListenerFactory(java.lang.Object): java.lang.Object",
                "fun wrapCoil3EventListenerFactory(java.lang.Object): java.lang.Object",
            ),
            publicApi(ImageHooks::class.java),
        )
    }

    @Test
    fun theNoopProbeAndHookStubsDegradeSafely() {
        val noopProbe = noopLoader.loadClass("$PACKAGE.probe.Probe")
        assertEquals(Probe.OFF, noopProbe.getField("OFF").getLong(null))
        assertEquals(Probe.OFF, noopProbe.getMethod("i").invoke(null))
        assertEquals(Probe.OFF, noopProbe.getMethod("ci").invoke(null))
        noopProbe.getMethod("o", Long::class.javaPrimitiveType, Int::class.javaPrimitiveType).invoke(null, Probe.OFF, 42)
        noopProbe.getMethod("co", Long::class.javaPrimitiveType, Int::class.javaPrimitiveType).invoke(null, Probe.OFF, 42)

        val noopOkHttp = noopLoader.loadClass("$PACKAGE.hooks.OkHttpHooks")
        val list = listOf("a", "b")
        assertSame(list, noopOkHttp.getMethod("interceptors", Any::class.java, List::class.java).invoke(null, Any(), list))
        noopOkHttp.getMethod("markExcluded", Any::class.java).invoke(null, Any())
        noopOkHttp.getMethod("onNewBuilder", Any::class.java, Any::class.java).invoke(null, Any(), Any())
        noopOkHttp.getMethod("onBuild", Any::class.java, Any::class.java).invoke(null, Any(), Any())
        assertSame(list, OkHttpHooks.interceptors(Any(), list))
        OkHttpHooks.markExcluded(Any())
        OkHttpHooks.onNewBuilder(Any(), Any())
        OkHttpHooks.onBuild(Any(), Any())
        OkHttpAutoCapture.clearCache()

        val noopRoom = noopLoader.loadClass("$PACKAGE.hooks.RoomHooks")
        noopRoom.getMethod("built", Any::class.java).invoke(null, Any())
        RoomHooks.built(Any())

        val noopNav = noopLoader.loadClass("$PACKAGE.hooks.NavHooks")
        noopNav.getMethod("created", Any::class.java).invoke(null, Any())
        NavHooks.created(Any())

        val noopSqlite = noopLoader.loadClass("$PACKAGE.hooks.SqliteHooks")
        noopSqlite.getMethod("onCompileStatement", String::class.java, Any::class.java).invoke(null, "SELECT 1", Any())
        assertEquals(null, noopSqlite.getMethod("beginQuery", Any::class.java, Any::class.java).invoke(null, Any(), Any()))
        assertEquals(null, noopSqlite.getMethod("beginSql", Any::class.java, String::class.java).invoke(null, Any(), "SELECT 1"))
        assertEquals(null, noopSqlite.getMethod("beginInsert", Any::class.java, String::class.java).invoke(null, Any(), "items"))
        assertEquals(null, noopSqlite.getMethod("beginStatement", Any::class.java).invoke(null, Any()))
        noopSqlite.getMethod("end", Any::class.java).invoke(null, null as Any?)
        SqliteHooks.onCompileStatement("SELECT 1", Any())
        SqliteHooks.end(SqliteHooks.beginSql(Any(), "SELECT 1"))

        val noopImage = noopLoader.loadClass("$PACKAGE.hooks.ImageHooks")
        val markerFactory = Any()
        noopImage.getMethod("onGlideBuild", Any::class.java).invoke(null, Any())
        noopImage.getMethod("onGlideRequestStarted", Any::class.java, Any::class.java, Any::class.java)
            .invoke(null, Any(), Any(), "https://example.com/a.png")
        noopImage.getMethod("onGlideRequestCancelled", Any::class.java, Any::class.java)
            .invoke(null, Any(), Any())
        assertSame(
            markerFactory,
            noopImage.getMethod("wrapCoil2EventListenerFactory", Any::class.java).invoke(null, markerFactory),
        )
        assertSame(
            markerFactory,
            noopImage.getMethod("wrapCoil3EventListenerFactory", Any::class.java).invoke(null, markerFactory),
        )
        ImageHooks.onGlideBuild(Any())
        ImageHooks.onGlideRequestStarted(Any(), Any(), "https://example.com/a.png")
        ImageHooks.onGlideRequestCancelled(Any(), Any())

        val server = MockWebServer().apply { start(InetAddress.getByName("127.0.0.1"), 0) }
        try {
            server.enqueue(MockResponse().setBody("noop-url"))
            server.enqueue(MockResponse().setBody("noop-proxy"))
            server.enqueue(MockResponse().setBody("noop-stream"))
            server.enqueue(MockResponse().setBody("debug-url"))
            server.enqueue(MockResponse().setBody("debug-stream"))

            val url = server.url("/ping").toUrl()
            val noopUrl = noopLoader.loadClass("$PACKAGE.hooks.UrlHooks")
            val conn1 = noopUrl.getMethod("openConnection", URL::class.java).invoke(null, url) as URLConnection
            assertEquals("noop-url", conn1.getInputStream().bufferedReader().use { it.readText() })

            val conn2 = noopUrl.getMethod("openConnection", URL::class.java, Proxy::class.java)
                .invoke(null, url, Proxy.NO_PROXY) as URLConnection
            assertEquals("noop-proxy", conn2.getInputStream().bufferedReader().use { it.readText() })

            val stream1 = noopUrl.getMethod("openStream", URL::class.java).invoke(null, url) as InputStream
            assertEquals("noop-stream", stream1.bufferedReader().use { it.readText() })

            assertEquals("debug-url", UrlHooks.openConnection(url).getInputStream().bufferedReader().use { it.readText() })
            assertEquals("debug-stream", UrlHooks.openStream(url).bufferedReader().use { it.readText() })
        } finally {
            server.shutdown()
        }
    }

    @Test
    fun theNoopInterceptorPassesRequestsThroughUnchanged() {
        val noop = noopLoader.loadClass("$PACKAGE.Lionscope")
        val instance = noop.getField("INSTANCE").get(null)
        val interceptor = noop.getMethod("okHttpInterceptor").invoke(instance) as Interceptor
        assertTrue(interceptor === noop.getMethod("okHttpInterceptor").invoke(instance)) // One per process.

        val server = MockWebServer().apply { start(InetAddress.getByName("127.0.0.1"), 0) }
        try {
            server.enqueue(MockResponse().setResponseCode(418).setBody("teapot").setHeader("X-Real", "1"))
            val client = OkHttpClient.Builder().addInterceptor(interceptor).build()
            val request = Request.Builder().url(server.url("/v1/items?token=abc")).header("Authorization", "Bearer abc").build()
            client.newCall(request).execute().use { response ->
                assertEquals(418, response.code)
                assertEquals("1", response.header("X-Real"))
                assertEquals("teapot", response.body!!.string())
            }
            val received = server.takeRequest()
            assertEquals("/v1/items?token=abc", received.path)
            assertEquals("Bearer abc", received.getHeader("Authorization"))
        } finally {
            server.shutdown()
        }
    }

    private companion object {
        const val PACKAGE = "io.github.risyadul.lionscope"
    }
}
