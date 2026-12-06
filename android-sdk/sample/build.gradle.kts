import com.android.build.api.variant.ApplicationAndroidComponentsExtension
import io.github.risyadul.lionscope.gradle.LionscopeExtension
import java.util.Properties
import org.gradle.api.DefaultTask
import org.gradle.api.file.RegularFileProperty
import org.gradle.api.provider.Property
import org.gradle.api.provider.Provider
import org.gradle.api.provider.SetProperty
import org.gradle.api.tasks.Input
import org.gradle.api.tasks.OutputFile
import org.gradle.api.tasks.TaskAction
import org.jetbrains.kotlin.gradle.dsl.JvmTarget
import org.jetbrains.kotlin.gradle.dsl.KotlinVersion

buildscript {
    val rawCompat = (
        gradle.startParameter.projectProperties["sampleCompatPlugins"]
            ?: System.getenv("ORG_GRADLE_PROJECT_sampleCompatPlugins")
            ?: ""
        ).trim()
    val requestedCompat: Set<String> = when {
        rawCompat.isEmpty() || rawCompat.equals("none", ignoreCase = true) -> emptySet()
        rawCompat.equals("all", ignoreCase = true) -> setOf(
            "firebase-perf",
            "sentry",
            "hilt",
            "serialization-parcelize",
            "jacoco",
            "newrelic",
        )
        else -> rawCompat.split(",").map { it.trim().lowercase() }.filter { it.isNotEmpty() }.toSet()
    }
    if (requestedCompat.isNotEmpty()) {
        val compatVersions = java.util.Properties().apply {
            file("../gradle/compat-versions.properties").inputStream().use { load(it) }
        }
        fun compatVer(key: String): String =
            compatVersions.getProperty(key)?.trim()
                ?: error("Missing '$key' in android-sdk/gradle/compat-versions.properties")

        repositories {
            google()
            mavenCentral()
            gradlePluginPortal()
        }
        dependencies {
            if ("firebase-perf" in requestedCompat) {
                classpath("com.google.gms:google-services:${compatVer("googleServices")}")
                classpath("com.google.firebase:perf-plugin:${compatVer("firebasePerfPlugin")}")
            }
            if ("sentry" in requestedCompat) {
                classpath("io.sentry:sentry-android-gradle-plugin:${compatVer("sentryPlugin")}")
            }
            if ("hilt" in requestedCompat) {
                classpath("com.google.dagger:hilt-android-gradle-plugin:${compatVer("hilt")}")
            }
            if ("serialization-parcelize" in requestedCompat) {
                classpath("org.jetbrains.kotlin:kotlin-serialization:${compatVer("kotlin")}")
            }
            if ("newrelic" in requestedCompat) {
                classpath("com.newrelic.agent.android:agent-gradle-plugin:${compatVer("newRelic")}")
            }
        }
    }
}

plugins {
    alias(libs.plugins.android.application)
    alias(libs.plugins.kotlin.android)
    alias(libs.plugins.kotlin.compose)
    alias(libs.plugins.ksp)
}

val knownCompatPlugins = setOf(
    "firebase-perf",
    "sentry",
    "hilt",
    "serialization-parcelize",
    "jacoco",
    "newrelic",
)
// Read from the exact same sources as buildscript{} (-P or ORG_GRADLE_PROJECT_*) so classpath and plugin apply never diverge.
val rawCompatFromStartParam = (
    gradle.startParameter.projectProperties["sampleCompatPlugins"]
        ?: System.getenv("ORG_GRADLE_PROJECT_sampleCompatPlugins")
        ?: ""
    ).trim()
val rawCompatFromProvider = providers.gradleProperty("sampleCompatPlugins").orNull?.trim().orEmpty()
if (rawCompatFromStartParam.isEmpty() && rawCompatFromProvider.isNotEmpty() && !rawCompatFromProvider.equals("none", ignoreCase = true)) {
    throw GradleException(
        "Pass sampleCompatPlugins via -PsampleCompatPlugins=... or ORG_GRADLE_PROJECT_sampleCompatPlugins " +
            "(gradle.properties is evaluated after buildscript{} and cannot wire compat plugin classpaths).",
    )
}
val sampleCompatPlugins: Set<String> = when {
    rawCompatFromStartParam.isEmpty() || rawCompatFromStartParam.equals("none", ignoreCase = true) -> emptySet()
    rawCompatFromStartParam.equals("all", ignoreCase = true) -> knownCompatPlugins
    else -> rawCompatFromStartParam.split(",").map { it.trim().lowercase() }.filter { it.isNotEmpty() }.toSet()
}
val unknownCompat = sampleCompatPlugins - knownCompatPlugins
if (unknownCompat.isNotEmpty()) {
    throw GradleException("Unknown -PsampleCompatPlugins entries: $unknownCompat (known: $knownCompatPlugins)")
}
val sampleCompatOrder = providers.gradleProperty("sampleCompatOrder").getOrElse("lionscope-first").lowercase()
if (sampleCompatOrder != "lionscope-first" && sampleCompatOrder != "other-first") {
    throw GradleException("Invalid -PsampleCompatOrder='$sampleCompatOrder'; expected 'lionscope-first' or 'other-first'")
}

