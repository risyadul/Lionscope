package io.github.risyadul.lionscope.gradle;

import static org.junit.Assert.assertArrayEquals;
import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Map;
import org.gradle.testkit.runner.BuildResult;
import org.gradle.testkit.runner.GradleRunner;
import org.gradle.testkit.runner.TaskOutcome;
import org.junit.Before;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

/**
 * Gradle TestKit functional tests for issue #73:
 * <ul>
 *   <li>{@code lionscopeLibraries<Variant>} table contents for sample-like dependencies and cache hits when
 *       the classpath is unchanged.</li>
 *   <li>{@code lionscopeBuildInfo<Variant>} main process name resolution from the merged manifest.</li>
 *   <li>Cache-safe {@code lionscopeMethodLabels<Variant>} id → label table remaining complete on warm-cache
 *       rebuilds without visitor side effects.</li>
 *   <li>{@code lionscopeReport<Variant>} hook counts, missed APM call sites, and libraries found but not
 *       hooked (OkHttp 3, Room 3).</li>
 *   <li>Lionscope's own classes excluded and {@code -Plionscope.enabled=false} disabling instrumentation
 *       tasks cleanly.</li>
 * </ul>
 */
public class LionscopeInstrumentationPlumbingTest {

    @Rule
    public TemporaryFolder tmp = new TemporaryFolder();

    private Path sdkRepo;

    @Before
    public void setUp() throws Exception {
        sdkRepo = tmp.newFolder("sdk-repo").toPath();
        TestProjectBuilder.publishSyntheticSdkArtifacts(sdkRepo, TestProjectBuilder.PLUGIN_VERSION);
    }

