package io.github.risyadul.lionscope.gradle.compat;

import io.github.risyadul.lionscope.gradle.MethodLabelTable;
import io.github.risyadul.lionscope.gradle.hooks.HookClassVisitorFactory;
import io.github.risyadul.lionscope.gradle.probes.ProbeClassVisitorFactory;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.regex.Pattern;
import java.util.stream.Stream;
import java.util.zip.ZipFile;
import org.gradle.testkit.runner.BuildResult;
import org.gradle.testkit.runner.BuildTask;
import org.gradle.testkit.runner.GradleRunner;
import org.gradle.testkit.runner.TaskOutcome;

/**
 * Generates and builds self-contained Gradle TestKit projects for {@link CompatScenario} rows, verifies clean D8
 * compilation and zero upload/network task execution, inspects packaged DEX bytecode, and records AGP's ASM
 * visitor order.
 */
public final class CompatHarness {

    static final String PLUGIN_VERSION = System.getProperty("lionscope.pluginVersion", "0.14.0");
    static final String PLUGIN_REPO_DIR = System.getProperty("lionscope.pluginRepoDir", "");
    static final String ANDROID_SDK_DIR = System.getProperty("lionscope.androidSdkDir", "");
    static final String TESTKIT_DIR = System.getProperty("lionscope.testKitDir", "");
    static final String REPORT_DIR = System.getProperty("lionscope.compatReportDir", "");

    /** Patterns indicating bytecode/D8/ASM verifier problems in Gradle build output. */
    private static final List<Pattern> D8_WARNING_PATTERNS = List.of(
            Pattern.compile("Invalid stack map table", Pattern.CASE_INSENSITIVE),
            Pattern.compile("VerifyError", Pattern.CASE_INSENSITIVE),
            Pattern.compile("failed lock verification", Pattern.CASE_INSENSITIVE),
            Pattern.compile("CompilationFailedException", Pattern.CASE_INSENSITIVE),
            Pattern.compile("Warning in .*\\.class:", Pattern.CASE_INSENSITIVE),
            Pattern.compile("DexingNoClasspathTransform.*Warning", Pattern.CASE_INSENSITIVE),
            Pattern.compile("(?:\\bD8\\b.*\\bwarning\\b|\\bwarning\\b.*\\bD8\\b)", Pattern.CASE_INSENSITIVE));

    /**
     * Known benign AGP 8.9.1 D8 warning when dexing Kotlin 2.2 runtime artifacts (e.g. kotlin-parcelize-runtime:2.2.0
     * and its transitive kotlin-stdlib:2.2.0); see android-sdk/gradle/libs.versions.toml.
     */
    private static final List<Pattern> KNOWN_BENIGN_D8_PATTERNS = List.of(
            Pattern.compile("WARNING: D8: An error occurred when parsing kotlin metadata\\."),
            Pattern.compile(
                    "WARNING: D8: Unexpected error during rewriting of Kotlin metadata for class '(?:kotlin|kotlinx\\.parcelize|kotlinx\\.android)\\."));

    /** Task-name fragments that must never execute in compatibility tests (uploads / network publishing). */
    private static final List<String> FORBIDDEN_UPLOAD_TASK_FRAGMENTS = List.of(
            "uploadsentry",
            "sentryupload",
            "newrelicmapupload",
            "uploadcrashlytics",
            "appdistributionupload");

    private final CompatVersions versions;
    private final Path sdkMavenRepo;
    private final Path observerPluginRepo;

    public CompatHarness(CompatVersions versions, Path sdkMavenRepo, Path observerPluginRepo) {
        this.versions = versions;
        this.sdkMavenRepo = sdkMavenRepo;
        this.observerPluginRepo = observerPluginRepo;
    }

