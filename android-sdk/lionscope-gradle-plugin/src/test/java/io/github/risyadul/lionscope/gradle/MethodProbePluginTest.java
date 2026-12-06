package io.github.risyadul.lionscope.gradle;

import static org.junit.Assert.assertArrayEquals;
import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import io.github.risyadul.lionscope.gradle.compat.CompatDexInspector;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Map;
import java.util.Set;
import java.util.zip.ZipEntry;
import java.util.zip.ZipFile;
import org.gradle.testkit.runner.BuildResult;
import org.gradle.testkit.runner.GradleRunner;
import org.gradle.testkit.runner.TaskOutcome;
import org.junit.Before;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

/**
 * Gradle TestKit functional tests for issue #83:
 * <ul>
 *   <li>Default {@code extended} scope and {@code boundary} scope stay a no-op for method probes (no
 *       {@code Probe.*} calls injected) and do not package {@code assets/lionscope/method-labels.tsv} into
 *       debug or release APKs.</li>
 *   <li>Opt-in {@code methods { scope("all") }} injects {@code Probe.i()/o()} for app and {@code include}
 *       classes, {@code Probe.ci()/co()} for external libraries and {@code deep} skipped packages, honours
 *       {@code exclude}, skips base runtime packages / monitors / trivial / {@code @Composable} methods,
 *       supports real Kotlin {@code suspend} functions and lambdas cleanly without D8 warnings, and packages
 *       the exact probed id → label table into {@code assets/lionscope/method-labels.tsv}.</li>
 *   <li>Cache-safe warm build-cache and incremental rebuilds keep both {@code method-labels.tsv} and the
 *       packaged asset complete and deterministic.</li>
 * </ul>
 */
public class MethodProbePluginTest {

    private static final String ASSET_ENTRY = "assets/" + MethodLabelTable.PACKAGED_ASSET_RELATIVE_PATH;

    @Rule
    public TemporaryFolder tmp = new TemporaryFolder();

    private Path sdkRepo;

    @Before
    public void setUp() throws Exception {
        sdkRepo = tmp.newFolder("sdk-repo").toPath();
        TestProjectBuilder.publishSyntheticSdkArtifacts(sdkRepo, TestProjectBuilder.PLUGIN_VERSION);
    }

    @Test
    public void defaultExtendedAndBoundaryScopesInjectNoProbesAndReleaseGetsNoLabelAsset() throws Exception {
        Path projectDir = newProjectDir("default-no-probes");
        TestProjectBuilder.writeSettings(projectDir, sdkRepo, null, ":app");
        TestProjectBuilder.writeRootBuild(projectDir, TestProjectBuilder.DEFAULT_AGP);
        TestProjectBuilder.writeMinimalAppModule(
                projectDir,
                "app",
                """
                dependencies {
                    implementation("com.squareup.okhttp3:okhttp:4.12.0")
                }
                """,
                null,
                null);

        BuildResult extendedBuild = runner(projectDir, ":app:assembleDebug", ":app:assembleRelease").build();
        assertEquals(TaskOutcome.SUCCESS, extendedBuild.task(":app:assembleDebug").getOutcome());
        assertEquals(TaskOutcome.SUCCESS, extendedBuild.task(":app:lionscopeCheckRelease").getOutcome());
        // Shared hook pass (#77 OkHttp auto-capture) runs by default, while method probes stay a no-op in #83.
        assertEquals(TaskOutcome.SUCCESS, extendedBuild.task(":app:transformDebugClassesWithAsm").getOutcome());

        Path debugApk = findSingleApk(projectDir.resolve("app/build/outputs/apk/debug"));
        Path releaseApk = findSingleApk(projectDir.resolve("app/build/outputs/apk/release"));

        CompatDexInspector debugDex = CompatDexInspector.inspectApk(debugApk);
        assertFalse(
                "Default extended scope must not inject Probe calls into MainActivity",
                debugDex.invocationsFrom("com.example.testapp.MainActivity").stream()
                        .anyMatch(inv -> inv.contains("io.github.risyadul.lionscope.probe.Probe.")));
        assertFalse(
                "Default extended scope must not inject Probe calls into OkHttpClient",
                debugDex.invocationsFrom("okhttp3.OkHttpClient").stream()
                        .anyMatch(inv -> inv.contains("io.github.risyadul.lionscope.probe.Probe.")));
        assertFalse(
                "Default extended scope debug APK must NOT package method-labels.tsv asset",
                hasZipEntry(debugApk, ASSET_ENTRY));
        assertFalse("Release APK must NOT contain method-labels.tsv asset", hasZipEntry(releaseApk, ASSET_ENTRY));

        // Explicit boundary scope (with all registered hooks disabled) must register neither ASM transform nor label asset.
        Path appBuild = projectDir.resolve("app/build.gradle.kts");
        Files.writeString(
                appBuild,
                Files.readString(appBuild, StandardCharsets.UTF_8)
                        + "\nlionscope { network { okhttp.set(false); httpUrlConnection.set(false) }; navigation { autoTrack.set(false) }; storage { autoRegister.set(false) }; semantic { sqlite.set(false); inflate.set(false); images.set(false) }; methods { scope(\"boundary\") } }\n",
                StandardCharsets.UTF_8);
        BuildResult boundaryBuild = runner(projectDir, ":app:assembleDebug").build();
        assertEquals(TaskOutcome.SUCCESS, boundaryBuild.task(":app:assembleDebug").getOutcome());
        assertNull(
                "Boundary scope with hooks disabled must not register ASM transform in #83",
                boundaryBuild.task(":app:transformDebugClassesWithAsm"));
        Path boundaryDebugApk = findSingleApk(projectDir.resolve("app/build/outputs/apk/debug"));
        assertFalse(
                "Boundary scope debug APK must NOT package method-labels.tsv asset",
                hasZipEntry(boundaryDebugApk, ASSET_ENTRY));
    }