    @Test
    public void libraryTableAndMethodLabelsCoverSampleClasspathAndStayCompleteOnWarmCacheBuilds()
            throws Exception {
        Path projectDir = newProjectDir("sample-classpath-cache");
        Path cacheDir = tmp.newFolder("warm-cache").toPath();
        TestProjectBuilder.writeSettings(projectDir, sdkRepo, cacheDir, ":app", ":feature");
        TestProjectBuilder.writeRootBuild(projectDir, TestProjectBuilder.DEFAULT_AGP);

        // Local Android library module (app-owned code; must NOT appear in third-party library table).
        Path featureDir = projectDir.resolve("feature");
        Files.createDirectories(featureDir.resolve("src/main/java/com/example/feature"));
        Files.writeString(
                featureDir.resolve("build.gradle.kts"),
                """
                plugins {
                    id("com.android.library")
                }
                android {
                    namespace = "com.example.feature"
                    compileSdk = 36
                    defaultConfig { minSdk = 23 }
                    compileOptions {
                        sourceCompatibility = JavaVersion.VERSION_1_8
                        targetCompatibility = JavaVersion.VERSION_1_8
                    }
                }
                """,
                StandardCharsets.UTF_8);
        Files.writeString(
                featureDir.resolve("src/main/java/com/example/feature/FeatureHelper.java"),
                """
                package com.example.feature;
                public final class FeatureHelper {
                    public static String name() { return "feature".trim(); }
                }
                """,
                StandardCharsets.UTF_8);

        // App module with representative dependencies from android-sdk/sample plus verification of generated
        // LionscopeLibraries and LionscopeBuildInfo classes compiling on the debug classpath.
        String appSource = """
                package com.example.testapp;

                import android.app.Activity;
                import android.os.Bundle;
                import com.example.feature.FeatureHelper;
                import io.github.risyadul.lionscope.Lionscope;
                import io.github.risyadul.lionscope.internal.LionscopeBuildInfo;
                import io.github.risyadul.lionscope.internal.LionscopeLibraries;

                public class MainActivity extends Activity {
                    @Override
                    protected void onCreate(Bundle savedInstanceState) {
                        super.onCreate(savedInstanceState);
                        String proc = LionscopeBuildInfo.MAIN_PROCESS_NAME;
                        String lib = LionscopeLibraries.libraryForClass("okhttp3.OkHttpClient");
                        if (proc != null && lib != null && FeatureHelper.name() != null) {
                            Lionscope.reportFullyDrawn();
                        }
                    }
                }
                """;
        TestProjectBuilder.writeMinimalAppModule(
                projectDir,
                "app",
                """
                dependencies {
                    implementation(project(":feature"))
                    implementation("com.squareup.okhttp3:okhttp:4.12.0")
                    implementation("androidx.room:room-runtime:2.7.2")
                    implementation("androidx.navigation:navigation-runtime:2.7.7")
                    implementation("io.reactivex.rxjava2:rxjava:2.2.21")
                }
                """,
                null,
                appSource);

        // Cold build populates caches and generates all tables.
        BuildResult cold = runner(
                        projectDir,
                        ":app:assembleDebug",
                        "--configuration-cache",
                        "--build-cache")
                .build();
        assertEquals(TaskOutcome.SUCCESS, cold.task(":app:lionscopeLibrariesDebug").getOutcome());
        assertEquals(TaskOutcome.SUCCESS, cold.task(":app:lionscopeBuildInfoDebug").getOutcome());
        assertEquals(TaskOutcome.SUCCESS, cold.task(":app:lionscopeMethodLabelsDebug").getOutcome());
        assertEquals(TaskOutcome.SUCCESS, cold.task(":app:lionscopeReportDebug").getOutcome());
        assertNotNull(
                "Active HookRegistry (OkHttp + UrlConnection) should run transformDebugClassesWithAsm",
                cold.task(":app:transformDebugClassesWithAsm"));
        assertEquals(TaskOutcome.SUCCESS, cold.task(":app:transformDebugClassesWithAsm").getOutcome());

        Path librariesJson = projectDir.resolve("app/build/intermediates/lionscope/debug/libraries.json");
        Path methodLabelsTsv = projectDir.resolve("app/build/outputs/lionscope/debug/method-labels.tsv");
        Path reportTxt = projectDir.resolve("app/build/reports/lionscope/instrumentation-report-debug.txt");
        assertTrue(Files.isRegularFile(librariesJson));
        assertTrue(Files.isRegularFile(methodLabelsTsv));
        assertTrue(Files.isRegularFile(reportTxt));
        String coldReportText = Files.readString(reportTxt, StandardCharsets.UTF_8);
        assertTrue(
                "Expected OkHttpHooks.interceptors count in report:\n" + coldReportText,
                coldReportText.contains("OkHttpHooks.interceptors: 1"));
        assertTrue(
                "Expected NavHooks.created count in report:\n" + coldReportText,
                coldReportText.contains("NavHooks.created: 1"));
        assertTrue(
                "Expected RoomHooks.built count in report:\n" + coldReportText,
                coldReportText.contains("RoomHooks.built: 1"));

        LibraryTable table = LibraryTable.readJson(librariesJson);
        LibraryInfo okhttp = table.lookupClass("okhttp3.OkHttpClient");
        assertNotNull("Expected okhttp3 in library table", okhttp);
        assertEquals("com.squareup.okhttp3:okhttp", okhttp.coordinate());
        assertEquals("4.12.0", okhttp.getVersion());

        LibraryInfo room = table.lookupClass("androidx.room.RoomDatabase");
        assertNotNull("Expected androidx.room in library table", room);
        assertTrue("Expected androidx.room:room-runtime*, got " + room.coordinate(), room.coordinate().startsWith("androidx.room:room-runtime"));
        assertEquals("2.7.2", room.getVersion());

        LibraryInfo nav = table.lookupClass("androidx.navigation.NavController");
        assertNotNull("Expected androidx.navigation in library table", nav);
        assertEquals("2.7.7", nav.getVersion());

        LibraryInfo rx = table.lookupClass("io.reactivex.Observable");
        assertNotNull("Expected io.reactivex in library table", rx);
        assertEquals("io.reactivex.rxjava2:rxjava", rx.coordinate());
        assertEquals("2.2.21", rx.getVersion());

        // Local project modules and Lionscope's own SDK must NOT appear in the third-party library table.
        assertNull(table.lookupClass("com.example.feature.FeatureHelper"));
        assertNull(table.lookupClass("com.example.testapp.MainActivity"));
        assertNull(table.findLibrary(LionscopeGradlePlugin.SDK_GROUP + ":lionscope"));

        // Verify method-labels.tsv contains app, feature, and library methods, and excludes Lionscope's own SDK.
        MethodLabelTable labels = MethodLabelTable.readTsv(methodLabelsTsv);
        int mainOnCreateId = MethodIdHash.computeId(
                "com/example/testapp/MainActivity", "onCreate", "(Landroid/os/Bundle;)V");
        assertFalse("Expected MainActivity.onCreate in method-labels.tsv", labels.lookup(mainOnCreateId).isEmpty());
        assertEquals("", labels.lookup(mainOnCreateId).get(0).getLibrary());

        int featureNameId = MethodIdHash.computeId(
                "com/example/feature/FeatureHelper", "name", "()Ljava/lang/String;");
        assertFalse("Expected FeatureHelper.name in method-labels.tsv", labels.lookup(featureNameId).isEmpty());

        boolean sawOkHttpMethod = false;
        for (MethodLabelEntry entry : labels.getEntries()) {
            if ("com.squareup.okhttp3:okhttp".equals(entry.getLibrary())) {
                sawOkHttpMethod = true;
            }
            assertFalse(
                    "Lionscope own SDK method leaked into method-labels.tsv: " + entry,
                    entry.getLabel().startsWith("io.github.risyadul.lionscope.probe.")
                            || entry.getLabel().startsWith("io.github.risyadul.lionscope.hooks.")
                            || entry.getLabel().startsWith("io.github.risyadul.lionscope.internal.")
                            || entry.getLabel().startsWith("io.github.risyadul.lionscope.LionscopeRuntime."));
        }
        assertTrue("Expected OkHttp methods attributed in method-labels.tsv", sawOkHttpMethod);

        byte[] coldLibrariesBytes = Files.readAllBytes(librariesJson);
        byte[] coldLabelsBytes = Files.readAllBytes(methodLabelsTsv);

        // Clean + warm-cache second build: all cacheable Lionscope tasks must hit FROM-CACHE and stay complete!
        runner(projectDir, ":app:clean", "--configuration-cache").build();
        BuildResult warmCache = runner(
                        projectDir,
                        ":app:assembleDebug",
                        "--configuration-cache",
                        "--build-cache")
                .build();
        assertEquals(TaskOutcome.FROM_CACHE, warmCache.task(":app:lionscopeLibrariesDebug").getOutcome());
        assertEquals(TaskOutcome.FROM_CACHE, warmCache.task(":app:lionscopeBuildInfoDebug").getOutcome());
        assertEquals(TaskOutcome.FROM_CACHE, warmCache.task(":app:transformDebugClassesWithAsm").getOutcome());
        assertEquals(TaskOutcome.FROM_CACHE, warmCache.task(":app:lionscopeMethodLabelsDebug").getOutcome());
        assertEquals(TaskOutcome.FROM_CACHE, warmCache.task(":app:lionscopeReportDebug").getOutcome());
        assertArrayEquals(
                "libraries.json must be identical after warm-cache rebuild",
                coldLibrariesBytes,
                Files.readAllBytes(librariesJson));
        assertArrayEquals(
                "method-labels.tsv must stay complete and identical after warm-cache rebuild",
                coldLabelsBytes,
                Files.readAllBytes(methodLabelsTsv));

        // Edit app source ONLY (classpath unchanged): lionscopeLibrariesDebug must stay UP-TO-DATE while
        // method-labels.tsv updates with the new app method AND keeps all library methods intact!
        Path mainActivityFile = projectDir.resolve("app/src/main/java/com/example/testapp/MainActivity.java");
        String editedSource = Files.readString(mainActivityFile, StandardCharsets.UTF_8)
                .replace("Lionscope.reportFullyDrawn();", "Lionscope.reportFullyDrawn(); helperStep();")
                .replace("    }\n}", "    }\n    private void helperStep() { System.nanoTime(); }\n}");
        Files.writeString(mainActivityFile, editedSource, StandardCharsets.UTF_8);

        BuildResult incremental = runner(
                        projectDir,
                        ":app:assembleDebug",
                        "--configuration-cache",
                        "--build-cache")
                .build();
        assertEquals(TaskOutcome.UP_TO_DATE, incremental.task(":app:lionscopeLibrariesDebug").getOutcome());
        assertEquals(TaskOutcome.UP_TO_DATE, incremental.task(":app:lionscopeBuildInfoDebug").getOutcome());
        MethodLabelTable updatedLabels = MethodLabelTable.readTsv(methodLabelsTsv);
        int helperId = MethodIdHash.computeId("com/example/testapp/MainActivity", "helperStep", "()V");
        assertFalse("Expected new helperStep method in updated method-labels.tsv", updatedLabels.lookup(helperId).isEmpty());
        assertTrue(
                "Expected library methods to stay complete after app-only edit",
                updatedLabels.getEntries().stream()
                        .anyMatch(e -> "com.squareup.okhttp3:okhttp".equals(e.getLibrary())));
    }