val compatVersions: Properties by lazy {
    Properties().apply {
        file("../gradle/compat-versions.properties").inputStream().use { load(it) }
    }
}
fun compatVer(key: String): String =
    compatVersions.getProperty(key)?.trim()
        ?: throw GradleException("Missing '$key' in android-sdk/gradle/compat-versions.properties")

fun applySelectedCompatPlugins() {
    if ("firebase-perf" in sampleCompatPlugins) {
        apply(plugin = "com.google.gms.google-services")
        apply(plugin = "com.google.firebase.firebase-perf")
    }
    if ("sentry" in sampleCompatPlugins) {
        apply(plugin = "io.sentry.android.gradle")
    }
    if ("hilt" in sampleCompatPlugins) {
        apply(plugin = "com.google.dagger.hilt.android")
    }
    if ("serialization-parcelize" in sampleCompatPlugins) {
        apply(plugin = "org.jetbrains.kotlin.plugin.serialization")
        apply(plugin = "org.jetbrains.kotlin.plugin.parcelize")
    }
    if ("newrelic" in sampleCompatPlugins) {
        apply(plugin = "com.newrelic.agent.android")
    }
}

if (sampleCompatOrder == "lionscope-first" || sampleCompatPlugins.isEmpty()) {
    apply(plugin = "io.github.risyadul.lionscope")
    applySelectedCompatPlugins()
} else {
    applySelectedCompatPlugins()
    apply(plugin = "io.github.risyadul.lionscope")
}

// Compat mode is debug-only: compat fixtures, dummy google-services.json, and third-party runtimes exist only for debug.
if (sampleCompatPlugins.isNotEmpty()) {
    gradle.taskGraph.whenReady {
        val releaseTask = allTasks.firstOrNull { task ->
            task.project == project && task.name.contains("Release")
        }
        if (releaseTask != null) {
            throw GradleException(
                ":sample compatibility mode (-PsampleCompatPlugins=$rawCompatFromStartParam) is debug-only because " +
                    "compat fixtures, dummy google-services.json, and third-party runtime dependencies are wired only for " +
                    "the debug variant (refused task ${releaseTask.path}). Run debug compat builds (e.g. " +
                    "./gradlew :sample:assembleDebug -PsampleCompatPlugins=all), or run release tasks without -PsampleCompatPlugins.",
            )
        }
    }
}

/** Generates the debug compat manifest overlay as a proper Gradle task output so `:sample:clean` cannot drop it. */
abstract class GenerateCompatDebugManifest : DefaultTask() {
    @get:Input
    abstract val enabledPlugins: SetProperty<String>

    @get:OutputFile
    abstract val outputManifest: RegularFileProperty

    @TaskAction
    fun generate() {
        val plugins = enabledPlugins.get()
        val appNameOverride = if ("hilt" in plugins) {
            """
            |        android:name=".compat.CompatSampleHiltApplication"
            |        tools:replace="android:name"
            """.trimMargin()
        } else {
            ""
        }
        val extraElements = buildString {
            if ("firebase-perf" in plugins) {
                appendLine(
                    """
                    |        <meta-data
                    |            android:name="firebase_performance_collection_deactivated"
                    |            android:value="true" />
                    """.trimMargin(),
                )
            }
            if ("sentry" in plugins) {
                appendLine(
                    """
                    |        <meta-data
                    |            android:name="io.sentry.dsn"
                    |            android:value="https://00000000000000000000000000000000@example.invalid/0" />
                    |        <meta-data
                    |            android:name="io.sentry.auto-init"
                    |            android:value="false" />
                    """.trimMargin(),
                )
            }
            if ("hilt" in plugins) {
                appendLine(
                    """
                    |        <activity
                    |            android:name=".compat.CompatHiltActivity"
                    |            android:exported="false" />
                    """.trimMargin(),
                )
            }
        }
        val file = outputManifest.get().asFile
        file.parentFile.mkdirs()
        file.writeText(
            """
            |<?xml version="1.0" encoding="utf-8"?>
            |<manifest xmlns:android="http://schemas.android.com/apk/res/android"
            |    xmlns:tools="http://schemas.android.com/tools">
            |    <application
            |$appNameOverride>
            |$extraElements    </application>
            |</manifest>
            |
            """.trimMargin(),
        )
    }
}

