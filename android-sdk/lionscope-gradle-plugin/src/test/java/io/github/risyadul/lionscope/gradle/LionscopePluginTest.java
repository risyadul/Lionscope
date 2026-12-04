package io.github.risyadul.lionscope.gradle;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import org.gradle.testkit.runner.BuildResult;
import org.gradle.testkit.runner.GradleRunner;
import org.gradle.testkit.runner.TaskOutcome;
import org.junit.Before;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

/**
 * End-to-end Gradle TestKit functional tests for {@code io.github.risyadul.lionscope}.
 */
public class LionscopePluginTest {

    @Rule
    public TemporaryFolder tmp = new TemporaryFolder();

    private Path sdkRepo;

    @Before
    public void setUp() throws Exception {
        sdkRepo = tmp.newFolder("sdk-repo").toPath();
        TestProjectBuilder.publishSyntheticSdkArtifacts(sdkRepo, TestProjectBuilder.PLUGIN_VERSION, "0.1.0");
    }

    @Test
    public void failsWhenAppliedToLibraryModule() throws Exception {
        Path projectDir = newProjectDir("lib-only");
        TestProjectBuilder.writeSettings(projectDir, sdkRepo, null, ":lib");
        TestProjectBuilder.writeRootBuild(projectDir, TestProjectBuilder.DEFAULT_AGP);
        Path libDir = projectDir.resolve("lib");
        Files.createDirectories(libDir);
        Files.writeString(
                libDir.resolve("build.gradle.kts"),
                """
                plugins {
                    id("com.android.library")
                    id("io.github.risyadul.lionscope")
                }
                android {
                    namespace = "com.example.lib"
                    compileSdk = 36
                }
                """,
                StandardCharsets.UTF_8);

        BuildResult result = runner(projectDir, "help").buildAndFail();
        assertTrue(
                "Expected com.android.application error, got:\n" + result.getOutput(),
                result.getOutput().contains("com.android.application"));
    }

    @Test
    public void failsWhenAppliedWithoutAndroidApplicationPlugin() throws Exception {
        Path projectDir = newProjectDir("plain-java");
        TestProjectBuilder.writeSettings(projectDir, sdkRepo, null, ":plain");
        TestProjectBuilder.writeRootBuild(projectDir, TestProjectBuilder.DEFAULT_AGP);
        Path plainDir = projectDir.resolve("plain");
        Files.createDirectories(plainDir);
        Files.writeString(
                plainDir.resolve("build.gradle.kts"),
                """
                plugins {
                    java
                    id("io.github.risyadul.lionscope")
                }
                """,
                StandardCharsets.UTF_8);

        BuildResult result = runner(projectDir, "help").buildAndFail();
        assertTrue(
                "Expected com.android.application error, got:\n" + result.getOutput(),
                result.getOutput().contains("com.android.application"));
    }

    @Test
    public void failsConfigurationWhenSelectedVariantIsNotDebuggable() throws Exception {
        Path projectDir = newProjectDir("non-debuggable-selected");
        TestProjectBuilder.writeSettings(projectDir, sdkRepo, null, ":app");
        TestProjectBuilder.writeRootBuild(projectDir, TestProjectBuilder.DEFAULT_AGP);
        TestProjectBuilder.writeMinimalAppModule(
                projectDir,
                "app",
                """
                lionscope {
                    variants.set(setOf("debug", "release"))
                }
                """,
                null,
                null);

        BuildResult result = runner(projectDir, ":app:assembleDebug").buildAndFail();
        assertTrue(
                "Expected non-debuggable variant failure, got:\n" + result.getOutput(),
                result.getOutput().contains("non-debuggable variant 'release'"));
    }

    @Test
    public void offSwitchStillFailsWhenNonDebuggableVariantIsSelected() throws Exception {
        Path projectDir = newProjectDir("off-switch-non-debuggable");
        TestProjectBuilder.writeSettings(projectDir, sdkRepo, null, ":app");
        TestProjectBuilder.writeRootBuild(projectDir, TestProjectBuilder.DEFAULT_AGP);
        TestProjectBuilder.writeMinimalAppModule(
                projectDir,
                "app",
                """
                lionscope {
                    variants.set(setOf("release"))
                }
                """,
                null,
                null);

        BuildResult result = runner(projectDir, ":app:assembleRelease", "-Plionscope.enabled=false").buildAndFail();
        assertTrue(
                "Expected non-debuggable variant failure even with -Plionscope.enabled=false, got:\n"
                        + result.getOutput(),
                result.getOutput().contains("non-debuggable variant 'release'"));
    }