    @Test
    public void buildInfoResolvesCustomProcessNameFromMergedManifest() throws Exception {
        Path projectDir = newProjectDir("custom-process-name");
        TestProjectBuilder.writeSettings(projectDir, sdkRepo, null, ":app");
        TestProjectBuilder.writeRootBuild(projectDir, TestProjectBuilder.DEFAULT_AGP);
        String customProcessManifest = """
                <?xml version="1.0" encoding="utf-8"?>
                <manifest xmlns:android="http://schemas.android.com/apk/res/android">
                    <application android:label="TestApp" android:process=":customMain">
                        <activity android:name=".MainActivity" android:exported="true">
                            <intent-filter>
                                <action android:name="android.intent.action.MAIN" />
                                <category android:name="android.intent.category.LAUNCHER" />
                            </intent-filter>
                        </activity>
                    </application>
                </manifest>
                """;
        TestProjectBuilder.writeMinimalAppModule(projectDir, "app", "", customProcessManifest, null);

        BuildResult result = runner(projectDir, ":app:lionscopeBuildInfoDebug").build();
        assertEquals(TaskOutcome.SUCCESS, result.task(":app:lionscopeBuildInfoDebug").getOutcome());

        Path generated = projectDir.resolve(
                "app/build/generated/java/lionscopeBuildInfoDebug/io/github/risyadul/lionscope/internal/LionscopeBuildInfo.java");
        assertTrue("Expected generated LionscopeBuildInfo.java", Files.isRegularFile(generated));
        String content = Files.readString(generated, StandardCharsets.UTF_8);
        assertTrue(
                "Expected MAIN_PROCESS_NAME = \"com.example.testapp:customMain\", got:\n" + content,
                content.contains("MAIN_PROCESS_NAME = \"com.example.testapp:customMain\""));
    }

