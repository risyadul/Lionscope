package io.github.risyadul.lionscope.gradle;

import static org.junit.Assert.assertArrayEquals;
import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertTrue;

import io.github.risyadul.lionscope.gradle.compat.CompatDexInspector;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Arrays;
import java.util.Collection;
import java.util.Map;
import java.util.Set;
import java.util.stream.Stream;
import java.util.zip.ZipEntry;
import java.util.zip.ZipFile;
import org.gradle.testkit.runner.BuildResult;
import org.gradle.testkit.runner.TaskOutcome;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;
import org.junit.runner.RunWith;
import org.junit.runners.Parameterized;

/**
 * AGP compatibility matrix verified with Gradle TestKit: minimum AGP 8.0, repository AGP 8.9.1, and latest 9.x,
 * exercising both the shared hook pass ({@code OkHttpInterceptorsHook}) and the method-probe pass
 * ({@code ProbeClassVisitorFactory}) under the configuration cache and build cache (cold and warm) plus both
 * APK and AAB release safety checks.
 */
@RunWith(Parameterized.class)
public class AgpMatrixTest {

    @Rule
    public TemporaryFolder tmp = new TemporaryFolder();

    private final String agpVersion;
    private final String gradleVersion;
    private final int compileSdk;

    public AgpMatrixTest(String agpVersion, String gradleVersion, int compileSdk) {
        this.agpVersion = agpVersion;
        this.gradleVersion = gradleVersion;
        this.compileSdk = compileSdk;
    }

    @Parameterized.Parameters(name = "AGP {0} / Gradle {1}")
    public static Collection<Object[]> matrix() {
        return Arrays.asList(new Object[][] {
            // AGP 8.0's bundled aapt2 predates Android 36's ARSC format; compileSdk 33 is AGP 8.0's native SDK.
            {"8.0.2", "8.0.2", 33},
            {"8.9.1", "8.11.1", 36},
            {"9.5.3", "9.6.0", 36},
        });
    }