    @Test
    public void failsConfigurationOnUnknownVariantNameTypo() throws Exception {
        Path projectDir = newProjectDir("variant-typo");
        TestProjectBuilder.writeSettings(projectDir, sdkRepo, null, ":app");
        TestProjectBuilder.writeRootBuild(projectDir, TestProjectBuilder.DEFAULT_AGP);
        TestProjectBuilder.writeMinimalAppModule(
                projectDir,
                "app",
                """
                lionscope {
                    variants.set(setOf("Debug"))
                }
                """,
                null,
                null);

        BuildResult result = runner(projectDir, ":app:assembleDebug").buildAndFail();
        String output = result.getOutput();
        assertTrue("Expected unknown variant 'Debug' error in:\n" + output, output.contains("Unknown Lionscope variant or build type 'Debug'"));
        assertTrue("Expected available build types in:\n" + output, output.contains("debug") && output.contains("release"));
    }

    @Test
    public void customDebuggableVariantIsAcceptedAndUnselectedDebuggableGetsReleaseCheck() throws Exception {
        Path projectDir = newProjectDir("custom-variants");
        TestProjectBuilder.writeSettings(projectDir, sdkRepo, null, ":app");
        TestProjectBuilder.writeRootBuild(projectDir, TestProjectBuilder.DEFAULT_AGP);
        TestProjectBuilder.writeMinimalAppModule(
                projectDir,
                "app",
                """
                android {
                    buildTypes {
                        create("staging") {
                            isDebuggable = true
                        }
                        create("plain") {
                            isDebuggable = true
                        }
                    }
                }
                lionscope {
                    variants.set(setOf("debug", "staging"))
                }
                """,
                null,
                null);

        BuildResult result = runner(projectDir, ":app:assembleStaging", ":app:assemblePlain").build();
        assertEquals(TaskOutcome.SUCCESS, result.task(":app:lionscopeCheckManifestStaging").getOutcome());
        assertEquals(TaskOutcome.SUCCESS, result.task(":app:lionscopeCheckPlain").getOutcome());
    }

    @Test
    public void failsWithBothVersionsNamedOnDirectSdkVersionMismatch() throws Exception {
        Path projectDir = newProjectDir("direct-version-mismatch");
        TestProjectBuilder.writeSettings(projectDir, sdkRepo, null, ":app");
        TestProjectBuilder.writeRootBuild(projectDir, TestProjectBuilder.DEFAULT_AGP);
        TestProjectBuilder.writeMinimalAppModule(
                projectDir,
                "app",
                """
                dependencies {
                    debugImplementation("com.github.risyadul.Lionscope:lionscope:0.1.0")
                }
                """,
                null,
                null);

        BuildResult result = runner(projectDir, ":app:assembleDebug").buildAndFail();
        String output = result.getOutput();
        assertTrue("Expected mismatched version '0.1.0' in:\n" + output, output.contains("0.1.0"));
        assertTrue(
                "Expected plugin version '" + TestProjectBuilder.PLUGIN_VERSION + "' in:\n" + output,
                output.contains(TestProjectBuilder.PLUGIN_VERSION));
        assertTrue("Expected mismatch wording in:\n" + output, output.contains("version mismatch"));
    }