    @Test
    public void buildReportListsHookCountsMissedApmCallSitesAndUnhookedLibrariesOkHttp3AndRoom3()
            throws Exception {
        Path extraRepo = tmp.newFolder("extra-repo").toPath();
        TestProjectBuilder.publishSyntheticJarArtifact(
                extraRepo,
                "com.squareup.okhttp3",
                "okhttp",
                "3.14.9",
                Map.of(
                        "okhttp3/OkHttpClient.java",
                        """
                        package okhttp3;
                        public class OkHttpClient {
                            public String ping() { return "okhttp3"; }
                        }
                        """));
        TestProjectBuilder.publishSyntheticJarArtifact(
                extraRepo,
                "androidx.room3",
                "room-runtime",
                "3.0.0-alpha01",
                Map.of(
                        "androidx/room3/RoomDatabase.java",
                        """
                        package androidx.room3;
                        public abstract class RoomDatabase {}
                        """));
        TestProjectBuilder.publishSyntheticJarArtifact(
                extraRepo,
                "com.google.firebase",
                "firebase-perf",
                "21.0.0",
                Map.of(
                        "com/google/firebase/perf/network/FirebasePerfUrlConnection.java",
                        """
                        package com.google.firebase.perf.network;
                        public final class FirebasePerfUrlConnection {
                            public static Object openConnection(Object url) { return url; }
                        }
                        """));

        Path projectDir = newProjectDir("build-report-contents");
        TestProjectBuilder.writeSettingsWithExtraRepo(projectDir, sdkRepo, extraRepo, null, ":app");
        TestProjectBuilder.writeRootBuild(projectDir, TestProjectBuilder.DEFAULT_AGP);

        String callerSource = """
                package com.example.testapp;

                import android.app.Activity;
                import android.os.Bundle;
                import com.google.firebase.perf.network.FirebasePerfUrlConnection;
                import java.net.URL;
                import okhttp3.OkHttpClient;

                public class MainActivity extends Activity {
                    @Override
                    protected void onCreate(Bundle savedInstanceState) {
                        super.onCreate(savedInstanceState);
                        try {
                            Object wrapped = new URL("https://example.test").openConnection();
                            FirebasePerfUrlConnection.openConnection(wrapped);
                        } catch (Exception ignored) {
                        }
                        new OkHttpClient().ping();
                    }
                }
                """;
        TestProjectBuilder.writeMinimalAppModule(
                projectDir,
                "app",
                """
                dependencies {
                    implementation("com.squareup.okhttp3:okhttp:3.14.9")
                    implementation("androidx.room3:room-runtime:3.0.0-alpha01")
                    implementation("com.google.firebase:firebase-perf:21.0.0")
                }
                """,
                null,
                callerSource);

        BuildResult result = runner(projectDir, ":app:assembleDebug").build();
        assertEquals(TaskOutcome.SUCCESS, result.task(":app:lionscopeReportDebug").getOutcome());

        Path textReport = projectDir.resolve("app/build/reports/lionscope/instrumentation-report-debug.txt");
        Path jsonReport = projectDir.resolve("app/build/reports/lionscope/instrumentation-report-debug.json");
        assertTrue(Files.isRegularFile(textReport));
        assertTrue(Files.isRegularFile(jsonReport));

        String text = Files.readString(textReport, StandardCharsets.UTF_8);
        String json = Files.readString(jsonReport, StandardCharsets.UTF_8);

        assertTrue("Expected hook count in report:\n" + text, text.contains("UrlHooks.openConnection: 1"));
        assertTrue(
                "Expected missed Firebase Performance call site in report:\n" + text,
                text.contains("com.example.testapp.MainActivity.onCreate -> "
                        + "com.google.firebase.perf.network.FirebasePerfUrlConnection.openConnection "
                        + "[Firebase Performance, URL.openConnection] (x1)"));
        assertTrue("Expected OkHttp 3 unhooked entry in report:\n" + text, text.contains("com.squareup.okhttp3:okhttp:3.14.9"));
        assertFalse(
                "OkHttp 3.x must not be hooked by OkHttpInterceptorsHook:\n" + text,
                text.contains("OkHttpHooks.interceptors"));
        assertTrue("Expected Room 3 unhooked entry in report:\n" + text, text.contains("androidx.room3:room-runtime:3.0.0-alpha01"));

        assertTrue("Expected JSON totalHookSites=1:\n" + json, json.contains("\"totalHookSites\": 1"));
        assertTrue("Expected JSON Firebase Performance entry:\n" + json, json.contains("\"tool\": \"Firebase Performance\""));
        assertTrue("Expected JSON Room 3 entry:\n" + json, json.contains("\"coordinate\": \"androidx.room3:room-runtime\""));

        // Warnings should also appear in the Gradle build output.
        assertTrue(result.getOutput().contains("com.squareup.okhttp3:okhttp:3.14.9"));
        assertTrue(result.getOutput().contains("androidx.room3:room-runtime:3.0.0-alpha01"));
    }