    @Test
    public void buildsDebugWithRealHookTransformAndChecksReleaseWithConfigurationAndBuildCache() throws Exception {
        Path sdkRepo = tmp.newFolder("sdk-repo").toPath();
        TestProjectBuilder.publishSyntheticSdkArtifacts(sdkRepo, TestProjectBuilder.PLUGIN_VERSION);

        Path cacheDir = tmp.newFolder("build-cache").toPath();
        Path projectDir = tmp.newFolder("app-agp-" + agpVersion.replace('.', '_')).toPath();
        TestProjectBuilder.writeLocalProperties(projectDir);
        TestProjectBuilder.writeGradleProperties(projectDir, null);
        TestProjectBuilder.writeSettings(projectDir, sdkRepo, cacheDir, ":app");
        TestProjectBuilder.writeRootBuild(projectDir, agpVersion);
        TestProjectBuilder.writeMinimalAppModule(
                projectDir,
                "app",
                compileSdk,
                """
                dependencies {
                    implementation("com.squareup.okhttp3:okhttp:4.12.0")
                }
                """,
                null,
                """
                package com.example.testapp;

                import android.app.Activity;
                import android.os.Bundle;
                import io.github.risyadul.lionscope.Lionscope;
                import okhttp3.OkHttpClient;

                public class MainActivity extends Activity {
                    @Override
                    protected void onCreate(Bundle savedInstanceState) {
                        super.onCreate(savedInstanceState);
                        new OkHttpClient().interceptors();
                        Lionscope.reportFullyDrawn();
                    }
                }
                """);

        // Cold build: runs the real ASM hook transform on okhttp3.OkHttpClient, builds debug APK and release APK/AAB.
        BuildResult first = TestProjectBuilder.gradleRunner(
                        projectDir,
                        gradleVersion,
                        ":app:assembleDebug",
                        ":app:assembleRelease",
                        ":app:bundleRelease",
                        "--configuration-cache",
                        "--build-cache")
                .build();
        assertEquals(TaskOutcome.SUCCESS, first.task(":app:assembleDebug").getOutcome());
        assertEquals(TaskOutcome.SUCCESS, first.task(":app:lionscopeLibrariesDebug").getOutcome());
        assertEquals(TaskOutcome.SUCCESS, first.task(":app:lionscopeBuildInfoDebug").getOutcome());
        assertEquals(TaskOutcome.SUCCESS, first.task(":app:transformDebugClassesWithAsm").getOutcome());
        assertEquals(TaskOutcome.SUCCESS, first.task(":app:lionscopeMethodLabelsDebug").getOutcome());
        assertEquals(TaskOutcome.SUCCESS, first.task(":app:lionscopeReportDebug").getOutcome());
        assertEquals(TaskOutcome.SUCCESS, first.task(":app:lionscopeCheckManifestDebug").getOutcome());
        assertEquals(TaskOutcome.SUCCESS, first.task(":app:lionscopeCheckRelease").getOutcome());
        assertEquals(TaskOutcome.SUCCESS, first.task(":app:lionscopeCheckReleaseBundle").getOutcome());
        assertEquals(TaskOutcome.SUCCESS, first.task(":app:bundleRelease").getOutcome());

        Path debugApk = findSingleApk(projectDir.resolve("app/build/outputs/apk/debug"));
        Path releaseApk = findSingleApk(projectDir.resolve("app/build/outputs/apk/release"));
        CompatDexInspector coldDex = CompatDexInspector.inspectApk(debugApk);
        assertTrue(
                "AGP " + agpVersion + ": expected OkHttpClient to invoke OkHttpHooks.interceptors in debug APK, got: "
                        + coldDex.invocationsFrom("okhttp3.OkHttpClient"),
                coldDex.invocationsFrom("okhttp3.OkHttpClient")
                        .contains("io.github.risyadul.lionscope.hooks.OkHttpHooks.interceptors"));
        CompatDexInspector releaseDex = CompatDexInspector.inspectApk(releaseApk);
        assertFalse(
                "AGP " + agpVersion + ": release APK must never contain OkHttpHooks.interceptors",
                releaseDex.invocationsFrom("okhttp3.OkHttpClient")
                        .contains("io.github.risyadul.lionscope.hooks.OkHttpHooks.interceptors"));

        String coldReport = Files.readString(
                projectDir.resolve("app/build/reports/lionscope/instrumentation-report-debug.txt"),
                StandardCharsets.UTF_8);
        assertTrue(
                "AGP " + agpVersion + ": expected OkHttpHooks.interceptors: 1 in report:\n" + coldReport,
                coldReport.contains("OkHttpHooks.interceptors: 1"));

        // Second run with the same task list must reuse configuration cache.
        BuildResult second = TestProjectBuilder.gradleRunner(
                        projectDir,
                        gradleVersion,
                        ":app:assembleDebug",
                        ":app:assembleRelease",
                        ":app:bundleRelease",
                        "--configuration-cache",
                        "--build-cache")
                .build();
        assertTrue(
                "AGP " + agpVersion + " did not reuse configuration cache:\n" + second.getOutput(),
                second.getOutput().contains("Reusing configuration cache")
                        || second.getOutput().contains("Configuration cache entry reused"));

        // Clean and rebuild with warm build cache: both ASM transform and cacheable Lionscope tasks must hit FROM-CACHE.
        TestProjectBuilder.gradleRunner(projectDir, gradleVersion, ":app:clean", "--configuration-cache").build();
        BuildResult fromCache = TestProjectBuilder.gradleRunner(
                        projectDir,
                        gradleVersion,
                        ":app:assembleDebug",
                        ":app:lionscopeCheckRelease",
                        ":app:lionscopeCheckReleaseBundle",
                        "--configuration-cache",
                        "--build-cache")
                .build();
        assertEquals(TaskOutcome.FROM_CACHE, fromCache.task(":app:lionscopeLibrariesDebug").getOutcome());
        assertEquals(TaskOutcome.FROM_CACHE, fromCache.task(":app:lionscopeBuildInfoDebug").getOutcome());
        assertEquals(TaskOutcome.FROM_CACHE, fromCache.task(":app:transformDebugClassesWithAsm").getOutcome());
        assertEquals(TaskOutcome.FROM_CACHE, fromCache.task(":app:lionscopeMethodLabelsDebug").getOutcome());
        assertEquals(TaskOutcome.FROM_CACHE, fromCache.task(":app:lionscopeReportDebug").getOutcome());
        assertEquals(TaskOutcome.FROM_CACHE, fromCache.task(":app:lionscopeCheckRelease").getOutcome());
        assertEquals(TaskOutcome.FROM_CACHE, fromCache.task(":app:lionscopeCheckReleaseBundle").getOutcome());
        assertEquals(TaskOutcome.SUCCESS, fromCache.task(":app:lionscopeCheckManifestDebug").getOutcome());

        // Warm-cached debug APK must still carry the injected OkHttp hook.
        CompatDexInspector warmDex = CompatDexInspector.inspectApk(debugApk);
        assertTrue(
                "AGP " + agpVersion + ": expected warm-cached debug APK to keep OkHttpHooks.interceptors",
                warmDex.invocationsFrom("okhttp3.OkHttpClient")
                        .contains("io.github.risyadul.lionscope.hooks.OkHttpHooks.interceptors"));
    }

    private static Path findSingleApk(Path apkDir) throws Exception {
        assertTrue("Expected APK output directory to exist: " + apkDir, Files.isDirectory(apkDir));
        try (Stream<Path> walk = Files.walk(apkDir)) {
            return walk.filter(p -> Files.isRegularFile(p) && p.getFileName().toString().endsWith(".apk"))
                    .findFirst()
                    .orElseThrow(() -> new AssertionError("Expected an .apk artifact in " + apkDir));
        }
    }