    @Test
    public void failsWithBothVersionsNamedOnTransitiveLibrarySdkVersionMismatch() throws Exception {
        Path projectDir = newProjectDir("transitive-version-mismatch");
        TestProjectBuilder.writeSettings(projectDir, sdkRepo, null, ":app", ":lib");
        TestProjectBuilder.writeRootBuild(projectDir, TestProjectBuilder.DEFAULT_AGP);

        Path libDir = projectDir.resolve("lib");
        Files.createDirectories(libDir.resolve("src/main"));
        Files.writeString(
                libDir.resolve("build.gradle.kts"),
                """
                plugins {
                    id("com.android.library")
                }
                android {
                    namespace = "com.example.lib"
                    compileSdk = 36
                    defaultConfig { minSdk = 23 }
                }
                dependencies {
                    api("com.github.risyadul.Lionscope:lionscope:0.1.0")
                }
                """,
                StandardCharsets.UTF_8);

        TestProjectBuilder.writeMinimalAppModule(
                projectDir,
                "app",
                """
                dependencies {
                    implementation(project(":lib"))
                }
                """,
                null,
                null);

        BuildResult result = runner(projectDir, ":app:assembleDebug").buildAndFail();
        String output = result.getOutput();
        assertTrue("Expected transitive version '0.1.0' in:\n" + output, output.contains("0.1.0"));
        assertTrue(
                "Expected plugin version '" + TestProjectBuilder.PLUGIN_VERSION + "' in:\n" + output,
                output.contains(TestProjectBuilder.PLUGIN_VERSION));
    }

    @Test
    public void cleanSucceedsAndMissingRepositoryFailsWithJitPackLineOnlyOnResolution() throws Exception {
        Path projectDir = newProjectDir("missing-repo");
        Path emptyRepo = tmp.newFolder("empty-repo").toPath();
        // Configure an empty local repo (no Lionscope SDK artifacts) and no network lookup needed for clean.
        TestProjectBuilder.writeSettings(projectDir, emptyRepo, null, ":app");
        TestProjectBuilder.writeRootBuild(projectDir, TestProjectBuilder.DEFAULT_AGP);
        TestProjectBuilder.writeMinimalAppModule(projectDir, "app", "", null, null);

        // clean must succeed without resolving SDK artifacts.
        BuildResult cleanResult = runner(projectDir, ":app:clean").build();
        assertEquals(TaskOutcome.UP_TO_DATE, cleanResult.task(":app:clean").getOutcome());

        // Offline build must surface Gradle's offline error instead of blaming a missing repository.
        BuildResult offlineResult = runner(projectDir, ":app:assembleDebug", "--offline").buildAndFail();
        assertFalse(
                "Offline failure should not claim JitPack repository is missing:\n" + offlineResult.getOutput(),
                offlineResult.getOutput().contains("Add the JitPack repository"));

        // Online resolution against a repository without Lionscope artifacts fails with the JitPack snippet.
        BuildResult missingRepoResult = runner(projectDir, ":app:assembleDebug").buildAndFail();
        String output = missingRepoResult.getOutput();
        assertTrue(
                "Expected exact JitPack snippet in:\n" + output,
                output.contains(LionscopeGradlePlugin.JITPACK_REPOSITORY_SNIPPET));
        assertTrue(
                "Expected dependencyResolutionManagement guidance in:\n" + output,
                output.contains("dependencyResolutionManagement"));
        assertTrue(
                "Expected jitpack.io build check guidance in:\n" + output,
                output.contains("is built on jitpack.io"));
    }