    public CompatBuildResult run(CompatScenario scenario, Path projectDir) throws Exception {
        writeProject(scenario, projectDir);

        long startMs = System.currentTimeMillis();
        GradleRunner runner = GradleRunner.create()
                .withProjectDir(projectDir.toFile())
                .withGradleVersion(versions.gradle())
                .withArguments(":app:assembleDebug", "--stacktrace");
        if (!TESTKIT_DIR.isEmpty()) {
            runner.withTestKitDir(Path.of(TESTKIT_DIR).toFile());
        }
        BuildResult gradleResult = runner.build();
        long durationMs = System.currentTimeMillis() - startMs;

        BuildTask assemble = gradleResult.task(":app:assembleDebug");
        if (assemble == null || assemble.getOutcome() != TaskOutcome.SUCCESS) {
            throw new AssertionError(
                    "Expected :app:assembleDebug SUCCESS for " + scenario.id() + ", got: " + assemble);
        }

        List<String> executedTasks = gradleResult.getTasks().stream()
                .filter(t -> t.getOutcome() == TaskOutcome.SUCCESS || t.getOutcome() == TaskOutcome.FROM_CACHE)
                .map(BuildTask::getPath)
                .toList();

        assertNoUploadTasksExecuted(scenario, executedTasks);

        List<String> d8Warnings = findD8Warnings(gradleResult.getOutput());
        if (!d8Warnings.isEmpty()) {
            throw new AssertionError(
                    "Unexpected D8/bytecode warnings in " + scenario.id() + ":\n" + String.join("\n", d8Warnings));
        }

        Path debugApk = findDebugApk(projectDir.resolve("app/build/outputs/apk/debug"));
        CompatDexInspector dex = CompatDexInspector.inspectApk(debugApk);

        Path compatOutDir = projectDir.resolve("app/build/lionscope-compat");
        List<String> visitors = CompatVisitorRecorder.readLinesIfExists(compatOutDir.resolve("asm-visitors.txt"));
        List<String> runtimeObs = CompatVisitorRecorder.readLinesIfExists(compatOutDir.resolve("runtime-probe.txt"));

        CompatBuildResult result = new CompatBuildResult(
                scenario,
                gradleResult,
                projectDir,
                debugApk,
                dex,
                visitors,
                runtimeObs,
                executedTasks,
                d8Warnings,
                durationMs);

        // Verify Lionscope's HookClassVisitorFactory, ProbeClassVisitorFactory, and order-probe visitor ran in apply order.
        int hookIndex = visitors.indexOf(HookClassVisitorFactory.class.getName());
        if (hookIndex < 0) {
            throw new AssertionError(
                    "Expected HookClassVisitorFactory in AGP visitorsList for "
                            + scenario.id()
                            + ", got: "
                            + visitors);
        }
        int probePassIndex = visitors.indexOf(ProbeClassVisitorFactory.class.getName());
        if (probePassIndex < 0) {
            throw new AssertionError(
                    "Expected ProbeClassVisitorFactory in AGP visitorsList for "
                            + scenario.id()
                            + ", got: "
                            + visitors);
        }
        int probeIndex = visitors.indexOf(LionscopeOrderProbeVisitorFactory.class.getName());
        if (probeIndex < 0) {
            throw new AssertionError(
                    "Expected LionscopeOrderProbeVisitorFactory in AGP visitorsList for "
                            + scenario.id()
                            + ", got: "
                            + visitors);
        }
        assertVisitorOrderMatchesApplyOrder(scenario, visitors, hookIndex, runtimeObs, executedTasks);
        assertVisitorOrderMatchesApplyOrder(scenario, visitors, probePassIndex, runtimeObs, executedTasks);
        assertVisitorOrderMatchesApplyOrder(scenario, visitors, probeIndex, runtimeObs, executedTasks);

        // Verify Lionscope's OkHttp exit hook and default extended method probes survived D8 and every third-party transform.
        if (!dex.invocationsFrom("okhttp3.OkHttpClient")
                .contains("io.github.risyadul.lionscope.hooks.OkHttpHooks.interceptors")) {
            throw new AssertionError(
                    "Expected okhttp3.OkHttpClient to invoke io.github.risyadul.lionscope.hooks.OkHttpHooks.interceptors "
                            + "in "
                            + scenario.id()
                            + ", invocations were: "
                            + dex.invocationsFrom("okhttp3.OkHttpClient"));
        }
        Set<String> mainInv = dex.invocationsFrom("com.example.testapp.MainActivity");
        if (!mainInv.contains("io.github.risyadul.lionscope.probe.Probe.i")
                || !mainInv.contains("io.github.risyadul.lionscope.probe.Probe.o")) {
            throw new AssertionError(
                    "Expected MainActivity to invoke Probe.i/o under default extended scope in "
                            + scenario.id()
                            + ", invocations were: "
                            + mainInv);
        }
        if (scenario.plugins().contains(CompatPluginSpec.HILT)) {
            Set<String> hiltActInv = dex.invocationsFrom("com.example.testapp.CompatHiltActivity");
            Set<String> hiltFragInv = dex.invocationsFrom("com.example.testapp.CompatHiltFragment");
            if (!hiltActInv.contains("io.github.risyadul.lionscope.probe.Probe.i")
                    || !hiltFragInv.contains("io.github.risyadul.lionscope.probe.Probe.i")) {
                throw new AssertionError(
                        "Expected Hilt-rewritten Activity/Fragment to keep Probe.i in "
                                + scenario.id()
                                + ", act="
                                + hiltActInv
                                + ", frag="
                                + hiltFragInv);
            }
        }
        try (ZipFile apkZip = new ZipFile(debugApk.toFile())) {
            String assetPath = "assets/" + MethodLabelTable.PACKAGED_ASSET_RELATIVE_PATH;
            if (apkZip.getEntry(assetPath) == null) {
                throw new AssertionError(
                        "Expected packaged method-labels asset " + assetPath + " in debug APK for " + scenario.id());
            }
        }

        // Verify each third-party plugin in the scenario actually applied its transformation.
        for (CompatPluginSpec spec : scenario.plugins()) {
            spec.verifyThirdPartyTransform(result, scenario.isCombined());
        }

        // Run any hook-specific checks registered by later hook PRs.
        for (CompatHookCheck check : scenario.allHookChecks()) {
            check.verify(result);
        }

        writeScenarioReport(result);
        return result;
    }

