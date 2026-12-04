package spike.plugin

import com.android.build.api.instrumentation.AsmClassVisitorFactory
import com.android.build.api.instrumentation.ClassContext
import com.android.build.api.instrumentation.ClassData
import com.android.build.api.instrumentation.FramesComputationMode
import com.android.build.api.instrumentation.InstrumentationParameters
import com.android.build.api.instrumentation.InstrumentationScope
import com.android.build.api.variant.ApplicationAndroidComponentsExtension
import java.io.File
import java.util.concurrent.ConcurrentHashMap
import java.util.zip.ZipFile
import org.gradle.api.Plugin
import org.gradle.api.Project
import org.gradle.api.file.ConfigurableFileCollection
import org.gradle.api.provider.ListProperty
import org.gradle.api.provider.Property
import org.gradle.api.tasks.Classpath
import org.gradle.api.tasks.Input
import org.objectweb.asm.ClassReader
import org.objectweb.asm.ClassVisitor
import org.objectweb.asm.MethodVisitor
import org.objectweb.asm.Opcodes

val DEFAULT_SKIP = listOf(
    "spike.probe.", "java.", "javax.", "sun.", "kotlin.", "kotlinx.coroutines.",
    "androidx.compose.runtime.", "androidx.collection.",
)

class SpikeTracePlugin : Plugin<Project> {
    override fun apply(project: Project) {
        project.plugins.withId("com.android.application") {
            val ac = project.extensions.getByType(ApplicationAndroidComponentsExtension::class.java)
            val p = project.providers
            val enabled = p.gradleProperty("spike.instrument").map(String::toBoolean).getOrElse(true)
            val trace = p.gradleProperty("spike.trace").map(String::toBoolean).orElse(true)
            val net = p.gradleProperty("spike.net").map(String::toBoolean).orElse(true)
            val extraSkip = p.gradleProperty("spike.skip").map { it.split(',').filter(String::isNotBlank) }.orElse(emptyList())
            val scope = if (p.gradleProperty("spike.scope").orNull == "project") InstrumentationScope.PROJECT else InstrumentationScope.ALL
            if (!enabled) return@withId
            ac.onVariants(ac.selector().withBuildType("debug")) { v ->
                v.instrumentation.transformClassesWith(TraceFactory::class.java, scope) { params ->
                    params.trace.set(trace)
                    params.net.set(net)
                    params.skip.set(extraSkip.map { DEFAULT_SKIP + it })
                    params.trivialMaxInsns.set(p.gradleProperty("spike.trivial").map(String::toInt).orElse(12))
                    params.maxInsns.set(8000)
                    params.skipComposable.set(true)
                    params.mode.set(p.gradleProperty("spike.mode").orElse("all"))
                    params.appPackages.set(listOf("spike.app."))
                    params.labelsFile.set(p.gradleProperty("spike.labels").orElse(""))
                    params.nonce.set(p.gradleProperty("spike.nonce").orElse(""))
                    params.boot.from(ac.sdkComponents.bootClasspath)
                }
                v.instrumentation.setAsmFramesComputationMode(FramesComputationMode.COMPUTE_FRAMES_FOR_INSTRUMENTED_METHODS)
            }
        }
    }
}

interface TraceParams : InstrumentationParameters {
    @get:Input val trace: Property<Boolean>
    @get:Input val net: Property<Boolean>
    @get:Input val skip: ListProperty<String>
    @get:Input val trivialMaxInsns: Property<Int>
    @get:Input val maxInsns: Property<Int>
    @get:Input val skipComposable: Property<Boolean>
    /** "all" (every method of non-skipped classes) or "boundary" (app code + library methods overriding platform types). */
    @get:Input val mode: Property<String>
    @get:Input val appPackages: ListProperty<String>
    @get:Input val labelsFile: Property<String>
    @get:Input val nonce: Property<String>
    @get:Classpath val boot: ConfigurableFileCollection
}

/** JDK types that count as boundaries besides android.*: where libraries hand work to threads and timers. */
private val JDK_BOUNDARIES = setOf("java/lang/Runnable", "java/util/concurrent/Callable", "java/lang/Thread", "java/util/TimerTask")

/** Overridable methods (name+descriptor) declared by each platform boundary type, read from android.jar. */
object BoundaryIndex {
    private val cache = ConcurrentHashMap<String, Map<String, Set<String>>>()

    fun get(jars: Collection<File>): Map<String, Set<String>> = cache.computeIfAbsent(jars.joinToString(File.pathSeparator)) {
        val out = HashMap<String, Set<String>>()
        for (jar in jars) ZipFile(jar).use { z ->
            for (e in z.entries()) {
                val n = e.name
                if (!n.endsWith(".class")) continue
                val internal = n.removeSuffix(".class")
                if (!internal.startsWith("android/") && internal !in JDK_BOUNDARIES) continue
                val methods = HashSet<String>()
                ClassReader(z.getInputStream(e).readBytes()).accept(object : ClassVisitor(Opcodes.ASM9) {
                    override fun visitMethod(access: Int, name: String, desc: String, sig: String?, ex: Array<out String>?): MethodVisitor? {
                        val skip = Opcodes.ACC_STATIC or Opcodes.ACC_FINAL or Opcodes.ACC_PRIVATE or Opcodes.ACC_SYNTHETIC
                        if (access and skip == 0 && !name.startsWith("<")) methods += name + desc
                        return null
                    }
                }, ClassReader.SKIP_CODE or ClassReader.SKIP_DEBUG or ClassReader.SKIP_FRAMES)
                if (methods.isNotEmpty()) out[internal.replace('/', '.')] = methods
            }
        }
        out
    }
}

class LabelSink private constructor(private val file: File) {
    private val seen = ConcurrentHashMap.newKeySet<Int>()

    fun add(id: Int, label: String) {
        if (!seen.add(id)) return
        synchronized(this) { file.appendText("$id\t$label\n") }
    }

    companion object {
        private val sinks = ConcurrentHashMap<String, LabelSink>()
        fun of(path: String): LabelSink? = if (path.isEmpty()) null else sinks.computeIfAbsent(path) { LabelSink(File(it)) }
    }
}

abstract class TraceFactory : AsmClassVisitorFactory<TraceParams> {
    override fun createClassVisitor(classContext: ClassContext, nextClassVisitor: ClassVisitor): ClassVisitor {
        val p = parameters.get()
        val data = classContext.currentClassData
        val name = data.className
        val traced = p.trace.get() && p.skip.get().none { name.startsWith(it) }
        val boundary = if (p.mode.get() == "boundary" && p.appPackages.get().none { name.startsWith(it) }) {
            val index = BoundaryIndex.get(p.boot.files)
            (data.superClasses + data.interfaces).flatMapTo(HashSet()) { index[it] ?: emptySet() }
        } else null
        return TraceClassVisitor(
            nextClassVisitor, traced && (boundary == null || boundary.isNotEmpty()), boundary, LabelSink.of(p.labelsFile.get()),
            p.net.get(), p.trivialMaxInsns.get(), p.maxInsns.get(), p.skipComposable.get(),
        )
    }

    override fun isInstrumentable(classData: ClassData): Boolean {
        val n = classData.className
        if (n.startsWith("spike.probe.")) return false
        val p = parameters.get()
        return p.net.get() || (p.trace.get() && p.skip.get().none { n.startsWith(it) })
    }
}