    @Test
    public void warnsWithoutFailingWhenInitializerIsRemovedAcrossRepeatedAndCachedBuilds() throws Exception {
        Path projectDir = newProjectDir("removed-initializer");
        Path cacheDir = tmp.newFolder("manifest-warn-cache").toPath();
        TestProjectBuilder.writeSettings(projectDir, sdkRepo, cacheDir, ":app");
        TestProjectBuilder.writeRootBuild(projectDir, TestProjectBuilder.DEFAULT_AGP);
        String manifestRemovingStartup = """
                <?xml version="1.0" encoding="utf-8"?>
                <manifest xmlns:android="http://schemas.android.com/apk/res/android"
                    xmlns:tools="http://schemas.android.com/tools">
                    <application android:label="TestApp">
                        <provider
                            android:name="androidx.startup.InitializationProvider"
                            android:authorities="${applicationId}.androidx-startup"
                            tools:node="remove" />
                        <activity
                            android:name=".MainActivity"
                            android:exported="true">
                            <intent-filter>
                                <action android:name="android.intent.action.MAIN" />
                                <category android:name="android.intent.category.LAUNCHER" />
                            </intent-filter>
                        </activity>
                    </application>
                </manifest>
                """;
        TestProjectBuilder.writeMinimalAppModule(projectDir, "app", "", manifestRemovingStartup, null);

        // First build logs warning and succeeds.
        BuildResult first = runner(projectDir, ":app:assembleDebug", "--configuration-cache", "--build-cache").build();
        assertEquals(TaskOutcome.SUCCESS, first.task(":app:assembleDebug").getOutcome());
        assertEquals(TaskOutcome.SUCCESS, first.task(":app:lionscopeCheckManifestDebug").getOutcome());
        assertTrue(
                "Expected Lionscope.install(context) warning on first build:\n" + first.getOutput(),
                first.getOutput().contains("Lionscope.install(context)"));

        // Second build (configuration cache reused, upstream tasks UP-TO-DATE) must STILL log the warning.
        BuildResult second = runner(projectDir, ":app:assembleDebug", "--configuration-cache", "--build-cache").build();
        assertTrue(
                "Expected configuration cache reuse on second build:\n" + second.getOutput(),
                second.getOutput().contains("Reusing configuration cache")
                        || second.getOutput().contains("Configuration cache entry reused"));
        assertTrue(
                "Expected Lionscope.install(context) warning on UP-TO-DATE build:\n" + second.getOutput(),
                second.getOutput().contains("Lionscope.install(context)"));

        // Clean + rebuild with build cache must STILL log the warning.
        runner(projectDir, ":app:clean", "--configuration-cache").build();
        BuildResult afterClean =
                runner(projectDir, ":app:assembleDebug", "--configuration-cache", "--build-cache").build();
        assertTrue(
                "Expected Lionscope.install(context) warning after clean + build cache:\n" + afterClean.getOutput(),
                afterClean.getOutput().contains("Lionscope.install(context)"));
    }

    @Test
    public void releaseCheckPassesWithNoopBothMinifiedAndUnminifiedAndBundleChecksAabWithoutApk() throws Exception {
        Path projectDir = newProjectDir("release-clean");
        TestProjectBuilder.writeSettings(projectDir, sdkRepo, null, ":app");
        TestProjectBuilder.writeRootBuild(projectDir, TestProjectBuilder.DEFAULT_AGP);
        TestProjectBuilder.writeMinimalAppModule(
                projectDir,
                "app",
                """
                android {
                    buildTypes {
                        release {
                            isMinifyEnabled = false
                        }
                        create("releaseMinified") {
                            isDebuggable = false
                            isMinifyEnabled = true
                            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"))
                        }
                    }
                }
                """,
                null,
                null);

        // bundleRelease must inspect the AAB via lionscopeCheckReleaseBundle without triggering packageRelease.
        BuildResult bundleOnly = runner(projectDir, ":app:bundleRelease", ":app:bundleReleaseMinified").build();
        assertEquals(TaskOutcome.SUCCESS, bundleOnly.task(":app:lionscopeCheckReleaseBundle").getOutcome());
        assertEquals(TaskOutcome.SUCCESS, bundleOnly.task(":app:lionscopeCheckReleaseMinifiedBundle").getOutcome());
        assertNull("bundleRelease must not force APK packaging", bundleOnly.task(":app:packageRelease"));
        assertNull("bundleReleaseMinified must not force APK packaging", bundleOnly.task(":app:packageReleaseMinified"));

        // assembleRelease must inspect the APK via lionscopeCheckRelease without triggering bundle packaging.
        BuildResult apkOnly = runner(projectDir, ":app:assembleRelease", ":app:assembleReleaseMinified").build();
        assertEquals(TaskOutcome.SUCCESS, apkOnly.task(":app:lionscopeCheckRelease").getOutcome());
        assertEquals(TaskOutcome.SUCCESS, apkOnly.task(":app:lionscopeCheckReleaseMinified").getOutcome());
        assertNull("assembleRelease must not force AAB packaging", apkOnly.task(":app:packageReleaseBundle"));
    }