    private void writeProject(CompatScenario scenario, Path projectDir) throws IOException {
        Files.createDirectories(projectDir);
        writeLocalProperties(projectDir);
        writeGradleProperties(projectDir);
        writeSettings(projectDir);
        writeRootBuild(scenario, projectDir);
        writeAppModule(scenario, projectDir);
    }

    private static void writeLocalProperties(Path projectDir) throws IOException {
        String sdk = ANDROID_SDK_DIR;
        if (sdk.isEmpty()) {
            sdk = System.getenv("ANDROID_HOME");
        }
        if (sdk == null || sdk.isEmpty()) {
            throw new IllegalStateException("Android SDK path not found");
        }
        String escaped = sdk.replace("\\", "\\\\");
        Files.writeString(projectDir.resolve("local.properties"), "sdk.dir=" + escaped + "\n", StandardCharsets.UTF_8);
    }

    private static void writeGradleProperties(Path projectDir) throws IOException {
        String content = """
                org.gradle.jvmargs=-Xmx2g -Dfile.encoding=UTF-8
                android.useAndroidX=true
                android.nonTransitiveRClass=true
                android.suppressUnsupportedCompileSdk=36
                kotlin.stdlib.default.dependency=false
                """;
        Files.writeString(projectDir.resolve("gradle.properties"), content, StandardCharsets.UTF_8);
    }

    private void writeSettings(Path projectDir) throws IOException {
        String pluginRepoUri = Path.of(PLUGIN_REPO_DIR).toUri().toString();
        String observerRepoUri = observerPluginRepo.toUri().toString();
        String sdkRepoUri = sdkMavenRepo.toUri().toString();

        String content = """
                pluginManagement {
                    repositories {
                        maven { url = uri("%s") }
                        maven { url = uri("%s") }
                        google()
                        mavenCentral()
                        gradlePluginPortal()
                    }
                    resolutionStrategy {
                        eachPlugin {
                            if (requested.id.id == "com.newrelic.agent.android") {
                                useModule("com.newrelic.agent.android:agent-gradle-plugin:${requested.version}")
                            }
                        }
                    }
                }

                dependencyResolutionManagement {
                    repositoriesMode.set(RepositoriesMode.FAIL_ON_PROJECT_REPOS)
                    repositories {
                        maven {
                            url = uri("%s")
                            content { includeGroup("com.github.risyadul.Lionscope") }
                        }
                        google()
                        mavenCentral()
                    }
                }

                rootProject.name = "lionscope-compat-test"
                include(":app")
                """.formatted(pluginRepoUri, observerRepoUri, sdkRepoUri);
        Files.writeString(projectDir.resolve("settings.gradle.kts"), content, StandardCharsets.UTF_8);
    }

