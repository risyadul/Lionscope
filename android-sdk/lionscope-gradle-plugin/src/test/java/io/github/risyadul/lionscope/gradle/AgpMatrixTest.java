package io.github.risyadul.lionscope.gradle;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertTrue;

import java.nio.file.Path;
import java.util.Arrays;
import java.util.Collection;
import org.gradle.testkit.runner.BuildResult;
import org.gradle.testkit.runner.TaskOutcome;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;
import org.junit.runner.RunWith;
import org.junit.runners.Parameterized;

/**
 * AGP compatibility matrix verified with Gradle TestKit: minimum AGP 8.0, repository AGP 8.9.1, and latest 9.x,
 * including configuration-cache and build-cache runs for both APK and AAB release checks.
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
    public void buildsDebugAndChecksReleaseWithConfigurationAndBuildCache() throws Exception {
        Path sdkRepo = tmp.newFolder("sdk-repo").toPath();
        TestProjectBuilder.publishSyntheticSdkArtifacts(sdkRepo, TestProjectBuilder.PLUGIN_VERSION);

        Path cacheDir = tmp.newFolder("build-cache").toPath();
        Path projectDir = tmp.newFolder("app-agp-" + agpVersion.replace('.', '_')).toPath();
        TestProjectBuilder.writeLocalProperties(projectDir);
        TestProjectBuilder.writeGradleProperties(projectDir, null);
        TestProjectBuilder.writeSettings(projectDir, sdkRepo, cacheDir, ":app");
        TestProjectBuilder.writeRootBuild(projectDir, agpVersion);
        TestProjectBuilder.writeMinimalAppModule(projectDir, "app", compileSdk, "", null, null);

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
        assertEquals(TaskOutcome.SUCCESS, first.task(":app:lionscopeMethodLabelsDebug").getOutcome());
        assertEquals(TaskOutcome.SUCCESS, first.task(":app:lionscopeReportDebug").getOutcome());
        assertEquals(TaskOutcome.SUCCESS, first.task(":app:lionscopeCheckManifestDebug").getOutcome());
        assertEquals(TaskOutcome.SUCCESS, first.task(":app:lionscopeCheckRelease").getOutcome());
        assertEquals(TaskOutcome.SUCCESS, first.task(":app:lionscopeCheckReleaseBundle").getOutcome());
        assertEquals(TaskOutcome.SUCCESS, first.task(":app:bundleRelease").getOutcome());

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

        // Clean and rebuild cacheable plugin tasks to confirm build-cache hits across all AGP versions.
        TestProjectBuilder.gradleRunner(projectDir, gradleVersion, ":app:clean", "--configuration-cache").build();
        BuildResult fromCache = TestProjectBuilder.gradleRunner(
                        projectDir,
                        gradleVersion,
                        ":app:lionscopeLibrariesDebug",
                        ":app:lionscopeBuildInfoDebug",
                        ":app:lionscopeMethodLabelsDebug",
                        ":app:lionscopeReportDebug",
                        ":app:lionscopeCheckRelease",
                        ":app:lionscopeCheckReleaseBundle",
                        ":app:lionscopeCheckManifestDebug",
                        "--configuration-cache",
                        "--build-cache")
                .build();
        assertEquals(TaskOutcome.FROM_CACHE, fromCache.task(":app:lionscopeLibrariesDebug").getOutcome());
        assertEquals(TaskOutcome.FROM_CACHE, fromCache.task(":app:lionscopeBuildInfoDebug").getOutcome());
        assertEquals(TaskOutcome.FROM_CACHE, fromCache.task(":app:lionscopeMethodLabelsDebug").getOutcome());
        assertEquals(TaskOutcome.FROM_CACHE, fromCache.task(":app:lionscopeReportDebug").getOutcome());
        assertEquals(TaskOutcome.FROM_CACHE, fromCache.task(":app:lionscopeCheckRelease").getOutcome());
        assertEquals(TaskOutcome.FROM_CACHE, fromCache.task(":app:lionscopeCheckReleaseBundle").getOutcome());
        assertEquals(TaskOutcome.SUCCESS, fromCache.task(":app:lionscopeCheckManifestDebug").getOutcome());
    }
}