    @Test
    public void allScopeHonoursIncludeExcludeDeepFiltersKotlinSuspendAndCachesCleanly() throws Exception {
        Path extraRepo = tmp.newFolder("extra-repo").toPath();
        TestProjectBuilder.publishSyntheticJarArtifact(
                extraRepo,
                "com.partner",
                "partner-sdk",
                "1.0.0",
                Map.of(
                        "com/partner/sdk/PartnerClient.java",
                        """
                        package com.partner.sdk;
                        public final class PartnerClient {
                            public static int run(int x) { return Math.abs(x) + 1; }
                        }
                        """));
        TestProjectBuilder.publishSyntheticJarArtifact(
                extraRepo,
                "com.thirdparty",
                "analytics-sdk",
                "2.0.0",
                Map.of(
                        "com/thirdparty/analytics/Tracker.java",
                        """
                        package com.thirdparty.analytics;
                        public final class Tracker {
                            public static int track(String name) { return name.trim().length(); }
                        }
                        """,
                        "com/thirdparty/analytics/noisy/Spammer.java",
                        """
                        package com.thirdparty.analytics.noisy;
                        public final class Spammer {
                            public static int spam(String s) { return s.trim().length(); }
                        }
                        """));
        TestProjectBuilder.publishSyntheticJarArtifact(
                extraRepo,
                "androidx.collection",
                "fake-collection",
                "1.4.0",
                Map.of(
                        "androidx/collection/FakeArrayMap.java",
                        """
                        package androidx.collection;
                        public final class FakeArrayMap {
                            public static int count(String s) { return s.trim().length(); }
                        }
                        """));

        Path projectDir = newProjectDir("all-scope-probe");
        Path cacheDir = tmp.newFolder("probe-cache").toPath();
        TestProjectBuilder.writeSettingsWithExtraRepo(projectDir, sdkRepo, extraRepo, cacheDir, ":app");

        Files.writeString(
                projectDir.resolve("build.gradle.kts"),
                """
                plugins {
                    id("com.android.application") version "%s" apply false
                    id("org.jetbrains.kotlin.android") version "2.2.0" apply false
                    id("io.github.risyadul.lionscope") version "%s" apply false
                }
                """.formatted(TestProjectBuilder.DEFAULT_AGP, TestProjectBuilder.PLUGIN_VERSION),
                StandardCharsets.UTF_8);

        Path appDir = projectDir.resolve("app");
        Files.createDirectories(appDir.resolve("src/main/java/com/example/testapp/excluded"));
        Files.createDirectories(appDir.resolve("src/main/java/androidx/compose/runtime"));
        Files.writeString(
                appDir.resolve("build.gradle.kts"),
                """
                import org.jetbrains.kotlin.gradle.dsl.JvmTarget
                import org.jetbrains.kotlin.gradle.dsl.KotlinVersion

                plugins {
                    id("com.android.application")
                    id("org.jetbrains.kotlin.android")
                    id("io.github.risyadul.lionscope")
                }

                android {
                    namespace = "com.example.testapp"
                    compileSdk = 36
                    defaultConfig {
                        applicationId = "com.example.testapp"
                        minSdk = 23
                        targetSdk = 36
                        versionCode = 1
                        versionName = "1.0"
                    }
                    compileOptions {
                        sourceCompatibility = JavaVersion.VERSION_1_8
                        targetCompatibility = JavaVersion.VERSION_1_8
                    }
                }

                kotlin {
                    compilerOptions {
                        jvmTarget.set(JvmTarget.JVM_1_8)
                        languageVersion.set(KotlinVersion.KOTLIN_2_0)
                        apiVersion.set(KotlinVersion.KOTLIN_2_0)
                    }
                }

                lionscope {
                    methods {
                        scope("all")
                        include.add("com.partner.sdk")
                        exclude.add("com.example.testapp.excluded")
                        exclude.add("com.thirdparty.analytics.noisy")
                        deep.add("androidx.collection")
                        trivialMaxInstructions.set(12)
                    }
                }

                dependencies {
                    implementation("org.jetbrains.kotlin:kotlin-stdlib:2.0.21")
                    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-core:1.8.1")
                    implementation("com.partner:partner-sdk:1.0.0")
                    implementation("com.thirdparty:analytics-sdk:2.0.0")
                    implementation("androidx.collection:fake-collection:1.4.0")
                }
                """,
                StandardCharsets.UTF_8);

        Files.writeString(
                appDir.resolve("src/main/AndroidManifest.xml"),
                """
                <?xml version="1.0" encoding="utf-8"?>
                <manifest xmlns:android="http://schemas.android.com/apk/res/android">
                    <application android:label="ProbeApp">
                        <activity android:name=".MainActivity" android:exported="true">
                            <intent-filter>
                                <action android:name="android.intent.action.MAIN" />
                                <category android:name="android.intent.category.LAUNCHER" />
                            </intent-filter>
                        </activity>
                    </application>
                </manifest>
                """,
                StandardCharsets.UTF_8);

        Files.writeString(
                appDir.resolve("src/main/java/androidx/compose/runtime/Composer.java"),
                """
                package androidx.compose.runtime;
                public interface Composer {}
                """,
                StandardCharsets.UTF_8);

        Files.writeString(
                appDir.resolve("src/main/java/com/example/testapp/excluded/ExcludedHelper.java"),
                """
                package com.example.testapp.excluded;
                public final class ExcludedHelper {
                    public static int compute(String s) { return s.trim().length(); }
                }
                """,
                StandardCharsets.UTF_8);

        Files.writeString(
                appDir.resolve("src/main/java/com/example/testapp/KotlinShapes.kt"),
                """
                package com.example.testapp

                import androidx.compose.runtime.Composer
                import kotlinx.coroutines.yield

                class KotlinShapes {
                    private val lock = Any()
                    var value: Int = 1

                    fun trivialGetter(): Int = value

                    fun monitorWork(delta: Int): Int {
                        synchronized(lock) {
                            value += kotlin.math.abs(delta)
                            return value
                        }
                    }

                    fun lambdaWork(items: List<Int>): Int {
                        val fn: (Int) -> Int = { x -> kotlin.math.abs(x) + 1 }
                        var sum = 0
                        for (i in items) {
                            sum += fn(i)
                        }
                        return sum
                    }

                    suspend fun suspendingWork(): Int {
                        yield()
                        val first = kotlin.math.abs(-20)
                        yield()
                        return first + 22
                    }

                    fun fakeComposable(label: String, composer: Composer?, changed: Int) {
                        println(label + changed)
                    }
                }
                """,
                StandardCharsets.UTF_8);

        Files.writeString(
                appDir.resolve("src/main/java/com/example/testapp/MainActivity.java"),
                """
                package com.example.testapp;

                import android.app.Activity;
                import android.os.Bundle;
                import androidx.collection.FakeArrayMap;
                import com.example.testapp.excluded.ExcludedHelper;
                import com.partner.sdk.PartnerClient;
                import com.thirdparty.analytics.Tracker;
                import com.thirdparty.analytics.noisy.Spammer;
                import io.github.risyadul.lionscope.Lionscope;
                import java.util.Collections;

                public class MainActivity extends Activity {
                    @Override
                    protected void onCreate(Bundle savedInstanceState) {
                        super.onCreate(savedInstanceState);
                        KotlinShapes shapes = new KotlinShapes();
                        int total = shapes.trivialGetter()
                                + shapes.monitorWork(2)
                                + shapes.lambdaWork(Collections.singletonList(3))
                                + ExcludedHelper.compute("a")
                                + PartnerClient.run(4)
                                + Tracker.track("b")
                                + Spammer.spam("c")
                                + FakeArrayMap.count("d");
                        if (total > 0) {
                            Lionscope.reportFullyDrawn();
                        }
                    }
                }
                """,
                StandardCharsets.UTF_8);

        // Cold build with configuration cache + build cache.
        BuildResult cold = runner(
                        projectDir,
                        ":app:assembleDebug",
                        ":app:assembleRelease",
                        "--configuration-cache",
                        "--build-cache")
                .build();
        assertEquals(TaskOutcome.SUCCESS, cold.task(":app:transformDebugClassesWithAsm").getOutcome());
        assertEquals(TaskOutcome.SUCCESS, cold.task(":app:lionscopeMethodLabelsDebug").getOutcome());
        assertEquals(TaskOutcome.SUCCESS, cold.task(":app:lionscopeCheckRelease").getOutcome());
        assertFalse(
                "Unexpected D8 stack-map warning in:\n" + cold.getOutput(),
                cold.getOutput().contains("Invalid stack map table"));

        Path debugApk = findSingleApk(projectDir.resolve("app/build/outputs/apk/debug"));
        Path releaseApk = findSingleApk(projectDir.resolve("app/build/outputs/apk/release"));
        CompatDexInspector dex = CompatDexInspector.inspectApk(debugApk);

        // App class -> precise Probe.i() / Probe.o()
        Set<String> mainInv = dex.invocationsFrom("com.example.testapp.MainActivity");
        assertTrue("Expected Probe.i in MainActivity: " + mainInv,
                mainInv.contains("io.github.risyadul.lionscope.probe.Probe.i"));
        assertTrue("Expected Probe.o in MainActivity: " + mainInv,
                mainInv.contains("io.github.risyadul.lionscope.probe.Probe.o"));

        // Included external library -> precise Probe.i() / Probe.o()
        Set<String> partnerInv = dex.invocationsFrom("com.partner.sdk.PartnerClient");
        assertTrue("Expected Probe.i in included PartnerClient: " + partnerInv,
                partnerInv.contains("io.github.risyadul.lionscope.probe.Probe.i"));
        assertTrue("Expected Probe.o in included PartnerClient: " + partnerInv,
                partnerInv.contains("io.github.risyadul.lionscope.probe.Probe.o"));

        // External library -> coarse Probe.ci() / Probe.co()
        Set<String> trackerInv = dex.invocationsFrom("com.thirdparty.analytics.Tracker");
        assertTrue("Expected Probe.ci in external Tracker: " + trackerInv,
                trackerInv.contains("io.github.risyadul.lionscope.probe.Probe.ci"));
        assertTrue("Expected Probe.co in external Tracker: " + trackerInv,
                trackerInv.contains("io.github.risyadul.lionscope.probe.Probe.co"));

        // Deep-included skipped package (androidx.collection) -> coarse Probe.ci() / Probe.co()
        Set<String> deepInv = dex.invocationsFrom("androidx.collection.FakeArrayMap");
        assertTrue("Expected Probe.ci in deep androidx.collection: " + deepInv,
                deepInv.contains("io.github.risyadul.lionscope.probe.Probe.ci"));
        assertTrue("Expected Probe.co in deep androidx.collection: " + deepInv,
                deepInv.contains("io.github.risyadul.lionscope.probe.Probe.co"));

        // Excluded app and library packages -> NO probes
        assertTrue("Excluded app package must not be probed",
                dex.invocationsFrom("com.example.testapp.excluded.ExcludedHelper").stream()
                        .noneMatch(inv -> inv.contains("lionscope.probe.Probe.")));
        assertTrue("Excluded library package must not be probed",
                dex.invocationsFrom("com.thirdparty.analytics.noisy.Spammer").stream()
                        .noneMatch(inv -> inv.contains("lionscope.probe.Probe.")));

        // Base-skipped runtime packages (kotlinx.coroutines) -> NO probes
        assertTrue("Base-skipped kotlinx.coroutines must not be probed",
                dex.invocationsFrom("kotlinx.coroutines.YieldKt").stream()
                        .noneMatch(inv -> inv.contains("lionscope.probe.Probe.")));

        // Verify packaged asset in debug APK matches plain TSV and reflects exact probed methods.
        Path plainTsv = projectDir.resolve("app/build/outputs/lionscope/debug/method-labels.tsv");
        assertTrue(Files.isRegularFile(plainTsv));
        assertTrue("Debug APK must package method-labels.tsv", hasZipEntry(debugApk, ASSET_ENTRY));
        assertFalse("Release APK must NOT package method-labels.tsv", hasZipEntry(releaseApk, ASSET_ENTRY));

        Path extractedAsset = tmp.newFile("extracted-method-labels.tsv").toPath();
        extractZipEntry(debugApk, ASSET_ENTRY, extractedAsset);
        MethodLabelTable fromTsv = MethodLabelTable.readTsv(plainTsv);
        MethodLabelTable fromApkAsset = MethodLabelTable.readTsv(extractedAsset);
        assertEquals("Packaged APK asset must match plain method-labels.tsv", fromTsv.getEntries(), fromApkAsset.getEntries());

        int mainOnCreateId = MethodIdHash.computeId("com/example/testapp/MainActivity", "onCreate", "(Landroid/os/Bundle;)V");
        int trackerId = MethodIdHash.computeId("com/thirdparty/analytics/Tracker", "track", "(Ljava/lang/String;)I");
        int deepId = MethodIdHash.computeId("androidx/collection/FakeArrayMap", "count", "(Ljava/lang/String;)I");
        int partnerId = MethodIdHash.computeId("com/partner/sdk/PartnerClient", "run", "(I)I");
        int suspendId = MethodIdHash.computeId("com/example/testapp/KotlinShapes", "suspendingWork", "(Lkotlin/coroutines/Continuation;)Ljava/lang/Object;");
        int trivialId = MethodIdHash.computeId("com/example/testapp/KotlinShapes", "trivialGetter", "()I");
        int monitorId = MethodIdHash.computeId("com/example/testapp/KotlinShapes", "monitorWork", "(I)I");
        int composableId = MethodIdHash.computeId(
                "com/example/testapp/KotlinShapes", "fakeComposable", "(Ljava/lang/String;Landroidx/compose/runtime/Composer;I)V");
        int excludedId = MethodIdHash.computeId("com/example/testapp/excluded/ExcludedHelper", "compute", "(Ljava/lang/String;)I");

        assertFalse("Expected MainActivity.onCreate in asset table", fromApkAsset.lookup(mainOnCreateId).isEmpty());
        assertEquals("", fromApkAsset.lookup(mainOnCreateId).get(0).getLibrary());
        assertFalse("Expected Tracker.track in asset table", fromApkAsset.lookup(trackerId).isEmpty());
        assertEquals("com.thirdparty:analytics-sdk", fromApkAsset.lookup(trackerId).get(0).getLibrary());
        assertFalse("Expected deep FakeArrayMap.count in asset table", fromApkAsset.lookup(deepId).isEmpty());
        assertEquals("androidx.collection:fake-collection", fromApkAsset.lookup(deepId).get(0).getLibrary());
        assertFalse("Expected included PartnerClient.run in asset table", fromApkAsset.lookup(partnerId).isEmpty());
        assertEquals("com.partner:partner-sdk", fromApkAsset.lookup(partnerId).get(0).getLibrary());
        assertFalse("Expected Kotlin suspend suspendingWork in asset table", fromApkAsset.lookup(suspendId).isEmpty());

        assertTrue("Trivial method must be absent from probed asset table", fromApkAsset.lookup(trivialId).isEmpty());
        assertTrue("Explicit monitor method must be absent from probed asset table", fromApkAsset.lookup(monitorId).isEmpty());
        assertTrue("@Composable method must be absent from probed asset table", fromApkAsset.lookup(composableId).isEmpty());
        assertTrue("Excluded method must be absent from probed asset table", fromApkAsset.lookup(excludedId).isEmpty());

        byte[] coldTsvBytes = Files.readAllBytes(plainTsv);
        byte[] coldAssetBytes = Files.readAllBytes(extractedAsset);

        // Clean + warm-cache rebuild: transform & label tasks hit FROM-CACHE and stay complete & identical!
        runner(projectDir, ":app:clean", "--configuration-cache").build();
        BuildResult warm = runner(
                        projectDir,
                        ":app:assembleDebug",
                        "--configuration-cache",
                        "--build-cache")
                .build();
        assertEquals(TaskOutcome.FROM_CACHE, warm.task(":app:transformDebugClassesWithAsm").getOutcome());
        assertEquals(TaskOutcome.FROM_CACHE, warm.task(":app:lionscopeMethodLabelsDebug").getOutcome());
        assertArrayEquals(coldTsvBytes, Files.readAllBytes(plainTsv));

        Path warmDebugApk = findSingleApk(projectDir.resolve("app/build/outputs/apk/debug"));
        Path warmExtractedAsset = tmp.newFile("warm-extracted-method-labels.tsv").toPath();
        extractZipEntry(warmDebugApk, ASSET_ENTRY, warmExtractedAsset);
        assertArrayEquals(
                "Packaged method-labels.tsv must be byte-for-byte identical after warm-cache rebuild",
                coldAssetBytes,
                Files.readAllBytes(warmExtractedAsset));

        // Incremental app-only edit after warm cache: new app method appears AND cached library entries remain intact.
        Path mainActivityFile = appDir.resolve("src/main/java/com/example/testapp/MainActivity.java");
        String edited = Files.readString(mainActivityFile, StandardCharsets.UTF_8)
                .replace("Lionscope.reportFullyDrawn();", "Lionscope.reportFullyDrawn(); addedStep();")
                .replace("    }\n}", "    }\n    private void addedStep() { System.nanoTime(); }\n}");
        Files.writeString(mainActivityFile, edited, StandardCharsets.UTF_8);

        BuildResult incremental = runner(
                        projectDir,
                        ":app:assembleDebug",
                        "--configuration-cache",
                        "--build-cache")
                .build();
        assertEquals(TaskOutcome.UP_TO_DATE, incremental.task(":app:lionscopeLibrariesDebug").getOutcome());
        Path incExtractedAsset = tmp.newFile("inc-extracted-method-labels.tsv").toPath();
        extractZipEntry(findSingleApk(projectDir.resolve("app/build/outputs/apk/debug")), ASSET_ENTRY, incExtractedAsset);
        MethodLabelTable incTable = MethodLabelTable.readTsv(incExtractedAsset);

        int addedId = MethodIdHash.computeId("com/example/testapp/MainActivity", "addedStep", "()V");
        assertFalse("New app method must appear in packaged asset", incTable.lookup(addedId).isEmpty());
        assertFalse("Cached library method must remain in packaged asset after app-only edit",
                incTable.lookup(trackerId).isEmpty());
        assertFalse("Deep library method must remain in packaged asset after app-only edit",
                incTable.lookup(deepId).isEmpty());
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

    private static Path findSingleApk(Path apkDir) throws IOException {
        try (var walk = Files.walk(apkDir)) {
            return walk.filter(p -> Files.isRegularFile(p) && p.getFileName().toString().endsWith(".apk"))
                    .findFirst()
                    .orElseThrow(() -> new IOException("No APK found under " + apkDir));
        }
    }

    private static boolean hasZipEntry(Path archive, String entryName) throws IOException {
        try (ZipFile zip = new ZipFile(archive.toFile())) {
            return zip.getEntry(entryName) != null;
        }
    }

    private static void extractZipEntry(Path archive, String entryName, Path destination) throws IOException {
        try (ZipFile zip = new ZipFile(archive.toFile())) {
            ZipEntry entry = zip.getEntry(entryName);
            assertNotNull("Missing entry " + entryName + " in " + archive, entry);
            try (InputStream in = zip.getInputStream(entry)) {
                Files.write(destination, in.readAllBytes());
            }
        }
    }
}
