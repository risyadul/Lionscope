package io.github.risyadul.lionscope

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * An app without Compose: the SDK's classes, loaded where `androidx.compose.*` does not exist, skip Compose tracer
 * installation and never load [ComposeTracerInstaller] or [LionscopeCompositionTracer].
 */
class NoComposeTracerTest {

    private class WithoutCompose(parent: ClassLoader) : ClassLoader(parent) {
        val loaded = ArrayList<String>()

        override fun loadClass(name: String, resolve: Boolean): Class<*> = synchronized(this) {
            if (name.startsWith("androidx.compose.")) throw ClassNotFoundException(name)
            if (!name.startsWith(PACKAGE)) return super.loadClass(name, resolve)
            findLoadedClass(name) ?: define(name)
        }

        private fun define(name: String): Class<*> {
            val bytes = parent.getResourceAsStream(name.replace('.', '/') + ".class")?.use { it.readBytes() }
                ?: throw ClassNotFoundException(name)
            loaded += name
            return defineClass(name, bytes, 0, bytes.size)
        }
    }

    @Test
    fun anAppWithoutComposeSkipsTracerInstallationAndNeverLoadsComposeClasses() {
        val loader = WithoutCompose(javaClass.classLoader!!)
        val supportClass = loader.loadClass("${PACKAGE}ComposeTracerSupport")
        assertTrue(supportClass.classLoader === loader)
        val instance = supportClass.getField("INSTANCE").get(null)

        val recorderClass = loader.loadClass("${PACKAGE}probe.TimelineRecorder")
        val recorderCompanion = recorderClass.getField("Companion").get(null)
        val sharedRecorder = recorderCompanion.javaClass.getMethod("getShared").invoke(recorderCompanion)

        val install = supportClass.declaredMethods.first { it.name == "install" && it.parameterCount == 7 }
        val classExists: (String) -> Boolean = { name ->
            try {
                Class.forName(name, false, loader)
                true
            } catch (_: ClassNotFoundException) {
                false
            }
        }
        val libraryForClass: (String) -> String? = { null }
        val isAvailable: () -> Boolean = { false }
        val onWarning: (String) -> Unit = {}

        val result = install.invoke(
            instance,
            "com.example.nocmp",
            sharedRecorder,
            classExists,
            libraryForClass,
            isAvailable,
            null,
            onWarning,
        ) as Boolean
        assertFalse(result)
        assertTrue(
            "Compose-linked tracer classes must not load without Compose runtime, loaded=${loader.loaded}",
            loader.loaded.none {
                it.startsWith("${PACKAGE}ComposeTracerInstaller") ||
                    it.startsWith("${PACKAGE}LionscopeCompositionTracer")
            },
        )
    }

    private companion object {
        const val PACKAGE = "io.github.risyadul.lionscope."
    }
}