    private void writeRootBuild(CompatScenario scenario, Path projectDir) throws IOException {
        Map<String, String> rootPlugins = new LinkedHashMap<>();
        rootPlugins.put("com.android.application", versions.agp());
        rootPlugins.put("org.jetbrains.kotlin.android", versions.kotlin());
        rootPlugins.put("io.github.risyadul.lionscope", PLUGIN_VERSION);
        rootPlugins.put(LionscopeCompatOrderProbePlugin.PLUGIN_ID, CompatVisitorRecorder.VERSION);

        for (CompatPluginSpec spec : scenario.plugins()) {
            rootPlugins.putAll(spec.rootPlugins(versions));
        }

        StringBuilder sb = new StringBuilder();
        sb.append("plugins {\n");
        for (Map.Entry<String, String> entry : rootPlugins.entrySet()) {
            sb.append("    id(\"")
                    .append(entry.getKey())
                    .append("\") version \"")
                    .append(entry.getValue())
                    .append("\" apply false\n");
        }
        sb.append("}\n");
        Files.writeString(projectDir.resolve("build.gradle.kts"), sb.toString(), StandardCharsets.UTF_8);
    }

    private void writeAppModule(CompatScenario scenario, Path projectDir) throws IOException {
        Path appDir = projectDir.resolve("app");
        Path srcDir = appDir.resolve("src/main/java/com/example/testapp");
        Files.createDirectories(srcDir);

        List<String> appPlugins = new ArrayList<>();
        appPlugins.add("com.android.application");
        appPlugins.add("org.jetbrains.kotlin.android");

        List<String> thirdPartyIds = new ArrayList<>();
        for (CompatPluginSpec spec : scenario.plugins()) {
            for (String id : spec.appPluginIds()) {
                if (!thirdPartyIds.contains(id)) {
                    thirdPartyIds.add(id);
                }
            }
        }

        if (scenario.applyOrder() == ApplyOrder.LIONSCOPE_FIRST) {
            appPlugins.add("io.github.risyadul.lionscope");
            appPlugins.add(LionscopeCompatOrderProbePlugin.PLUGIN_ID);
            appPlugins.addAll(thirdPartyIds);
        } else {
            appPlugins.addAll(thirdPartyIds);
            appPlugins.add("io.github.risyadul.lionscope");
            appPlugins.add(LionscopeCompatOrderProbePlugin.PLUGIN_ID);
        }

        StringBuilder buildKts = new StringBuilder();
        buildKts.append("import org.jetbrains.kotlin.gradle.dsl.JvmTarget\n");
        buildKts.append("import org.jetbrains.kotlin.gradle.dsl.KotlinVersion\n\n");
        buildKts.append("plugins {\n");
        for (String id : appPlugins) {
            buildKts.append("    id(\"").append(id).append("\")\n");
        }
        buildKts.append("}\n\n");

        int minSdk = scenario.plugins().contains(CompatPluginSpec.NEW_RELIC) ? 24 : 23;
        buildKts.append("""
                android {
                    namespace = "com.example.testapp"
                    compileSdk = 36

                    defaultConfig {
                        applicationId = "com.example.testapp"
                        minSdk = %d
                        targetSdk = 36
                        versionCode = 1
                        versionName = "1.0"
                    }

                    compileOptions {
                        sourceCompatibility = JavaVersion.VERSION_1_8
                        targetCompatibility = JavaVersion.VERSION_1_8
                    }
                """.formatted(minSdk));
        for (CompatPluginSpec spec : scenario.plugins()) {
            String extra = spec.androidBlockAdditions(versions);
            if (!extra.isEmpty()) {
                buildKts.append("\n").append(extra).append("\n");
            }
        }
        buildKts.append("}\n\n");

        buildKts.append("""
                kotlin {
                    compilerOptions {
                        jvmTarget.set(JvmTarget.JVM_1_8)
                        languageVersion.set(KotlinVersion.KOTLIN_2_0)
                        apiVersion.set(KotlinVersion.KOTLIN_2_0)
                    }
                }
                """);

        for (CompatPluginSpec spec : scenario.plugins()) {
            String ext = spec.extensionConfigBlock(versions);
            if (!ext.isEmpty()) {
                buildKts.append("\n").append(ext).append("\n");
            }
        }

        buildKts.append("\ndependencies {\n");
        buildKts.append("    implementation(\"org.jetbrains.kotlin:kotlin-stdlib:")
                .append(versions.kotlinStdlibApp())
                .append("\")\n");
        buildKts.append("    implementation(\"androidx.appcompat:appcompat:")
                .append(versions.appcompat())
                .append("\")\n");
        buildKts.append("    implementation(\"androidx.fragment:fragment:")
                .append(versions.fragment())
                .append("\")\n");
        buildKts.append("    implementation(\"com.squareup.okhttp3:okhttp:")
                .append(versions.okhttp())
                .append("\")\n");
        buildKts.append("    implementation(\"androidx.sqlite:sqlite:")
                .append(versions.sqlite())
                .append("\")\n");
        buildKts.append("    implementation(\"androidx.sqlite:sqlite-framework:")
                .append(versions.sqlite())
                .append("\")\n");
        for (CompatPluginSpec spec : scenario.plugins()) {
            String deps = spec.dependenciesBlock(versions);
            if (!deps.isEmpty()) {
                for (String line : deps.split("\n")) {
                    if (!line.isBlank()) {
                        buildKts.append("    ").append(line.trim()).append("\n");
                    }
                }
            }
        }
        buildKts.append("}\n");
        Files.writeString(appDir.resolve("build.gradle.kts"), buildKts.toString(), StandardCharsets.UTF_8);

        String appNameAttr = "";
        StringBuilder manifestElements = new StringBuilder();
        for (CompatPluginSpec spec : scenario.plugins()) {
            if (spec.applicationClassName() != null) {
                appNameAttr = "android:name=\"" + spec.applicationClassName() + "\"\n        ";
            }
            if (!spec.manifestApplicationElements().isEmpty()) {
                manifestElements.append(spec.manifestApplicationElements()).append("\n");
            }
        }

        String manifest = """
                <?xml version="1.0" encoding="utf-8"?>
                <manifest xmlns:android="http://schemas.android.com/apk/res/android">
                    <application
                        %sandroid:label="CompatTestApp">
                        <activity
                            android:name=".MainActivity"
                            android:exported="true">
                            <intent-filter>
                                <action android:name="android.intent.action.MAIN" />
                                <category android:name="android.intent.category.LAUNCHER" />
                            </intent-filter>
                        </activity>
                        %s
                    </application>
                </manifest>
                """.formatted(appNameAttr, manifestElements.toString());
        Files.writeString(appDir.resolve("src/main/AndroidManifest.xml"), manifest, StandardCharsets.UTF_8);

        Files.writeString(
                srcDir.resolve("MainActivity.kt"),
                """
                package com.example.testapp

                import android.os.Bundle
                import androidx.appcompat.app.AppCompatActivity
                import io.github.risyadul.lionscope.Lionscope

                class MainActivity : AppCompatActivity() {
                    override fun onCreate(savedInstanceState: Bundle?) {
                        super.onCreate(savedInstanceState)
                        Lionscope.reportFullyDrawn()
                    }
                }
                """,
                StandardCharsets.UTF_8);

        Files.writeString(
                srcDir.resolve("CompatNetworkFixtures.kt"),
                """
                package com.example.testapp

                import android.content.Context
                import android.database.sqlite.SQLiteDatabase
                import android.database.sqlite.SQLiteOpenHelper
                import java.io.InputStream
                import java.net.HttpURLConnection
                import java.net.Proxy
                import java.net.URL
                import okhttp3.OkHttpClient
                import okhttp3.Request

                /**
                 * Exercises the bytecode shapes transformed by Firebase Performance, Sentry, New Relic, JaCoCo,
                 * and Lionscope's network/SQLite hooks. Never called against real external endpoints.
                 */
                object CompatNetworkFixtures {
                    fun openUrlConnection(urlText: String): HttpURLConnection {
                        val url = URL(urlText)
                        return url.openConnection() as HttpURLConnection
                    }

                    fun openUrlConnectionWithProxy(urlText: String): HttpURLConnection {
                        val url = URL(urlText)
                        return url.openConnection(Proxy.NO_PROXY) as HttpURLConnection
                    }

                    fun openUrlStream(urlText: String): InputStream {
                        val url = URL(urlText)
                        return url.openStream()
                    }

                    fun executeOkHttp(urlText: String): Int {
                        val client = OkHttpClient.Builder().build()
                        val req = Request.Builder().url(urlText).build()
                        client.newCall(req).execute().use { response ->
                            return response.code
                        }
                    }

                    fun executeSqlite(context: Context): Int {
                        val helper = object : SQLiteOpenHelper(context, "compat.db", null, 1) {
                            override fun onCreate(db: SQLiteDatabase) {
                                db.execSQL("CREATE TABLE items(id INTEGER PRIMARY KEY)")
                            }

                            override fun onUpgrade(db: SQLiteDatabase, oldVersion: Int, newVersion: Int) {}
                        }
                        val db = helper.readableDatabase
                        db.rawQuery("SELECT 1", null).use { cursor ->
                            return cursor.count
                        }
                    }
                }
                """,
                StandardCharsets.UTF_8);

        for (CompatPluginSpec spec : scenario.plugins()) {
            spec.writeExtraFiles(appDir);
        }
    }