    @Test
    public void releaseCheckFailsOnPlantedProbeCallInBothApkAndBundleChecks() throws Exception {
        Path projectDir = newProjectDir("planted-probe");
        TestProjectBuilder.writeSettings(projectDir, sdkRepo, null, ":app");
        TestProjectBuilder.writeRootBuild(projectDir, TestProjectBuilder.DEFAULT_AGP);
        String sourceCallingProbe = """
                package com.example.testapp;

                import android.app.Activity;
                import android.os.Bundle;
                import io.github.risyadul.lionscope.probe.Probe;

                public class MainActivity extends Activity {
                    @Override
                    protected void onCreate(Bundle savedInstanceState) {
                        super.onCreate(savedInstanceState);
                        long t = Probe.i();
                        Probe.o(t, 7);
                    }
                }
                """;
        TestProjectBuilder.writeMinimalAppModule(projectDir, "app", "", null, sourceCallingProbe);

        BuildResult apkCheckResult = runner(projectDir, ":app:lionscopeCheckRelease").buildAndFail();
        assertTrue(
                "Expected planted Probe call failure in APK check:\n" + apkCheckResult.getOutput(),
                apkCheckResult.getOutput().contains("io.github.risyadul.lionscope.probe.Probe"));

        BuildResult bundleResult = runner(projectDir, ":app:bundleRelease").buildAndFail();
        assertNotNull(bundleResult.task(":app:lionscopeCheckReleaseBundle"));
        assertEquals(TaskOutcome.FAILED, bundleResult.task(":app:lionscopeCheckReleaseBundle").getOutcome());
        assertNull("bundleRelease must inspect AAB without packaging APK", bundleResult.task(":app:packageRelease"));
        assertTrue(
                "Expected bundleRelease to fail on planted Probe call:\n" + bundleResult.getOutput(),
                bundleResult.getOutput().contains("io.github.risyadul.lionscope.probe.Probe"));
    }

    @Test
    public void releaseCheckFailsOnPlantedInitializerInManifest() throws Exception {
        Path projectDir = newProjectDir("planted-initializer");
        TestProjectBuilder.writeSettings(projectDir, sdkRepo, null, ":app");
        TestProjectBuilder.writeRootBuild(projectDir, TestProjectBuilder.DEFAULT_AGP);
        String manifestWithPlantedInitializer = """
                <?xml version="1.0" encoding="utf-8"?>
                <manifest xmlns:android="http://schemas.android.com/apk/res/android">
                    <application android:label="TestApp">
                        <provider
                            android:name="androidx.startup.InitializationProvider"
                            android:authorities="${applicationId}.androidx-startup"
                            android:exported="false">
                            <meta-data
                                android:name="io.github.risyadul.lionscope.LionscopeInitializer"
                                android:value="androidx.startup" />
                        </provider>
                        <activity
                            android:name=".MainActivity"
                            android:exported="true">
                            <intent-filter>
                                <action android:name="android.intent.action.MAIN" />
                                <category android:name="android.intent.category.LAUNCHER" />
                            </intent-filter>
                        </activity>
                    </application>
                </manifest>
                """;
        TestProjectBuilder.writeMinimalAppModule(projectDir, "app", "", manifestWithPlantedInitializer, null);

        BuildResult result = runner(projectDir, ":app:bundleRelease").buildAndFail();
        assertEquals(TaskOutcome.FAILED, result.task(":app:lionscopeCheckReleaseBundle").getOutcome());
        assertTrue(
                "Expected planted LionscopeInitializer failure in:\n" + result.getOutput(),
                result.getOutput().contains("io.github.risyadul.lionscope.LionscopeInitializer"));
    }