// Compose compatibility checks: `-PsampleComposeBom=2024.06.00 -PsampleNavigationCompose=2.7.7` (defaults: the catalog).
val composeBom = providers.gradleProperty("sampleComposeBom").getOrElse(libs.versions.composeBom.get())
val navigationCompose = providers.gradleProperty("sampleNavigationCompose").getOrElse(libs.versions.navigationCompose.get())
// Saved-state attribution checks against another androidx.fragment: `-PsampleFragment=1.6.2` (default: the catalog).
val sampleFragment = providers.gradleProperty("sampleFragment").orNull
// Release minification override for release-check verification: `-PsampleReleaseMinify=false` (default: true).
val sampleReleaseMinify = providers.gradleProperty("sampleReleaseMinify").map { it.toBoolean() }.getOrElse(true)
// Overhead harness scope override: `-PsampleLionscopeScope=extended|boundary|all` (default: plugin default `extended`).
val sampleLionscopeScope = providers.gradleProperty("sampleLionscopeScope").orNull
// Overhead harness probe toggle: `-PsampleLionscopeProbes=false` disables only method probes (hooks + `:lionscope` stay active).
val sampleLionscopeProbes = providers.gradleProperty("sampleLionscopeProbes").map { it.toBoolean() }.getOrElse(true)

extensions.configure<LionscopeExtension>("lionscope") {
    // The sample consumes local project(:lionscope) / project(:lionscope-noop) modules rather than JitPack.
    addDependencies.set(false)
    variants.set(setOf("debug", "overheadPlain", "overheadExtended", "overheadBoundary", "overheadAll"))
    methods {
        enabled.set(sampleLionscopeProbes)
        // Keep the gate baseline probe-free even without `-PsampleLionscopeProbes=false` or under `:sample:assemble`.
        disabledVariants.add("overheadPlain")
        sampleLionscopeScope?.let { scope(it) }
    }
}