    static void assertVisitorOrderMatchesApplyOrder(
            CompatScenario scenario,
            List<String> visitors,
            int probeIndex,
            List<String> runtimeObs,
            List<String> executedTasks) {
        for (CompatPluginSpec spec : scenario.plugins()) {
            if (!spec.expectsAsmVisitor()) {
                continue;
            }
            String substr = spec.expectedVisitorClassSubstring().toLowerCase(Locale.ROOT);
            int matchedCount = 0;
            for (int i = 0; i < visitors.size(); i++) {
                if (visitors.get(i).toLowerCase(Locale.ROOT).contains(substr)) {
                    matchedCount++;
                    if (scenario.applyOrder() == ApplyOrder.LIONSCOPE_FIRST && probeIndex > i) {
                        throw new AssertionError(
                                "Expected Lionscope visitor slot (index "
                                        + probeIndex
                                        + ") before "
                                        + spec.id()
                                        + " visitor (index "
                                        + i
                                        + ") in LIONSCOPE_FIRST order; visitors="
                                        + visitors);
                    }
                    if (scenario.applyOrder() == ApplyOrder.OTHER_FIRST && probeIndex < i) {
                        throw new AssertionError(
                                "Expected Lionscope visitor slot (index "
                                        + probeIndex
                                        + ") after "
                                        + spec.id()
                                        + " visitor (index "
                                        + i
                                        + ") in OTHER_FIRST order; visitors="
                                        + visitors);
                    }
                }
            }
            if (matchedCount == 0) {
                throw new AssertionError(
                        "Expected at least one AGP ASM visitor matching '"
                                + substr
                                + "' for "
                                + spec.id()
                                + " so apply-order check cannot pass silently; visitors="
                                + visitors);
            }
        }

        if (scenario.plugins().contains(CompatPluginSpec.FIREBASE_PERF)) {
            boolean sawFirebaseOpenStream = runtimeObs.stream()
                    .anyMatch(l -> l.contains("CompatNetworkFixtures.openUrlStream -> ")
                            && l.contains("FirebasePerfUrlConnection.openStream"));
            boolean sawLionscopeOrRawOpenStream = runtimeObs.stream()
                    .anyMatch(l -> l.contains("CompatNetworkFixtures.openUrlStream -> java/net/URL.openStream")
                            || l.contains("CompatNetworkFixtures.openUrlStream -> io/github/risyadul/lionscope/hooks/UrlHooks.openStream"));
            if (scenario.applyOrder() == ApplyOrder.LIONSCOPE_FIRST && !sawLionscopeOrRawOpenStream) {
                throw new AssertionError(
                        "Expected LIONSCOPE_FIRST observer to see Lionscope UrlHooks.openStream (or raw URL.openStream) before Firebase Perf; obs="
                                + runtimeObs);
            }
            if (scenario.applyOrder() == ApplyOrder.LIONSCOPE_FIRST && sawFirebaseOpenStream) {
                throw new AssertionError(
                        "Expected LIONSCOPE_FIRST observer to run before Firebase Perf rewrites URL.openStream; obs="
                                + runtimeObs);
            }
            if (scenario.applyOrder() == ApplyOrder.OTHER_FIRST && !sawFirebaseOpenStream) {
                throw new AssertionError(
                        "Expected OTHER_FIRST observer to see FirebasePerfUrlConnection.openStream after Firebase Perf; obs="
                                + runtimeObs);
            }
        }

        if (scenario.plugins().contains(CompatPluginSpec.HILT)) {
            boolean sawRawSuper = runtimeObs.stream()
                    .anyMatch(l -> l.equals(
                            "CLASS com/example/testapp/CompatHiltActivity super=androidx/appcompat/app/AppCompatActivity"));
            boolean sawHiltSuper = runtimeObs.stream()
                    .anyMatch(l -> l.equals(
                            "CLASS com/example/testapp/CompatHiltActivity super=com/example/testapp/Hilt_CompatHiltActivity"));
            if (scenario.applyOrder() == ApplyOrder.LIONSCOPE_FIRST && !sawRawSuper) {
                throw new AssertionError(
                        "Expected LIONSCOPE_FIRST observer to see pre-Hilt superclass; obs=" + runtimeObs);
            }
            if (scenario.applyOrder() == ApplyOrder.OTHER_FIRST && !sawHiltSuper) {
                throw new AssertionError(
                        "Expected OTHER_FIRST observer to see Hilt-rewritten superclass; obs=" + runtimeObs);
            }
        }

        assertPostAsmPipelineOrder(scenario, runtimeObs, executedTasks);
    }