    @Test
    public void offSwitchSkipsAllDebugInstrumentationTasksWhileKeepingReleaseCheckActive() throws Exception {
        Path projectDir = newProjectDir("off-switch-plumbing");
        TestProjectBuilder.writeSettings(projectDir, sdkRepo, null, ":app");
        TestProjectBuilder.writeRootBuild(projectDir, TestProjectBuilder.DEFAULT_AGP);
        TestProjectBuilder.writeMinimalAppModule(projectDir, "app", "", null, null);

        BuildResult result = runner(
                        projectDir, ":app:assembleDebug", ":app:assembleRelease", "-Plionscope.enabled=false")
                .build();
        assertEquals(TaskOutcome.SUCCESS, result.task(":app:assembleDebug").getOutcome());
        assertNull(result.task(":app:lionscopeLibrariesDebug"));
        assertNull(result.task(":app:lionscopeBuildInfoDebug"));
        assertNull(result.task(":app:lionscopeMethodLabelsDebug"));
        assertNull(result.task(":app:lionscopeReportDebug"));
        assertNull(result.task(":app:lionscopeCheckManifestDebug"));
        assertEquals(TaskOutcome.SUCCESS, result.task(":app:lionscopeCheckRelease").getOutcome());
    }

    @Test
    public void librariesTaskWarnsWhenLenientViewSkipsUnresolvedDependency() throws Exception {
        Path projectDir = newProjectDir("unresolved-library-warning");
        TestProjectBuilder.writeSettings(projectDir, sdkRepo, null, ":app");
        TestProjectBuilder.writeRootBuild(projectDir, TestProjectBuilder.DEFAULT_AGP);
        TestProjectBuilder.writeMinimalAppModule(
                projectDir,
                "app",
                """
                lionscope {
                    addDependencies.set(false)
                }
                dependencies {
                    implementation("com.example.nonexistent:missing-artifact:9.9.9")
                }
                """,
                null,
                null);

        BuildResult result = runner(projectDir, ":app:lionscopeLibrariesDebug").build();
        assertEquals(TaskOutcome.SUCCESS, result.task(":app:lionscopeLibrariesDebug").getOutcome());
        assertTrue(
                "Expected warning naming unresolved dependency in:\n" + result.getOutput(),
                result.getOutput().contains("skipped unresolved dependency while building library table")
                        && result.getOutput().contains("com.example.nonexistent:missing-artifact:9.9.9"));
    }

    @Test
    public void librariesTaskWarnsWhenLenientViewSwallowsArtifactTransformFailure() throws Exception {
        Path extraRepo = tmp.newFolder("corrupt-aar-repo").toPath();
        // Publish a valid POM so graph-level resolution succeeds (no UnresolvedDependencyResult), paired
        // with corrupt non-ZIP AAR bytes so AGP's android-classes-jar transform fails inside the lenient view.
        Path artifactDir = extraRepo.resolve("com/example/corrupt/broken-aar/1.0.0");
        Files.createDirectories(artifactDir);
        Files.writeString(
                artifactDir.resolve("broken-aar-1.0.0.pom"),
                """
                <?xml version="1.0" encoding="UTF-8"?>
                <project xmlns="http://maven.apache.org/POM/4.0.0">
                  <modelVersion>4.0.0</modelVersion>
                  <groupId>com.example.corrupt</groupId>
                  <artifactId>broken-aar</artifactId>
                  <version>1.0.0</version>
                  <packaging>aar</packaging>
                </project>
                """,
                StandardCharsets.UTF_8);
        Files.writeString(
                artifactDir.resolve("broken-aar-1.0.0.aar"),
                "not-a-valid-zip-archive",
                StandardCharsets.UTF_8);

        Path projectDir = newProjectDir("corrupt-aar-warning");
        TestProjectBuilder.writeSettingsWithExtraRepo(projectDir, sdkRepo, extraRepo, null, ":app");
        TestProjectBuilder.writeRootBuild(projectDir, TestProjectBuilder.DEFAULT_AGP);
        TestProjectBuilder.writeMinimalAppModule(
                projectDir,
                "app",
                """
                lionscope {
                    addDependencies.set(false)
                }
                dependencies {
                    implementation("com.example.corrupt:broken-aar:1.0.0")
                }
                """,
                null,
                null);

        BuildResult result = runner(projectDir, ":app:lionscopeLibrariesDebug").build();
        assertEquals(TaskOutcome.SUCCESS, result.task(":app:lionscopeLibrariesDebug").getOutcome());
        assertTrue(
                "Expected artifact/transform failure warning naming broken-aar in:\n" + result.getOutput(),
                result.getOutput().contains("skipped library artifact that failed to resolve or transform")
                        && result.getOutput().contains("broken-aar"));
    }