android {
    namespace = "io.github.risyadul.lionscope.sample"
    compileSdk = 36

    defaultConfig {
        applicationId = "io.github.risyadul.lionscope.sample"
        // Default sample keeps minSdk 23; New Relic 7.8.6 runtime AAR declares minSdk 24.
        minSdk = if ("newrelic" in sampleCompatPlugins) 24 else 23
        targetSdk = 36
        versionCode = 1
        versionName = project.version.toString()
    }

    buildTypes {
        debug {
            if ("jacoco" in sampleCompatPlugins) {
                enableUnitTestCoverage = true
                enableAndroidTestCoverage = true
            }
        }
        release {
            isMinifyEnabled = sampleReleaseMinify
            isDebuggable = false
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"))
            // Demo only: lets `assembleRelease` produce an installable APK without a release keystore.
            signingConfig = signingConfigs.getByName("debug")
        }
        // Overhead harness build types (ADR 0005): debuggable APKs installed side-by-side by applicationIdSuffix.
        // `overheadPlain` links `:lionscope` with hooks/semantic spans active and method probes disabled via
        // `methods.disabledVariants` so the overhead gate isolates method-probe cost without relying on a CLI flag.
        // `overheadNoop` stays outside `lionscope.variants` and links `:lionscope-noop` for separate informational
        // SDK startup cost reporting.
        create("overheadNoop") {
            initWith(getByName("debug"))
            isDebuggable = true
            applicationIdSuffix = ".overhead.noop"
            matchingFallbacks += listOf("debug")
        }
        create("overheadPlain") {
            initWith(getByName("debug"))
            isDebuggable = true
            applicationIdSuffix = ".overhead.plain"
            matchingFallbacks += listOf("debug")
        }
        create("overheadExtended") {
            initWith(getByName("debug"))
            isDebuggable = true
            applicationIdSuffix = ".overhead.extended"
            matchingFallbacks += listOf("debug")
        }
        create("overheadBoundary") {
            initWith(getByName("debug"))
            isDebuggable = true
            applicationIdSuffix = ".overhead.boundary"
            matchingFallbacks += listOf("debug")
        }
        create("overheadAll") {
            initWith(getByName("debug"))
            isDebuggable = true
            applicationIdSuffix = ".overhead.all"
            matchingFallbacks += listOf("debug")
        }
    }

    if ("jacoco" in sampleCompatPlugins) {
        testCoverage {
            jacocoVersion = compatVer("jacocoTool")
        }
    }

    if (sampleCompatPlugins.isNotEmpty()) {
        sourceSets.named("debug") {
            java.srcDir("src/compat-network/java")
            if ("hilt" in sampleCompatPlugins) {
                java.srcDir("src/compat-hilt/java")
            }
            if ("serialization-parcelize" in sampleCompatPlugins) {
                java.srcDir("src/compat-serialization/java")
            }
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_1_8
        targetCompatibility = JavaVersion.VERSION_1_8
    }

    buildFeatures {
        compose = true
    }
}

if (sampleCompatPlugins.isNotEmpty()) {
    val generateCompatManifest = tasks.register<GenerateCompatDebugManifest>("generateLionscopeCompatDebugManifest") {
        group = "build"
        description = "Generates the debug compatibility manifest overlay for selected -PsampleCompatPlugins."
        enabledPlugins.set(sampleCompatPlugins)
        outputManifest.set(layout.buildDirectory.file("generated/lionscope-compat/AndroidManifest.xml"))
    }
    extensions.configure<ApplicationAndroidComponentsExtension> {
        onVariants(selector().withBuildType("debug")) { variant ->
            variant.sources.manifests.addGeneratedManifestFile(
                generateCompatManifest,
                GenerateCompatDebugManifest::outputManifest,
            )
        }
    }
}

kotlin {
    compilerOptions {
        jvmTarget.set(JvmTarget.JVM_1_8)
        // AGP 8.9's D8/R8 cannot parse Kotlin 2.2 metadata (warnings only); 2.0 matches the SDK modules.
        languageVersion.set(KotlinVersion.KOTLIN_2_0)
        apiVersion.set(KotlinVersion.KOTLIN_2_0)
    }
}

// Configure optional compat plugin extensions via reflection so normal builds carry zero third-party classpath coupling.
if ("sentry" in sampleCompatPlugins) {
    val sentryExt = extensions.findByName("sentry")
        ?: throw GradleException("Sentry extension not found after applying io.sentry.android.gradle")
    fun setProp(target: Any, getter: String, value: Any) {
        @Suppress("UNCHECKED_CAST")
        val prop = target.javaClass.getMethod(getter).invoke(target) as Property<Any>
        prop.set(value)
    }
    setProp(sentryExt, "getOrg", "lionscope-compat-dummy")
    setProp(sentryExt, "getProjectName", "lionscope-compat-dummy")
    setProp(sentryExt, "getIncludeProguardMapping", false)
    setProp(sentryExt, "getAutoUploadProguardMapping", false)
    setProp(sentryExt, "getIncludeNativeSources", false)
    setProp(sentryExt, "getUploadNativeSymbols", false)
    setProp(sentryExt, "getAutoUploadNativeSymbols", false)
    setProp(sentryExt, "getIncludeSourceContext", false)
    setProp(sentryExt, "getAutoUploadSourceContext", false)
    setProp(sentryExt, "getIncludeDependenciesReport", false)
    setProp(sentryExt, "getTelemetry", false)
    val autoInstall = sentryExt.javaClass.getMethod("getAutoInstallation").invoke(sentryExt)
    setProp(autoInstall, "getEnabled", false)
    val tracing = sentryExt.javaClass.getMethod("getTracingInstrumentation").invoke(sentryExt)
    setProp(tracing, "getEnabled", true)
}

if ("newrelic" in sampleCompatPlugins) {
    val nrExt = extensions.findByName("newrelic")
        ?: throw GradleException("New Relic extension not found after applying com.newrelic.agent.android")
    val uploadMethod = nrExt.javaClass.methods.firstOrNull {
        it.name == "uploadMapsForVariant" && it.parameterCount == 1
    } ?: throw GradleException("NewRelicExtension.uploadMapsForVariant method not found")
    if (uploadMethod.parameterTypes[0].isArray) {
        uploadMethod.invoke(nrExt, arrayOf(""))
    } else {
        uploadMethod.invoke(nrExt, "")
    }
}

if (sampleCompatPlugins.isNotEmpty()) {
    val pluginsSlug = if (sampleCompatPlugins == knownCompatPlugins) {
        "all"
    } else {
        sampleCompatPlugins.sorted().joinToString("-")
    }
    val compatReportFile = layout.buildDirectory.file("reports/lionscope-compat/sample-visitors-$pluginsSlug-$sampleCompatOrder.txt")
    val selectedSummary = sampleCompatPlugins.sorted().joinToString(", ")
    val orderLabel = sampleCompatOrder
    val recordTask = tasks.register("lionscopeCompatRecordVisitors") {
        group = "verification"
        description = "Records AGP TransformClassesWithAsmTask visitorsList for :sample compatibility builds."
        outputs.upToDateWhen { false }
        mustRunAfter(tasks.matching { it.name == "transformDebugClassesWithAsm" })
        doLast {
            val asmTask = tasks.findByName("transformDebugClassesWithAsm")
            val visitors = mutableListOf<String>()
            if (asmTask != null) {
                val raw = asmTask.javaClass.getMethod("getVisitorsList").invoke(asmTask)
                val resolved = if (raw is Provider<*>) raw.orNull else raw
                if (resolved is Collection<*>) {
                    for (item in resolved) {
                        if (item != null) {
                            val name = item.javaClass.name
                            val idx = name.indexOf("_Decorated")
                            visitors.add(if (idx > 0) name.substring(0, idx) else name)
                        }
                    }
                }
            }
            val outFile = compatReportFile.get().asFile
            outFile.parentFile.mkdirs()
            outFile.writeText(
                buildString {
                    appendLine("plugins=$selectedSummary")
                    appendLine("applyOrder=$orderLabel")
                    appendLine("asmVisitors:")
                    visitors.forEachIndexed { index, name -> appendLine("  $index: $name") }
                },
            )
            logger.lifecycle("[lionscope-compat] :sample ($pluginsSlug, $orderLabel) AGP ASM visitors: $visitors")
        }
    }
    tasks.matching { it.name == "assembleDebug" }.configureEach {
        dependsOn(recordTask)
    }
}

dependencies {
    implementation(libs.kotlin.stdlib.app)
    implementation(libs.androidx.appcompat)
    implementation(libs.androidx.fragment.ktx)
    sampleFragment?.let { implementation("androidx.fragment:fragment:$it") }
    implementation(libs.androidx.recyclerview)
    implementation(libs.androidx.viewpager)
    implementation(libs.androidx.asynclayoutinflater)
    implementation(libs.material)
    implementation(platform("androidx.compose:compose-bom:$composeBom"))
    implementation(libs.compose.ui)
    implementation(libs.compose.foundation)
    implementation(libs.compose.material3)
    implementation(libs.activity.compose)
    implementation("androidx.navigation:navigation-compose:$navigationCompose")
    // The network demo (NetworkActivity) only: the SDK itself does not bring OkHttp.
    implementation(libs.okhttp)
    // The Rx and coroutine stall demos (Home) only: the SDK itself brings neither.
    implementation(libs.rxjava2)
    implementation(libs.rxandroid2)
    implementation(libs.coroutines.android)
    // The storage inspector demo (StorageActivity): Room databases auto-registered by the Gradle plugin (plus a manual alias and WorkManager library database).
    implementation(libs.room.runtime)
    implementation(libs.room.ktx)
    ksp(libs.room.compiler)
    implementation(libs.work.runtime)
    // Minimal image-loading demo (SemanticSpansActivity) for Glide/Coil semantic hook E2E verification.
    implementation(libs.glide)
    implementation(libs.coil2)

    if ("firebase-perf" in sampleCompatPlugins) {
        debugImplementation(platform("com.google.firebase:firebase-bom:${compatVer("firebaseBom")}"))
        debugImplementation("com.google.firebase:firebase-perf")
    }
    if ("sentry" in sampleCompatPlugins) {
        val sentrySdk = compatVer("sentrySdk")
        debugImplementation("io.sentry:sentry-android:$sentrySdk")
        debugImplementation("io.sentry:sentry-okhttp:$sentrySdk")
        debugImplementation("io.sentry:sentry-android-sqlite:$sentrySdk")
    }
    if ("hilt" in sampleCompatPlugins) {
        val hiltVer = compatVer("hilt")
        debugImplementation("com.google.dagger:hilt-android:$hiltVer")
        add("kspDebug", "com.google.dagger:hilt-compiler:$hiltVer")
    }
    if ("serialization-parcelize" in sampleCompatPlugins) {
        debugImplementation("org.jetbrains.kotlinx:kotlinx-serialization-json:${compatVer("kotlinxSerializationJson")}")
    }
    if ("newrelic" in sampleCompatPlugins) {
        debugImplementation("com.newrelic.agent.android:android-agent:${compatVer("newRelic")}")
    }

    debugImplementation(project(":lionscope"))
    releaseImplementation(project(":lionscope-noop"))
    "overheadNoopImplementation"(project(":lionscope-noop"))
    "overheadPlainImplementation"(project(":lionscope"))
    "overheadExtendedImplementation"(project(":lionscope"))
    "overheadBoundaryImplementation"(project(":lionscope"))
    "overheadAllImplementation"(project(":lionscope"))
}