    static void assertPostAsmPipelineOrder(
            CompatScenario scenario, List<String> runtimeObs, List<String> executedTasks) {
        int asmIdx = executedTasks.indexOf(":app:transformDebugClassesWithAsm");
        int newRelicIdx = executedTasks.indexOf(":app:newrelicTransformClassesForDebug");
        int jacocoIdx = executedTasks.indexOf(":app:jacocoDebug");

        if (scenario.plugins().contains(CompatPluginSpec.NEW_RELIC)) {
            if (asmIdx < 0 || newRelicIdx < 0 || newRelicIdx <= asmIdx) {
                throw new AssertionError(
                        "Expected :app:newrelicTransformClassesForDebug after :app:transformDebugClassesWithAsm; "
                                + "asmIdx="
                                + asmIdx
                                + ", newRelicIdx="
                                + newRelicIdx
                                + ", tasks="
                                + executedTasks);
            }
            boolean probeSawNewRelic = runtimeObs.stream()
                    .anyMatch(l -> l.toLowerCase(Locale.ROOT).contains("newrelic"));
            if (probeSawNewRelic) {
                throw new AssertionError(
                        "Expected New Relic not to have rewritten bytecode before Lionscope's ASM slot; obs="
                                + runtimeObs);
            }
        }

        if (scenario.plugins().contains(CompatPluginSpec.JACOCO)) {
            if (asmIdx < 0 || jacocoIdx < 0 || jacocoIdx <= asmIdx) {
                throw new AssertionError(
                        "Expected :app:jacocoDebug after :app:transformDebugClassesWithAsm; asmIdx="
                                + asmIdx
                                + ", jacocoIdx="
                                + jacocoIdx
                                + ", tasks="
                                + executedTasks);
            }
            if (scenario.plugins().contains(CompatPluginSpec.NEW_RELIC) && jacocoIdx <= newRelicIdx) {
                throw new AssertionError(
                        "Expected :app:jacocoDebug after :app:newrelicTransformClassesForDebug; newRelicIdx="
                                + newRelicIdx
                                + ", jacocoIdx="
                                + jacocoIdx
                                + ", tasks="
                                + executedTasks);
            }
        }
    }