    @Test
    public void okHttpHookRespectsDslDisableSwitchAndSupportsOkHttp5KmpArtifact() throws Exception {
        // 1. Disabling lionscope.network.okhttp skips hooking OkHttp 4 and records the reason in the report.
        Path disabledDir = newProjectDir("okhttp-disabled-by-dsl");
        TestProjectBuilder.writeSettings(disabledDir, sdkRepo, null, ":app");
        TestProjectBuilder.writeRootBuild(disabledDir, TestProjectBuilder.DEFAULT_AGP);
        TestProjectBuilder.writeMinimalAppModule(
                disabledDir,
                "app",
                """
                lionscope {
                    network {
                        okhttp.set(false)
                        httpUrlConnection.set(false)
                    }
                    navigation {
                        autoTrack.set(false)
                    }
                    storage {
                        autoRegister.set(false)
                    }
                    semantic {
                        sqlite.set(false)
                        inflate.set(false)
                        images.set(false)
                    }
                }
                dependencies {
                    implementation("com.squareup.okhttp3:okhttp:4.12.0")
                }
                """,
                null,
                """
                package com.example.testapp;

                import android.app.Activity;
                import android.os.Bundle;
                import okhttp3.OkHttpClient;

                public class MainActivity extends Activity {
                    @Override
                    protected void onCreate(Bundle savedInstanceState) {
                        super.onCreate(savedInstanceState);
                        new OkHttpClient().interceptors();
                    }
                }
                """);

        BuildResult disabledResult = runner(disabledDir, ":app:assembleDebug").build();
        assertEquals(TaskOutcome.SUCCESS, disabledResult.task(":app:assembleDebug").getOutcome());
        assertEquals(
                "Method probes stay active by default even when network.okhttp is disabled",
                TaskOutcome.SUCCESS,
                disabledResult.task(":app:transformDebugClassesWithAsm").getOutcome());
        String disabledReport = Files.readString(
                disabledDir.resolve("app/build/reports/lionscope/instrumentation-report-debug.txt"),
                StandardCharsets.UTF_8);
        assertFalse(
                "Disabled OkHttp hook must not inject OkHttpHooks.interceptors:\n" + disabledReport,
                disabledReport.contains("OkHttpHooks.interceptors"));
        assertTrue(
                "Disabled OkHttp hook should be reported as unhooked:\n" + disabledReport,
                disabledReport.contains("Disabled by lionscope.network.okhttp = false"));

        Path disabledApk = disabledDir.resolve("app/build/outputs/apk/debug/app-debug.apk");
        io.github.risyadul.lionscope.gradle.compat.CompatDexInspector disabledDex =
                io.github.risyadul.lionscope.gradle.compat.CompatDexInspector.inspectApk(disabledApk);
        assertFalse(
                "Expected okhttp3.OkHttpClient to stay unhooked when lionscope.network.okhttp = false",
                disabledDex
                        .invocationsFrom("okhttp3.OkHttpClient")
                        .contains("io.github.risyadul.lionscope.hooks.OkHttpHooks.interceptors"));

        // 2. OkHttp 5 Android coordinate (com.squareup.okhttp3:okhttp:5.4.0, resolving via Gradle Module Metadata
        //    to okhttp-android / okhttp-jvm) IS hooked cleanly.
        Path okhttp5Dir = newProjectDir("okhttp5-hook");
        TestProjectBuilder.writeSettings(okhttp5Dir, sdkRepo, null, ":app");
        TestProjectBuilder.writeRootBuild(okhttp5Dir, TestProjectBuilder.DEFAULT_AGP);
        TestProjectBuilder.writeMinimalAppModule(
                okhttp5Dir,
                "app",
                """
                dependencies {
                    implementation("com.squareup.okhttp3:okhttp:5.4.0")
                }
                """,
                null,
                """
                package com.example.testapp;

                import android.app.Activity;
                import android.os.Bundle;
                import okhttp3.OkHttpClient;

                public class MainActivity extends Activity {
                    @Override
                    protected void onCreate(Bundle savedInstanceState) {
                        super.onCreate(savedInstanceState);
                        new OkHttpClient().interceptors();
                    }
                }
                """);

        BuildResult okhttp5Result = runner(okhttp5Dir, ":app:assembleDebug").build();
        assertEquals(TaskOutcome.SUCCESS, okhttp5Result.task(":app:assembleDebug").getOutcome());
        LibraryTable okhttp5Table = LibraryTable.readJson(
                okhttp5Dir.resolve("app/build/intermediates/lionscope/debug/libraries.json"));
        LibraryInfo okhttp5Lib = okhttp5Table.lookupClass("okhttp3.OkHttpClient");
        assertNotNull("Expected okhttp3.OkHttpClient in OkHttp 5 libraries.json", okhttp5Lib);
        assertEquals("5.4.0", okhttp5Lib.getVersion());
        String okhttp5Report = Files.readString(
                okhttp5Dir.resolve("app/build/reports/lionscope/instrumentation-report-debug.txt"),
                StandardCharsets.UTF_8);
        assertTrue(
                "Expected OkHttpHooks.interceptors: 1 for OkHttp 5:\n" + okhttp5Report,
                okhttp5Report.contains("OkHttpHooks.interceptors: 1"));

        Path okhttp5Apk = okhttp5Dir.resolve("app/build/outputs/apk/debug/app-debug.apk");
        io.github.risyadul.lionscope.gradle.compat.CompatDexInspector okhttp5Dex =
                io.github.risyadul.lionscope.gradle.compat.CompatDexInspector.inspectApk(okhttp5Apk);
        assertTrue(
                "Expected okhttp3.OkHttpClient in OkHttp 5 debug APK to invoke OkHttpHooks.interceptors, got: "
                        + okhttp5Dex.invocationsFrom("okhttp3.OkHttpClient"),
                okhttp5Dex
                        .invocationsFrom("okhttp3.OkHttpClient")
                        .contains("io.github.risyadul.lionscope.hooks.OkHttpHooks.interceptors"));
    }