    /**
     * Follow-up from the #73 review (tracked on #77/#83): exercises the real AGP {@code transformClassesWith}
     * ASM transform path (method probes with {@code scope("all")}) under both configuration cache and warm/cold
     * build cache across AGP 8.0.2, 8.9.1, and 9.5.3.
     */
    @Test
    public void runsProbeTransformAndPackagesMethodLabelsUnderConfigurationAndBuildCache() throws Exception {
        Path sdkRepo = tmp.newFolder("sdk-repo-transform").toPath();
        TestProjectBuilder.publishSyntheticSdkArtifacts(sdkRepo, TestProjectBuilder.PLUGIN_VERSION);

        Path extraRepo = tmp.newFolder("extra-repo-transform").toPath();
        TestProjectBuilder.publishSyntheticJarArtifact(
                extraRepo,
                "com.example.dep",
                "sample-dep",
                "1.2.3",
                Map.of(
                        "com/example/dep/DepWorker.java",
                        """
                        package com.example.dep;
                        public final class DepWorker {
                            public static int run(String input) { return input.trim().length(); }
                        }
                        """));

        Path cacheDir = tmp.newFolder("transform-build-cache").toPath();
        Path projectDir = tmp.newFolder("app-transform-agp-" + agpVersion.replace('.', '_')).toPath();
        TestProjectBuilder.writeLocalProperties(projectDir);
        TestProjectBuilder.writeGradleProperties(projectDir, null);
        TestProjectBuilder.writeSettingsWithExtraRepo(projectDir, sdkRepo, extraRepo, cacheDir, ":app");
        TestProjectBuilder.writeRootBuild(projectDir, agpVersion);

        String appSource = """
                package com.example.testapp;

                import android.app.Activity;
                import android.os.Bundle;
                import com.example.dep.DepWorker;
                import io.github.risyadul.lionscope.Lionscope;
                import okhttp3.OkHttpClient;

                public class MainActivity extends Activity {
                    @Override
                    protected void onCreate(Bundle savedInstanceState) {
                        super.onCreate(savedInstanceState);
                        new OkHttpClient().interceptors();
                        if (DepWorker.run("ok") > 0) {
                            Lionscope.reportFullyDrawn();
                        }
                    }
                }
                """;
        TestProjectBuilder.writeMinimalAppModule(
                projectDir,
                "app",
                compileSdk,
                """
                lionscope {
                    methods {
                        scope("all")
                    }
                }
                dependencies {
                    implementation("com.example.dep:sample-dep:1.2.3")
                    implementation("com.squareup.okhttp3:okhttp:4.12.0")
                }
                """,
                null,
                appSource);

        // Cold build: transformClassesWithAsm runs, injects i/o + ci/co, packages method-labels.tsv asset.
        BuildResult cold = TestProjectBuilder.gradleRunner(
                        projectDir,
                        gradleVersion,
                        ":app:assembleDebug",
                        ":app:assembleRelease",
                        "--configuration-cache",
                        "--build-cache")
                .build();
        assertEquals(TaskOutcome.SUCCESS, cold.task(":app:transformDebugClassesWithAsm").getOutcome());
        assertEquals(TaskOutcome.SUCCESS, cold.task(":app:lionscopeLibrariesDebug").getOutcome());
        assertEquals(TaskOutcome.SUCCESS, cold.task(":app:lionscopeMethodLabelsDebug").getOutcome());
        assertEquals(TaskOutcome.SUCCESS, cold.task(":app:lionscopeCheckRelease").getOutcome());

        String assetEntry = "assets/" + MethodLabelTable.PACKAGED_ASSET_RELATIVE_PATH;
        Path debugApk = findSingleApk(projectDir.resolve("app/build/outputs/apk/debug"));
        Path releaseApk = findSingleApk(projectDir.resolve("app/build/outputs/apk/release"));
        CompatDexInspector dex = CompatDexInspector.inspectApk(debugApk);
        Set<String> mainInv = dex.invocationsFrom("com.example.testapp.MainActivity");
        Set<String> depInv = dex.invocationsFrom("com.example.dep.DepWorker");
        assertTrue("AGP " + agpVersion + " missing Probe.i in MainActivity: " + mainInv,
                mainInv.contains("io.github.risyadul.lionscope.probe.Probe.i"));
        assertTrue("AGP " + agpVersion + " missing Probe.o in MainActivity: " + mainInv,
                mainInv.contains("io.github.risyadul.lionscope.probe.Probe.o"));
        assertTrue("AGP " + agpVersion + " missing Probe.ci in DepWorker: " + depInv,
                depInv.contains("io.github.risyadul.lionscope.probe.Probe.ci"));
        assertTrue("AGP " + agpVersion + " missing Probe.co in DepWorker: " + depInv,
                depInv.contains("io.github.risyadul.lionscope.probe.Probe.co"));
        Set<String> okhttpInv = dex.invocationsFrom("okhttp3.OkHttpClient");
        assertTrue(
                "AGP " + agpVersion + " missing OkHttpHooks.interceptors when hook and probe passes both run: " + okhttpInv,
                okhttpInv.contains("io.github.risyadul.lionscope.hooks.OkHttpHooks.interceptors"));
        assertTrue(
                "AGP " + agpVersion + " missing coarse Probe.co on OkHttpClient alongside hook pass: " + okhttpInv,
                okhttpInv.contains("io.github.risyadul.lionscope.probe.Probe.co"));

        byte[] coldAssetBytes = readZipEntry(debugApk, assetEntry);
        assertFalse("Release APK must not contain method-labels asset on AGP " + agpVersion,
                hasZipEntry(releaseApk, assetEntry));
        Path coldAsset = tmp.newFile("agp-" + agpVersion + "-cold.tsv").toPath();
        Files.write(coldAsset, coldAssetBytes);
        MethodLabelTable coldTable = MethodLabelTable.readTsv(coldAsset);
        int mainId = MethodIdHash.computeId("com/example/testapp/MainActivity", "onCreate", "(Landroid/os/Bundle;)V");
        int depId = MethodIdHash.computeId("com/example/dep/DepWorker", "run", "(Ljava/lang/String;)I");
        assertFalse("Missing MainActivity.onCreate in packaged asset on AGP " + agpVersion,
                coldTable.lookup(mainId).isEmpty());
        assertFalse("Missing DepWorker.run in packaged asset on AGP " + agpVersion,
                coldTable.lookup(depId).isEmpty());
        assertEquals("com.example.dep:sample-dep", coldTable.lookup(depId).get(0).getLibrary());

        // Second build: configuration cache reused cleanly.
        BuildResult second = TestProjectBuilder.gradleRunner(
                        projectDir,
                        gradleVersion,
                        ":app:assembleDebug",
                        ":app:assembleRelease",
                        "--configuration-cache",
                        "--build-cache")
                .build();
        assertTrue(
                "AGP " + agpVersion + " did not reuse configuration cache with active probe transform:\n"
                        + second.getOutput(),
                second.getOutput().contains("Reusing configuration cache")
                        || second.getOutput().contains("Configuration cache entry reused"));

        // Clean + warm-cache rebuild: transform & label tasks hit FROM-CACHE and packaged asset stays identical!
        TestProjectBuilder.gradleRunner(projectDir, gradleVersion, ":app:clean", "--configuration-cache").build();
        BuildResult warm = TestProjectBuilder.gradleRunner(
                        projectDir,
                        gradleVersion,
                        ":app:assembleDebug",
                        "--configuration-cache",
                        "--build-cache")
                .build();
        assertEquals(TaskOutcome.FROM_CACHE, warm.task(":app:transformDebugClassesWithAsm").getOutcome());
        assertEquals(TaskOutcome.FROM_CACHE, warm.task(":app:lionscopeLibrariesDebug").getOutcome());
        assertEquals(TaskOutcome.FROM_CACHE, warm.task(":app:lionscopeMethodLabelsDebug").getOutcome());
        byte[] warmAssetBytes = readZipEntry(findSingleApk(projectDir.resolve("app/build/outputs/apk/debug")), assetEntry);
        assertArrayEquals(
                "Packaged method-labels asset must stay complete and identical after warm-cache rebuild on AGP "
                        + agpVersion,
                coldAssetBytes,
                warmAssetBytes);
        CompatDexInspector warmDex = CompatDexInspector.inspectApk(
                findSingleApk(projectDir.resolve("app/build/outputs/apk/debug")));
        assertTrue(
                "Warm-cached debug APK must keep OkHttpHooks.interceptors alongside probes on AGP " + agpVersion,
                warmDex.invocationsFrom("okhttp3.OkHttpClient")
                        .contains("io.github.risyadul.lionscope.hooks.OkHttpHooks.interceptors"));
    }

    private static boolean hasZipEntry(Path archive, String entryName) throws IOException {
        try (ZipFile zip = new ZipFile(archive.toFile())) {
            return zip.getEntry(entryName) != null;
        }
    }

    private static byte[] readZipEntry(Path archive, String entryName) throws IOException {
        try (ZipFile zip = new ZipFile(archive.toFile())) {
            ZipEntry entry = zip.getEntry(entryName);
            assertNotNull("Missing " + entryName + " in " + archive, entry);
            try (InputStream in = zip.getInputStream(entry)) {
                return in.readAllBytes();
            }
        }
    }
}