    static List<String> findD8Warnings(String buildOutput) {
        List<String> matches = new ArrayList<>();
        if (buildOutput == null || buildOutput.isEmpty()) {
            return matches;
        }
        for (String line : buildOutput.split("\r?\n")) {
            if (isKnownBenignD8Line(line)) {
                continue;
            }
            for (Pattern pattern : D8_WARNING_PATTERNS) {
                if (pattern.matcher(line).find()) {
                    matches.add(line.trim());
                    break;
                }
            }
        }
        return matches;
    }

    private static boolean isKnownBenignD8Line(String line) {
        for (Pattern pattern : KNOWN_BENIGN_D8_PATTERNS) {
            if (pattern.matcher(line).find()) {
                return true;
            }
        }
        return false;
    }

    static void assertNoUploadTasksExecuted(CompatScenario scenario, List<String> executedTaskPaths) {
        List<String> forbidden = new ArrayList<>();
        for (String path : executedTaskPaths) {
            String lower = path.toLowerCase(Locale.ROOT);
            for (String fragment : FORBIDDEN_UPLOAD_TASK_FRAGMENTS) {
                if (lower.contains(fragment)) {
                    forbidden.add(path);
                    break;
                }
            }
        }
        if (!forbidden.isEmpty()) {
            throw new AssertionError(
                    "Forbidden network/upload task(s) executed in " + scenario.id() + ": " + forbidden);
        }
    }