    @Test
    public void dslOptionsAndPerBuildOffSwitchWorkAndRejectOwnPackageInDeep() throws Exception {
        Path projectDir = newProjectDir("dsl-and-off-switch");
        TestProjectBuilder.writeSettings(projectDir, sdkRepo, null, ":app");
        TestProjectBuilder.writeRootBuild(projectDir, TestProjectBuilder.DEFAULT_AGP);
        TestProjectBuilder.writeMinimalAppModule(
                projectDir,
                "app",
                """
                lionscope {
                    network {
                        okhttp.set(true)
                        httpUrlConnection.set(false)
                        urlOpenConnection.set(false)
                        urlOpenConnectionProxy.set(true)
                        urlOpenStream.set(false)
                        excludePackages("com.example.analytics")
                        excludeHosts("telemetry.example.com")
                    }
                    storage {
                        autoRegister.set(true)
                    }
                    navigation {
                        autoTrack.set(true)
                    }
                    semantic {
                        sqlite.set(true)
                        inflate.set(false)
                        images.set(true)
                    }
                    methods {
                        scope("boundary")
                        exclude.add("com.example.noisy")
                        deep.add("androidx.work")
                        appThresholdMs.set(2L)
                        deepThresholdMs.set(16L)
                        semanticThresholdMs.set(1L)
                        trivialMaxInstructions.set(12)
                    }
                }
                """,
                null,
                null);

        // With per-build off switch: debug builds without manifest check task, while release check still runs.
        BuildResult offResult =
                runner(projectDir, ":app:assembleDebug", ":app:assembleRelease", "-Plionscope.enabled=false").build();
        assertEquals(TaskOutcome.SUCCESS, offResult.task(":app:assembleDebug").getOutcome());
        assertNull(offResult.task(":app:lionscopeCheckManifestDebug"));
        assertNotNull(offResult.task(":app:lionscopeCheckRelease"));
        assertEquals(TaskOutcome.SUCCESS, offResult.task(":app:lionscopeCheckRelease").getOutcome());

        // Reject Lionscope's own package in methods.deep.
        Path appBuild = projectDir.resolve("app/build.gradle.kts");
        String updated = Files.readString(appBuild, StandardCharsets.UTF_8)
                .replace("deep.add(\"androidx.work\")", "deep.add(\"io.github.risyadul.lionscope\")");
        Files.writeString(appBuild, updated, StandardCharsets.UTF_8);
        BuildResult invalidDeep = runner(projectDir, ":app:assembleDebug").buildAndFail();
        assertTrue(
                "Expected deep own-package rejection, got:\n" + invalidDeep.getOutput(),
                invalidDeep.getOutput().contains("lionscope.methods.deep"));
    }

    @Test
    public void supportsConfigurationCacheAndBuildCache() throws Exception {
        Path projectDir = newProjectDir("caches");
        Path cacheDir = tmp.newFolder("local-build-cache").toPath();
        TestProjectBuilder.writeSettings(projectDir, sdkRepo, cacheDir, ":app");
        TestProjectBuilder.writeRootBuild(projectDir, TestProjectBuilder.DEFAULT_AGP);
        TestProjectBuilder.writeMinimalAppModule(projectDir, "app", "", null, null);

        // First run populates both configuration cache and build cache.
        BuildResult first = runner(
                        projectDir,
                        ":app:assembleDebug",
                        ":app:assembleRelease",
                        ":app:bundleRelease",
                        "--configuration-cache",
                        "--build-cache")
                .build();
        assertEquals(TaskOutcome.SUCCESS, first.task(":app:lionscopeCheckRelease").getOutcome());
        assertEquals(TaskOutcome.SUCCESS, first.task(":app:lionscopeCheckReleaseBundle").getOutcome());
        assertEquals(TaskOutcome.SUCCESS, first.task(":app:lionscopeCheckManifestDebug").getOutcome());

        // Second run reuses configuration cache.
        BuildResult second = runner(
                        projectDir,
                        ":app:assembleDebug",
                        ":app:assembleRelease",
                        ":app:bundleRelease",
                        "--configuration-cache",
                        "--build-cache")
                .build();
        assertTrue(
                "Expected configuration cache reuse in:\n" + second.getOutput(),
                second.getOutput().contains("Reusing configuration cache")
                        || second.getOutput().contains("Configuration cache entry reused"));

        // Clean and rerun with build cache -> cacheable release checks hit FROM-CACHE.
        runner(projectDir, ":app:clean", "--configuration-cache").build();
        BuildResult cached = runner(
                        projectDir,
                        ":app:lionscopeCheckRelease",
                        ":app:lionscopeCheckReleaseBundle",
                        ":app:lionscopeCheckManifestDebug",
                        "--configuration-cache",
                        "--build-cache")
                .build();
        assertEquals(TaskOutcome.FROM_CACHE, cached.task(":app:lionscopeCheckRelease").getOutcome());
        assertEquals(TaskOutcome.FROM_CACHE, cached.task(":app:lionscopeCheckReleaseBundle").getOutcome());
        assertEquals(TaskOutcome.SUCCESS, cached.task(":app:lionscopeCheckManifestDebug").getOutcome());
        assertFalse(cached.getOutput().contains("Lionscope.install(context)"));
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
