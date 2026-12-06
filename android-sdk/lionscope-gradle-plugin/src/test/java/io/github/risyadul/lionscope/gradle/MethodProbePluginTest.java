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
 * Gradle TestKit functional tests for method probe scopes (#83 and #84):
 * <ul>
 *   <li>Default {@code extended} scope is active by default: injects {@code Probe.i()/o()} into app classes and
 *       boundary methods of non-skipped third-party libraries (such as {@code ContentProvider.onCreate} and
 *       {@code androidx.startup.Initializer.create}), injects {@code Probe.ci()/co()} into non-boundary methods
 *       of non-skipped third-party libraries, skips {@code androidx.*}, {@code com.google.protobuf.*}, and
 *       {@code okio.*} (even for boundary classes), wires thresholds into {@code LionscopeBuildInfo}, reports
 *       method probes in {@code instrumentation-report}, packages {@code assets/lionscope/method-labels.tsv}
 *       into debug APKs only, and keeps release APKs clean.</li>
 *   <li>{@code boundary} scope probes app classes in full on {@code Probe.i()/o()}, probes ONLY boundary methods
 *       (overriding {@code android.*}, {@code androidx.startup.Initializer}, {@code Runnable}, {@code Callable},
 *       {@code Thread}, or {@code TimerTask}) of non-base-skipped libraries on {@code Probe.i()/o()}, skips
 *       non-boundary library methods/classes, and keeps base-skipped packages untouched.</li>
 *   <li>{@code all} scope drops the extended skips, honours {@code include}, {@code exclude}, {@code deep},
 *       filters, Kotlin {@code suspend} / lambdas, and stays cache-safe under warm build-cache and incremental
 *       rebuilds.</li>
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
    public void defaultExtendedScopeIsActiveByDefaultSkipsExtendedPackagesAndWiresThresholdsAndReport()
            throws Exception {
        Path extraRepo = tmp.newFolder("extended-extra-repo").toPath();
        TestProjectBuilder.publishSyntheticJarArtifact(
                extraRepo,
                "com.thirdparty",
                "startup-sdk",
                "1.0.0",
                Map.of(
                        "com/thirdparty/startup/SdkTracker.java",
                        """
                        package com.thirdparty.startup;
                        public final class SdkTracker {
                            public static int track(String tag) { return tag.trim().length(); }
                        }
                        """,
                        "com/thirdparty/startup/SdkTask.java",
                        """
                        package com.thirdparty.startup;
                        public final class SdkTask implements Runnable {
                            @Override
                            public void run() { System.nanoTime(); }
                            public int internalHelper(String s) { return s.trim().length(); }
                        }
                        """));
        TestProjectBuilder.publishSyntheticJarArtifact(
                extraRepo,
                "androidx.work",
                "fake-work",
                "2.9.0",
                Map.of(
                        "androidx/work/FakeWorkTask.java",
                        """
                        package androidx.work;
                        public final class FakeWorkTask implements Runnable {
                            @Override
                            public void run() { System.nanoTime(); }
                            public int helper(String s) { return s.trim().length(); }
                        }
                        """));
        TestProjectBuilder.publishSyntheticJarArtifact(
                extraRepo,
                "com.google.protobuf",
                "fake-protobuf",
                "3.25.0",
                Map.of(
                        "com/google/protobuf/FakeMessage.java",
                        """
                        package com.google.protobuf;
                        public final class FakeMessage {
                            public static int parse(String raw) { return raw.trim().length(); }
                        }
                        """));
        TestProjectBuilder.publishSyntheticJarArtifact(
                extraRepo,
                "com.google.android.material",
                "fake-material",
                "1.12.0",
                Map.of(
                        "com/google/android/material/FakeMaterialWidget.java",
                        """
                        package com.google.android.material;
                        public final class FakeMaterialWidget implements Runnable {
                            @Override
                            public void run() { System.nanoTime(); }
                            public int measureText(String s) { return s.trim().length(); }
                        }
                        """));
        TestProjectBuilder.publishSyntheticJarArtifact(
                extraRepo,
                "com.squareup.okio",
                "fake-okio",
                "3.9.0",
                Map.of(
                        "okio/FakeBuffer.java",
                        """
                        package okio;
                        public final class FakeBuffer {
                            public static int read(String raw) { return raw.trim().length(); }
                        }
                        """));

        Path projectDir = newProjectDir("default-extended-probes");
        TestProjectBuilder.writeSettingsWithExtraRepo(projectDir, sdkRepo, extraRepo, null, ":app");
        TestProjectBuilder.writeRootBuild(projectDir, TestProjectBuilder.DEFAULT_AGP);
        TestProjectBuilder.writeMinimalAppModule(
                projectDir,
                "app",
                """
                lionscope {
                    methods {
                        appThresholdMs.set(4L)
                        deepThresholdMs.set(20L)
                        semanticThresholdMs.set(2L)
                    }
                }
                dependencies {
                    implementation("com.squareup.okhttp3:okhttp:4.12.0")
                    implementation("com.thirdparty:startup-sdk:1.0.0")
                    implementation("androidx.work:fake-work:2.9.0")
                    implementation("com.google.android.material:fake-material:1.12.0")
                    implementation("com.google.protobuf:fake-protobuf:3.25.0")
                    implementation("com.squareup.okio:fake-okio:3.9.0")
                }
                """,
                null,
                """
                package com.example.testapp;

                import android.app.Activity;
                import android.os.Bundle;
                import androidx.work.FakeWorkTask;
                import com.google.android.material.FakeMaterialWidget;
                import com.google.protobuf.FakeMessage;
                import com.thirdparty.startup.SdkTask;
                import com.thirdparty.startup.SdkTracker;
                import io.github.risyadul.lionscope.Lionscope;
                import okio.FakeBuffer;
                import okhttp3.OkHttpClient;

                public class MainActivity extends Activity {
                    @Override
                    protected void onCreate(Bundle savedInstanceState) {
                        super.onCreate(savedInstanceState);
                        new OkHttpClient().interceptors();
                        SdkTask task = new SdkTask();
                        task.run();
                        new FakeWorkTask().run();
                        FakeMaterialWidget material = new FakeMaterialWidget();
                        material.run();
                        int n = SdkTracker.track("x") + task.internalHelper("y")
                                + material.measureText("m")
                                + FakeMessage.parse("z") + FakeBuffer.read("w");
                        if (n > 0) {
                            Lionscope.reportFullyDrawn();
                        }
                    }
                }
                """);

        BuildResult result = runner(projectDir, ":app:assembleDebug", ":app:assembleRelease").build();
        assertEquals(TaskOutcome.SUCCESS, result.task(":app:assembleDebug").getOutcome());
        assertEquals(TaskOutcome.SUCCESS, result.task(":app:transformDebugClassesWithAsm").getOutcome());
        assertEquals(TaskOutcome.SUCCESS, result.task(":app:lionscopeBuildInfoDebug").getOutcome());
        assertEquals(TaskOutcome.SUCCESS, result.task(":app:lionscopeMethodLabelsDebug").getOutcome());
        assertEquals(TaskOutcome.SUCCESS, result.task(":app:lionscopeReportDebug").getOutcome());
        assertEquals(TaskOutcome.SUCCESS, result.task(":app:lionscopeCheckRelease").getOutcome());

        Path debugApk = findSingleApk(projectDir.resolve("app/build/outputs/apk/debug"));
        Path releaseApk = findSingleApk(projectDir.resolve("app/build/outputs/apk/release"));
        CompatDexInspector debugDex = CompatDexInspector.inspectApk(debugApk);

        // App class -> precise Probe.i/o
        Set<String> mainInv = debugDex.invocationsFrom("com.example.testapp.MainActivity");
        assertTrue("Expected Probe.i in MainActivity: " + mainInv,
                mainInv.contains("io.github.risyadul.lionscope.probe.Probe.i"));
        assertTrue("Expected Probe.o in MainActivity: " + mainInv,
                mainInv.contains("io.github.risyadul.lionscope.probe.Probe.o"));

        // Non-skipped external library -> coarse Probe.ci/co
        Set<String> trackerInv = debugDex.invocationsFrom("com.thirdparty.startup.SdkTracker");
        assertTrue("Expected Probe.ci in SdkTracker: " + trackerInv,
                trackerInv.contains("io.github.risyadul.lionscope.probe.Probe.ci"));
        assertTrue("Expected Probe.co in SdkTracker: " + trackerInv,
                trackerInv.contains("io.github.risyadul.lionscope.probe.Probe.co"));

        // Non-skipped external library with boundary method (Runnable.run) -> run() is PRECISE, helper() is COARSE!
        Map<String, java.util.List<String>> sdkTaskMethods =
                debugDex.methodInvocationsMatching("com.thirdparty.startup.SdkTask", "run");
        assertTrue("Expected SdkTask.run to invoke Probe.i/o: " + sdkTaskMethods,
                sdkTaskMethods.values().stream()
                        .anyMatch(calls -> calls.contains("io.github.risyadul.lionscope.probe.Probe.i")
                                && calls.contains("io.github.risyadul.lionscope.probe.Probe.o")));
        Map<String, java.util.List<String>> sdkTaskHelper =
                debugDex.methodInvocationsMatching("com.thirdparty.startup.SdkTask", "internalHelper");
        assertTrue("Expected SdkTask.internalHelper to invoke Probe.ci/co: " + sdkTaskHelper,
                sdkTaskHelper.values().stream()
                        .anyMatch(calls -> calls.contains("io.github.risyadul.lionscope.probe.Probe.ci")
                                && calls.contains("io.github.risyadul.lionscope.probe.Probe.co")));

        // Extended skip list (androidx.*, com.google.android.material.*, com.google.protobuf.*, okio.*) must NOT be probed (even boundary methods!)
        assertTrue("Extended scope must skip androidx.* even for Runnable boundary",
                debugDex.invocationsFrom("androidx.work.FakeWorkTask").stream()
                        .noneMatch(inv -> inv.contains("lionscope.probe.Probe.")));
        assertTrue("Extended scope must skip com.google.android.material.* even for Runnable boundary",
                debugDex.invocationsFrom("com.google.android.material.FakeMaterialWidget").stream()
                        .noneMatch(inv -> inv.contains("lionscope.probe.Probe.")));
        assertTrue("Extended scope must skip com.google.protobuf.*",
                debugDex.invocationsFrom("com.google.protobuf.FakeMessage").stream()
                        .noneMatch(inv -> inv.contains("lionscope.probe.Probe.")));
        assertTrue("Extended scope must skip okio.*",
                debugDex.invocationsFrom("okio.FakeBuffer").stream()
                        .noneMatch(inv -> inv.contains("lionscope.probe.Probe.")));

        // Label asset packaged in debug APK and absent from release APK.
        assertTrue("Default extended debug APK must package method-labels.tsv", hasZipEntry(debugApk, ASSET_ENTRY));
        assertFalse("Release APK must NOT package method-labels.tsv", hasZipEntry(releaseApk, ASSET_ENTRY));

        // LionscopeBuildInfo wires scope and configured thresholds.
        String buildInfo = Files.readString(
                projectDir.resolve(
                        "app/build/generated/java/lionscopeBuildInfoDebug/io/github/risyadul/lionscope/internal/LionscopeBuildInfo.java"),
                StandardCharsets.UTF_8);
        assertTrue(buildInfo.contains("METHOD_SCOPE = \"extended\""));
        assertTrue(buildInfo.contains("APP_THRESHOLD_MS = 4L"));
        assertTrue(buildInfo.contains("DEEP_THRESHOLD_MS = 20L"));
        assertTrue(buildInfo.contains("SEMANTIC_THRESHOLD_MS = 2L"));

        // Instrumentation build report includes [Method probes] summary.
        String reportText = Files.readString(
                projectDir.resolve("app/build/reports/lionscope/instrumentation-report-debug.txt"),
                StandardCharsets.UTF_8);
        assertTrue(reportText.contains("[Method probes]"));
        assertTrue(reportText.contains("scope: extended"));
        assertTrue(reportText.contains("thresholdsMs: app=4, deep=20, semantic=2"));
        assertTrue(reportText.contains("com.thirdparty.startup"));

        // Opting com.google.android.material into deep under extended probes it on the coarse clock.
        Path appBuild = projectDir.resolve("app/build.gradle.kts");
        String baseBuildScript = Files.readString(appBuild, StandardCharsets.UTF_8);
        Files.writeString(
                appBuild,
                baseBuildScript + "\nlionscope { methods { deep.add(\"com.google.android.material\") } }\n",
                StandardCharsets.UTF_8);
        BuildResult deepResult = runner(projectDir, ":app:assembleDebug").build();
        assertEquals(TaskOutcome.SUCCESS, deepResult.task(":app:assembleDebug").getOutcome());
        CompatDexInspector deepDex = CompatDexInspector.inspectApk(debugApk);
        Set<String> deepMaterialInv = deepDex.invocationsFrom("com.google.android.material.FakeMaterialWidget");
        assertTrue("deep.add(com.google.android.material) must probe Material on coarse clock: " + deepMaterialInv,
                deepMaterialInv.contains("io.github.risyadul.lionscope.probe.Probe.ci")
                        && deepMaterialInv.contains("io.github.risyadul.lionscope.probe.Probe.co"));

        // scope("all") probes com.google.android.material without needing deep (precise on Runnable.run, coarse on helper).
        Files.writeString(
                appBuild,
                baseBuildScript + "\nlionscope { methods { scope(\"all\") } }\n",
                StandardCharsets.UTF_8);
        BuildResult allResult = runner(projectDir, ":app:assembleDebug").build();
        assertEquals(TaskOutcome.SUCCESS, allResult.task(":app:assembleDebug").getOutcome());
        CompatDexInspector allDex = CompatDexInspector.inspectApk(debugApk);
        Set<String> allMaterialInv = allDex.invocationsFrom("com.google.android.material.FakeMaterialWidget");
        assertTrue("scope(\"all\") must probe com.google.android.material: " + allMaterialInv,
                allMaterialInv.contains("io.github.risyadul.lionscope.probe.Probe.i")
                        && allMaterialInv.contains("io.github.risyadul.lionscope.probe.Probe.ci"));

        // methods.enabled = false disables ONLY method probes + packaged label asset while keeping hooks active
        // (the overhead-gate baseline).
        Files.writeString(
                appBuild,
                baseBuildScript + "\nlionscope { methods { enabled.set(false) } }\n",
                StandardCharsets.UTF_8);
        BuildResult probesOffResult = runner(projectDir, ":app:assembleDebug").build();
        assertEquals(TaskOutcome.SUCCESS, probesOffResult.task(":app:assembleDebug").getOutcome());
        CompatDexInspector probesOffDex = CompatDexInspector.inspectApk(debugApk);
        assertTrue("methods.enabled=false must leave MainActivity without method probes",
                probesOffDex.invocationsFrom("com.example.testapp.MainActivity").stream()
                        .noneMatch(inv -> inv.contains("lionscope.probe.Probe.")));
        assertTrue("methods.enabled=false must keep OkHttpHooks.interceptors active",
                probesOffDex.invocationsFrom("okhttp3.OkHttpClient")
                        .contains("io.github.risyadul.lionscope.hooks.OkHttpHooks.interceptors"));
        assertFalse("methods.enabled=false must NOT package assets/lionscope/method-labels.tsv",
                hasZipEntry(debugApk, ASSET_ENTRY));
        String probesOffBuildInfo = Files.readString(
                projectDir.resolve(
                        "app/build/generated/java/lionscopeBuildInfoDebug/io/github/risyadul/lionscope/internal/LionscopeBuildInfo.java"),
                StandardCharsets.UTF_8);
        assertTrue(probesOffBuildInfo.contains("METHOD_SCOPE = \"off\""));
        String probesOffReportTxt = Files.readString(
                projectDir.resolve("app/build/reports/lionscope/instrumentation-report-debug.txt"),
                StandardCharsets.UTF_8);
        String probesOffReportJson = Files.readString(
                projectDir.resolve("app/build/reports/lionscope/instrumentation-report-debug.json"),
                StandardCharsets.UTF_8);
        assertTrue("Build report text must say methodScope=off:\n" + probesOffReportTxt,
                probesOffReportTxt.contains("methodScope=off") && probesOffReportTxt.contains("  scope: off"));
        assertTrue("Build report JSON must say enabled: false and scope: off:\n" + probesOffReportJson,
                probesOffReportJson.contains("\"enabled\": false") && probesOffReportJson.contains("\"scope\": \"off\""));

        // methods.disabledVariants disables probes ONLY for the listed variant while keeping hooks active AND
        // keeping other selected debuggable variants probed (kills mutant disabling all variants when non-empty).
        Files.writeString(
                appBuild,
                baseBuildScript
                        + "\nandroid { buildTypes { create(\"staging\") { initWith(getByName(\"debug\")); isDebuggable = true; matchingFallbacks += listOf(\"debug\") } } }\n"
                        + "lionscope { variants.set(setOf(\"debug\", \"staging\")); methods { disabledVariants.add(\"debug\") } }\n",
                StandardCharsets.UTF_8);
        BuildResult disabledVariantResult = runner(projectDir, ":app:assembleDebug", ":app:assembleStaging").build();
        assertEquals(TaskOutcome.SUCCESS, disabledVariantResult.task(":app:assembleDebug").getOutcome());
        assertEquals(TaskOutcome.SUCCESS, disabledVariantResult.task(":app:assembleStaging").getOutcome());

        CompatDexInspector disabledVariantDex = CompatDexInspector.inspectApk(debugApk);
        assertTrue("disabledVariants must leave debug MainActivity without method probes",
                disabledVariantDex.invocationsFrom("com.example.testapp.MainActivity").stream()
                        .noneMatch(inv -> inv.contains("lionscope.probe.Probe.")));
        assertTrue("disabledVariants must keep OkHttpHooks.interceptors active on debug",
                disabledVariantDex.invocationsFrom("okhttp3.OkHttpClient")
                        .contains("io.github.risyadul.lionscope.hooks.OkHttpHooks.interceptors"));
        assertFalse("disabledVariants must NOT package assets/lionscope/method-labels.tsv in debug",
                hasZipEntry(debugApk, ASSET_ENTRY));
        String disabledVariantReportTxt = Files.readString(
                projectDir.resolve("app/build/reports/lionscope/instrumentation-report-debug.txt"),
                StandardCharsets.UTF_8);
        assertTrue(disabledVariantReportTxt.contains("methodScope=off"));

        Path stagingApk = findSingleApk(projectDir.resolve("app/build/outputs/apk/staging"));
        CompatDexInspector stagingDex = CompatDexInspector.inspectApk(stagingApk);
        Set<String> stagingMainInv = stagingDex.invocationsFrom("com.example.testapp.MainActivity");
        assertTrue("Other selected variant (staging) must stay probed when only debug is in disabledVariants: " + stagingMainInv,
                stagingMainInv.contains("io.github.risyadul.lionscope.probe.Probe.i")
                        && stagingMainInv.contains("io.github.risyadul.lionscope.probe.Probe.o"));
        assertTrue("Other selected variant (staging) must keep assets/lionscope/method-labels.tsv",
                hasZipEntry(stagingApk, ASSET_ENTRY));
        String stagingReportTxt = Files.readString(
                projectDir.resolve("app/build/reports/lionscope/instrumentation-report-staging.txt"),
                StandardCharsets.UTF_8);
        assertTrue("staging report must stay methodScope=extended:\n" + stagingReportTxt,
                stagingReportTxt.contains("methodScope=extended"));

        // Unknown / unselected variant in methods.disabledVariants fails configuration with a clear error.
        Files.writeString(
                appBuild,
                baseBuildScript + "\nlionscope { methods { disabledVariants.add(\"typoVariant\") } }\n",
                StandardCharsets.UTF_8);
        BuildResult badDisabledVariant = runner(projectDir, ":app:assembleDebug").buildAndFail();
        assertTrue(
                "Expected disabledVariants validation failure:\n" + badDisabledVariant.getOutput(),
                badDisabledVariant.getOutput().contains("typoVariant")
                        && badDisabledVariant.getOutput().contains("disabledVariants"));

        // Very large thresholds that would overflow ms * 1_000_000L must be rejected at configuration time.
        Files.writeString(
                appBuild,
                baseBuildScript + "\nlionscope { methods { appThresholdMs.set(Long.MAX_VALUE) } }\n",
                StandardCharsets.UTF_8);
        BuildResult overflowThreshold = runner(projectDir, ":app:assembleDebug").buildAndFail();
        assertTrue(
                "Expected overflow threshold validation failure:\n" + overflowThreshold.getOutput(),
                overflowThreshold.getOutput().contains("appThresholdMs")
                        && overflowThreshold.getOutput().contains("must be between 0 and"));

        // Disabling every active hook AND methods.enabled skips transformDebugClassesWithAsm completely.
        Files.writeString(
                appBuild,
                baseBuildScript
                        + "\nlionscope { network { okhttp.set(false); httpUrlConnection.set(false) }; storage { autoRegister.set(false) }; navigation { autoTrack.set(false) }; semantic { sqlite.set(false); inflate.set(false); images.set(false) }; methods { enabled.set(false) } }\n",
                StandardCharsets.UTF_8);
        BuildResult allOffResult = runner(projectDir, ":app:assembleDebug").build();
        assertEquals(TaskOutcome.SUCCESS, allOffResult.task(":app:assembleDebug").getOutcome());
        assertNull(
                "Expected no transformDebugClassesWithAsm task when every hook and methods.enabled are disabled",
                allOffResult.task(":app:transformDebugClassesWithAsm"));
    }

    @Test
    public void boundaryScopeProbesAppAndBoundaryOverridesIncludingStartupProvidersAndInitializers()
            throws Exception {
        Path extraRepo = tmp.newFolder("boundary-extra-repo").toPath();
        String sdkDir = TestProjectBuilder.ANDROID_SDK_DIR;
        if (sdkDir.isEmpty()) {
            sdkDir = System.getenv("ANDROID_HOME");
        }
        Path androidJar = Path.of(sdkDir, "platforms/android-36/android.jar");
        TestProjectBuilder.publishSyntheticJarArtifactWithClasspath(
                extraRepo,
                "androidx.startup",
                "startup-runtime",
                "1.2.0",
                java.util.List.of(androidJar),
                Map.of(
                        "androidx/startup/Initializer.java",
                        """
                        package androidx.startup;
                        import android.content.Context;
                        import java.util.List;
                        public interface Initializer<T> {
                            T create(Context context);
                            List<Class<? extends Initializer<?>>> dependencies();
                        }
                        """));
        Path startupStubJar = extraRepo.resolve("androidx/startup/startup-runtime/1.2.0/startup-runtime-1.2.0.jar");
        TestProjectBuilder.publishSyntheticJarArtifactWithClasspath(
                extraRepo,
                "com.thirdparty",
                "boundary-sdk",
                "1.0.0",
                java.util.List.of(androidJar, startupStubJar),
                Map.of(
                        "com/thirdparty/boundary/SdkInitializer.java",
                        """
                        package com.thirdparty.boundary;
                        import android.content.Context;
                        import androidx.startup.Initializer;
                        import java.util.Collections;
                        import java.util.List;
                        public final class SdkInitializer implements Initializer<String> {
                            @Override
                            public String create(Context context) {
                                return String.valueOf(System.nanoTime());
                            }
                            @Override
                            public List<Class<? extends Initializer<?>>> dependencies() {
                                return Collections.emptyList();
                            }
                            public int nonBoundaryHelper(String s) {
                                return s.trim().length();
                            }
                        }
                        """,
                        "com/thirdparty/boundary/SdkProvider.java",
                        """
                        package com.thirdparty.boundary;
                        import android.content.ContentProvider;
                        import android.content.ContentValues;
                        import android.database.Cursor;
                        import android.net.Uri;
                        public final class SdkProvider extends ContentProvider {
                            @Override
                            public boolean onCreate() {
                                return System.nanoTime() > 0L;
                            }
                            public int internalInit(String s) { return s.trim().length(); }
                            @Override public Cursor query(Uri u, String[] p, String s, String[] a, String o) { return null; }
                            @Override public String getType(Uri u) { return null; }
                            @Override public Uri insert(Uri u, ContentValues v) { return null; }
                            @Override public int delete(Uri u, String s, String[] a) { return 0; }
                            @Override public int update(Uri u, ContentValues v, String s, String[] a) { return 0; }
                        }
                        """,
                        "com/thirdparty/boundary/PlainWorker.java",
                        """
                        package com.thirdparty.boundary;
                        public final class PlainWorker {
                            public static int compute(String s) { return s.trim().length(); }
                        }
                        """));

        Path projectDir = newProjectDir("boundary-scope-probes");
        TestProjectBuilder.writeSettingsWithExtraRepo(projectDir, sdkRepo, extraRepo, null, ":app");
        TestProjectBuilder.writeRootBuild(projectDir, TestProjectBuilder.DEFAULT_AGP);
        TestProjectBuilder.writeMinimalAppModule(
                projectDir,
                "app",
                """
                lionscope {
                    methods {
                        scope("boundary")
                    }
                }
                dependencies {
                    implementation("androidx.startup:startup-runtime:1.2.0")
                    implementation("com.thirdparty:boundary-sdk:1.0.0")
                }
                """,
                null,
                """
                package com.example.testapp;

                import android.app.Activity;
                import android.os.Bundle;
                import com.thirdparty.boundary.PlainWorker;
                import com.thirdparty.boundary.SdkInitializer;
                import com.thirdparty.boundary.SdkProvider;
                import io.github.risyadul.lionscope.Lionscope;

                public class MainActivity extends Activity {
                    @Override
                    protected void onCreate(Bundle savedInstanceState) {
                        super.onCreate(savedInstanceState);
                        SdkInitializer init = new SdkInitializer();
                        init.create(this);
                        init.dependencies();
                        init.nonBoundaryHelper("a");
                        SdkProvider provider = new SdkProvider();
                        provider.onCreate();
                        provider.internalInit("b");
                        if (PlainWorker.compute("c") > 0) {
                            Lionscope.reportFullyDrawn();
                        }
                    }
                }
                """);

        BuildResult result = runner(projectDir, ":app:assembleDebug").build();
        assertEquals(TaskOutcome.SUCCESS, result.task(":app:assembleDebug").getOutcome());
        assertEquals(TaskOutcome.SUCCESS, result.task(":app:transformDebugClassesWithAsm").getOutcome());

        Path debugApk = findSingleApk(projectDir.resolve("app/build/outputs/apk/debug"));
        CompatDexInspector dex = CompatDexInspector.inspectApk(debugApk);

        // App class -> precise Probe.i/o
        assertTrue(dex.invocationsFrom("com.example.testapp.MainActivity")
                .contains("io.github.risyadul.lionscope.probe.Probe.i"));

        // SdkInitializer: covariant create(Context)String and dependencies() -> PRECISE; nonBoundaryHelper -> NOT probed!
        Map<String, java.util.List<String>> initCreate =
                dex.methodInvocationsMatching("com.thirdparty.boundary.SdkInitializer", "create");
        assertTrue("Expected covariant SdkInitializer.create(Context)String to invoke Probe.i/o: " + initCreate,
                initCreate.values().stream()
                        .anyMatch(calls -> calls.contains("io.github.risyadul.lionscope.probe.Probe.i")
                                && calls.contains("java.lang.String.valueOf")
                                && calls.contains("io.github.risyadul.lionscope.probe.Probe.o")));
        Path boundaryTsv = projectDir.resolve("app/build/outputs/lionscope/debug/method-labels.tsv");
        MethodLabelTable boundaryLabels = MethodLabelTable.readTsv(boundaryTsv);
        int covariantCreateId = MethodIdHash.computeId(
                "com/thirdparty/boundary/SdkInitializer", "create", "(Landroid/content/Context;)Ljava/lang/String;");
        assertFalse(
                "Expected covariant SdkInitializer.create(Context)String in method-labels.tsv",
                boundaryLabels.lookup(covariantCreateId).isEmpty());
        int providerOnCreateId = MethodIdHash.computeId(
                "com/thirdparty/boundary/SdkProvider", "onCreate", "()Z");
        assertFalse(
                "Expected SdkProvider.onCreate()Z in method-labels.tsv",
                boundaryLabels.lookup(providerOnCreateId).isEmpty());
        int nonBoundaryId = MethodIdHash.computeId(
                "com/thirdparty/boundary/SdkInitializer", "nonBoundaryHelper", "(Ljava/lang/String;)I");
        assertTrue(
                "Expected SdkInitializer.nonBoundaryHelper to be absent from boundary method-labels.tsv",
                boundaryLabels.lookup(nonBoundaryId).isEmpty());
        Map<String, java.util.List<String>> initHelper =
                dex.methodInvocationsMatching("com.thirdparty.boundary.SdkInitializer", "nonBoundaryHelper");
        assertTrue("Expected SdkInitializer.nonBoundaryHelper to stay unprobed in boundary scope: " + initHelper,
                initHelper.values().stream()
                        .allMatch(calls -> calls.stream().noneMatch(c -> c.contains("lionscope.probe.Probe."))));

        // SdkProvider: ContentProvider.onCreate() -> PRECISE; internalInit -> NOT probed!
        Map<String, java.util.List<String>> providerOnCreate =
                dex.methodInvocationsMatching("com.thirdparty.boundary.SdkProvider", "onCreate");
        assertTrue("Expected SdkProvider.onCreate to invoke Probe.i/o: " + providerOnCreate,
                providerOnCreate.values().stream()
                        .anyMatch(calls -> calls.contains("io.github.risyadul.lionscope.probe.Probe.i")
                                && calls.contains("io.github.risyadul.lionscope.probe.Probe.o")));
        Map<String, java.util.List<String>> providerHelper =
                dex.methodInvocationsMatching("com.thirdparty.boundary.SdkProvider", "internalInit");
        assertTrue("Expected SdkProvider.internalInit to stay unprobed in boundary scope: " + providerHelper,
                providerHelper.values().stream()
                        .allMatch(calls -> calls.stream().noneMatch(c -> c.contains("lionscope.probe.Probe."))));

        // Non-boundary library class -> completely unprobed (no Probe.i or Probe.ci)
        assertTrue("PlainWorker must stay unprobed in boundary scope",
                dex.invocationsFrom("com.thirdparty.boundary.PlainWorker").stream()
                        .noneMatch(inv -> inv.contains("lionscope.probe.Probe.")));

        // Build info & report record boundary scope.
        String buildInfo = Files.readString(
                projectDir.resolve(
                        "app/build/generated/java/lionscopeBuildInfoDebug/io/github/risyadul/lionscope/internal/LionscopeBuildInfo.java"),
                StandardCharsets.UTF_8);
        assertTrue(buildInfo.contains("METHOD_SCOPE = \"boundary\""));
        String reportText = Files.readString(
                projectDir.resolve("app/build/reports/lionscope/instrumentation-report-debug.txt"),
                StandardCharsets.UTF_8);
        assertTrue(reportText.contains("scope: boundary"));
        assertTrue(reportText.contains("coarseMethods: 0"));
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