    private static Path findDebugApk(Path apkDir) throws IOException {
        if (!Files.isDirectory(apkDir)) {
            throw new IOException("Expected debug APK output directory not found: " + apkDir);
        }
        try (Stream<Path> walk = Files.walk(apkDir)) {
            return walk.filter(p -> Files.isRegularFile(p) && p.getFileName().toString().endsWith(".apk"))
                    .findFirst()
                    .orElseThrow(() -> new IOException("No .apk found in " + apkDir));
        }
    }

    private static void writeScenarioReport(CompatBuildResult result) throws IOException {
        if (REPORT_DIR.isEmpty()) {
            return;
        }
        Path dir = Path.of(REPORT_DIR);
        Files.createDirectories(dir);
        StringBuilder sb = new StringBuilder();
        sb.append("scenario=").append(result.scenario().id()).append("\n");
        sb.append("label=").append(result.scenario().label()).append("\n");
        sb.append("plugins=").append(result.scenario().pluginIdsSummary()).append("\n");
        sb.append("applyOrder=").append(result.scenario().applyOrder().id()).append("\n");
        sb.append("durationMs=").append(result.durationMs()).append("\n");
        sb.append("dexFiles=").append(result.dex().dexFileCount()).append("\n");
        sb.append("d8Warnings=").append(result.d8Warnings().size()).append("\n");
        sb.append("bytecodePipelineTasks:\n");
        for (String taskPath : result.executedTaskPaths()) {
            String lower = taskPath.toLowerCase(Locale.ROOT);
            if (lower.contains("compile")
                    || lower.contains("ksp")
                    || lower.contains("asm")
                    || lower.contains("transform")
                    || lower.contains("jacoco")
                    || lower.contains("dex")
                    || lower.contains("newrelic")
                    || lower.contains("sentry")
                    || lower.contains("lionscope")) {
                sb.append("  ").append(taskPath).append("\n");
            }
        }
        sb.append("asmVisitors:\n");
        for (int i = 0; i < result.registeredAsmVisitors().size(); i++) {
            sb.append("  ").append(i).append(": ").append(result.registeredAsmVisitors().get(i)).append("\n");
        }
        sb.append("runtimeProbeObservations:\n");
        for (String obs : result.runtimeProbeObservations()) {
            sb.append("  ").append(obs).append("\n");
        }
        sb.append("compatNetworkFixturesDexInvocations:\n");
        for (String inv : result.dex().invocationsFrom("com.example.testapp.CompatNetworkFixtures")) {
            if (inv.contains("URL")
                    || inv.contains("FirebasePerf")
                    || inv.contains("newrelic")
                    || inv.contains("sentry")
                    || inv.contains("okhttp3")
                    || inv.contains("jacoco")
                    || inv.contains("lionscope")) {
                sb.append("  ").append(inv).append("\n");
            }
        }
        sb.append("urlHooksDexInvocations:\n");
        for (String inv : result.dex().invocationsFrom("io.github.risyadul.lionscope.hooks.UrlHooks")) {
            sb.append("  ").append(inv).append("\n");
        }
        sb.append("okHttpClientDexInvocations:\n");
        for (String inv : result.dex().invocationsFrom("okhttp3.OkHttpClient")) {
            if (inv.contains("lionscope") || inv.contains("sentry") || inv.contains("newrelic") || inv.contains("FirebasePerf")) {
                sb.append("  ").append(inv).append("\n");
            }
        }
        sb.append("realCallGetResponseWithInterceptorChainDexInvocations:\n");
        for (Map.Entry<String, List<String>> entry : result.dex()
                .methodInvocationsMatching("okhttp3.internal.connection.RealCall", "getResponseWithInterceptorChain")
                .entrySet()) {
            sb.append("  method=").append(entry.getKey()).append("\n");
            for (String call : entry.getValue()) {
                sb.append("    ").append(call).append("\n");
            }
        }
        Files.writeString(
                dir.resolve(result.scenario().id() + ".txt"), sb.toString(), StandardCharsets.UTF_8);
    }
}