    @Test
    public void okHttpExcludePackagesInvalidatesConfigAndBuildCacheAndInstrumentsOnlyExcludedPrefix()
            throws Exception {
        Path projectDir = newProjectDir("okhttp-exclude-cache");
        Path cacheDir = tmp.newFolder("okhttp-exclude-build-cache").toPath();
        TestProjectBuilder.writeSettings(projectDir, sdkRepo, cacheDir, ":app");
        TestProjectBuilder.writeRootBuild(projectDir, TestProjectBuilder.DEFAULT_AGP);

        String extraBuild = """
                lionscope {
                    network {
                        val extra = providers.gradleProperty("testExclude").orNull
                        if (!extra.isNullOrEmpty()) {
                            excludePackages(extra)
                        }
                    }
                }
                dependencies {
                    implementation("com.squareup.okhttp3:okhttp:4.12.0")
                }
                """;
        String mainActivity = """
                package com.example.testapp;

                import android.app.Activity;
                import android.os.Bundle;
                import com.example.analytics.AnalyticsClients;
                import com.example.analytics.AnalyticsSubClient;
                import com.example.analytics2.SiblingClients;
                import okhttp3.OkHttpClient;

                public class MainActivity extends Activity {
                    @Override
                    protected void onCreate(Bundle savedInstanceState) {
                        super.onCreate(savedInstanceState);
                        new OkHttpClient.Builder().build().interceptors();
                        AnalyticsClients.buildClient().interceptors();
                        new AnalyticsSubClient().interceptors();
                        SiblingClients.buildClient().interceptors();
                    }
                }
                """;
        TestProjectBuilder.writeMinimalAppModule(projectDir, "app", extraBuild, null, mainActivity);

        Path analyticsDir = projectDir.resolve("app/src/main/java/com/example/analytics");
        Files.createDirectories(analyticsDir);
        Files.writeString(
                analyticsDir.resolve("AnalyticsClients.java"),
                """
                package com.example.analytics;

                import okhttp3.OkHttpClient;

                public final class AnalyticsClients {
                    public static OkHttpClient buildClient() {
                        return new OkHttpClient.Builder().build();
                    }
                    public static OkHttpClient constructClient() {
                        return new OkHttpClient();
                    }
                }
                """,
                StandardCharsets.UTF_8);
        Files.writeString(
                analyticsDir.resolve("AnalyticsSubClient.java"),
                """
                package com.example.analytics;

                import okhttp3.OkHttpClient;

                public class AnalyticsSubClient extends OkHttpClient {
                    public AnalyticsSubClient() {
                        super();
                    }
                }
                """,
                StandardCharsets.UTF_8);

        Path siblingDir = projectDir.resolve("app/src/main/java/com/example/analytics2");
        Files.createDirectories(siblingDir);
        Files.writeString(
                siblingDir.resolve("SiblingClients.java"),
                """
                package com.example.analytics2;

                import okhttp3.OkHttpClient;

                public final class SiblingClients {
                    public static OkHttpClient buildClient() {
                        return new OkHttpClient.Builder().build();
                    }
                }
                """,
                StandardCharsets.UTF_8);

        Path apk = projectDir.resolve("app/build/outputs/apk/debug/app-debug.apk");

        // Build 1: no excludePackages -> OkHttpClient has interceptors() only, AnalyticsClients has no markExcluded.
        BuildResult build1 = runner(
                        projectDir,
                        ":app:assembleDebug",
                        "--configuration-cache",
                        "--build-cache")
                .build();
        assertEquals(TaskOutcome.SUCCESS, build1.task(":app:transformDebugClassesWithAsm").getOutcome());
        io.github.risyadul.lionscope.gradle.compat.CompatDexInspector dex1 =
                io.github.risyadul.lionscope.gradle.compat.CompatDexInspector.inspectApk(apk);
        assertTrue(dex1.invocationsFrom("okhttp3.OkHttpClient")
                .contains("io.github.risyadul.lionscope.hooks.OkHttpHooks.interceptors"));
        assertFalse(dex1.invocationsFrom("okhttp3.OkHttpClient")
                .contains("io.github.risyadul.lionscope.hooks.OkHttpHooks.onNewBuilder"));
        assertFalse(dex1.invocationsFrom("okhttp3.OkHttpClient$Builder")
                .contains("io.github.risyadul.lionscope.hooks.OkHttpHooks.onBuild"));
        assertFalse(dex1.invocationsFrom("com.example.analytics.AnalyticsClients")
                .contains("io.github.risyadul.lionscope.hooks.OkHttpHooks.markExcluded"));

        // Build 2: add excludePackages("com.example.analytics") -> transformDebugClassesWithAsm MUST re-run!
        BuildResult build2 = runner(
                        projectDir,
                        ":app:assembleDebug",
                        "-PtestExclude=com.example.analytics",
                        "--configuration-cache",
                        "--build-cache")
                .build();
        assertEquals(
                "Changing excludePackages must invalidate transformDebugClassesWithAsm",
                TaskOutcome.SUCCESS,
                build2.task(":app:transformDebugClassesWithAsm").getOutcome());
        io.github.risyadul.lionscope.gradle.compat.CompatDexInspector dex2 =
                io.github.risyadul.lionscope.gradle.compat.CompatDexInspector.inspectApk(apk);
        assertTrue(dex2.invocationsFrom("okhttp3.OkHttpClient")
                .contains("io.github.risyadul.lionscope.hooks.OkHttpHooks.interceptors"));
        assertTrue(dex2.invocationsFrom("okhttp3.OkHttpClient")
                .contains("io.github.risyadul.lionscope.hooks.OkHttpHooks.onNewBuilder"));
        assertTrue(dex2.invocationsFrom("okhttp3.OkHttpClient$Builder")
                .contains("io.github.risyadul.lionscope.hooks.OkHttpHooks.onBuild"));
        assertTrue(dex2.invocationsFrom("com.example.analytics.AnalyticsClients")
                .contains("io.github.risyadul.lionscope.hooks.OkHttpHooks.markExcluded"));
        assertFalse(
                "Subclass super() must not be rewritten to markExcluded",
                dex2.invocationsFrom("com.example.analytics.AnalyticsSubClient")
                        .contains("io.github.risyadul.lionscope.hooks.OkHttpHooks.markExcluded"));
        assertFalse(
                "Prefix boundary: com.example.analytics2 must NOT be marked excluded",
                dex2.invocationsFrom("com.example.analytics2.SiblingClients")
                        .contains("io.github.risyadul.lionscope.hooks.OkHttpHooks.markExcluded"));
        assertFalse(
                "App package must NOT be marked excluded",
                dex2.invocationsFrom("com.example.testapp.MainActivity")
                        .contains("io.github.risyadul.lionscope.hooks.OkHttpHooks.markExcluded"));

        // Build 3: remove excludePackages again -> hits FROM_CACHE from Build 1 and restores clean DEX!
        BuildResult build3 = runner(
                        projectDir,
                        ":app:assembleDebug",
                        "--configuration-cache",
                        "--build-cache")
                .build();
        assertEquals(
                "Restoring empty excludePackages should reuse Build 1's cached ASM transform",
                TaskOutcome.FROM_CACHE,
                build3.task(":app:transformDebugClassesWithAsm").getOutcome());
        io.github.risyadul.lionscope.gradle.compat.CompatDexInspector dex3 =
                io.github.risyadul.lionscope.gradle.compat.CompatDexInspector.inspectApk(apk);
        assertFalse(dex3.invocationsFrom("com.example.analytics.AnalyticsClients")
                .contains("io.github.risyadul.lionscope.hooks.OkHttpHooks.markExcluded"));
    }

    private Path newProjectDir(String name) throws Exception {
        Path dir = tmp.newFolder(name).toPath();
        TestProjectBuilder.writeLocalProperties(dir);
        TestProjectBuilder.writeGradleProperties(dir, null);
        return dir;
    }

    private GradleRunner runner(Path projectDir, String... args) {
        return TestProjectBuilder.gradleRunner(projectDir, TestProjectBuilder.DEFAULT_GRADLE, args);
    }
}
