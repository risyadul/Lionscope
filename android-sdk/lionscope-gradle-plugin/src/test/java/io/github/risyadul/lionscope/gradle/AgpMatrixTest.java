package io.github.risyadul.lionscope.gradle;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import io.github.risyadul.lionscope.gradle.compat.CompatDexInspector;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Arrays;
import java.util.Collection;
import java.util.stream.Stream;
import org.gradle.testkit.runner.BuildResult;
import org.gradle.testkit.runner.TaskOutcome;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;
import org.junit.runner.RunWith;
import org.junit.runners.Parameterized;

/**
 * AGP compatibility matrix verified with Gradle TestKit: minimum AGP 8.0, repository AGP 8.9.1, and latest 9.x,
 * exercising the real ASM transform path ({@code OkHttpInterceptorsHook}) under the configuration cache and
 * build cache (cold and warm) plus both APK and AAB release safety checks.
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
}
