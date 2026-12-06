package io.github.risyadul.lionscope.gradle;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertTrue;

import io.github.risyadul.lionscope.gradle.compat.CompatDexInspector;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Map;
import java.util.Set;
import org.gradle.testkit.runner.BuildResult;
import org.gradle.testkit.runner.GradleRunner;
import org.gradle.testkit.runner.TaskOutcome;
import org.junit.Before;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

/**
 * Gradle TestKit Navigation matrix tests for automatic Navigation tracking (ADR 0005, issue #81):
 * <ul>
 *   <li>Navigation 2.7.7 ({@code navigation-compose} + {@code navigation-fragment}, {@code NavHostController},
 *       {@code NavHostFragment}, custom {@code NavHostController} subclass): debug APK invokes
 *       {@code NavHooks.created}, build report counts {@code NavHooks.created: 1}, and release APK stays
 *       completely unhooked.</li>
 *   <li>Navigation 2.9.x KMP coordinate ({@code navigation-runtime-android}): resolved in {@code libraries.json}
 *       and hooked cleanly in debug APK DEX.</li>
 *   <li>Navigation 2.6.x (below 2.7): version gate leaves {@code NavController} unhooked and build report
 *       explains why.</li>
 *   <li>{@code lionscope.navigation.autoTrack = false}: disables hook on Navigation 2.7+ and records the DSL
 *       reason in the build report.</li>
 * </ul>
 */
public class NavAutoTrackPluginTest {

    @Rule
    public TemporaryFolder tmp = new TemporaryFolder();

    private Path sdkRepo;

    @Before
    public void setUp() throws Exception {
        sdkRepo = tmp.newFolder("sdk-repo").toPath();
        TestProjectBuilder.publishSyntheticSdkArtifacts(sdkRepo, TestProjectBuilder.PLUGIN_VERSION);
    }

    @Test
    public void hooksNavigation27ComposeFragmentAndSubclassInDebugOnly() throws Exception {
        Path projectDir = newProjectDir("nav-27-matrix");
        TestProjectBuilder.writeSettings(projectDir, sdkRepo, null, ":app");
        TestProjectBuilder.writeRootBuild(projectDir, TestProjectBuilder.DEFAULT_AGP);

        String appSource = """
                package com.example.testapp;

                import android.app.Activity;
                import android.content.Context;
                import android.os.Bundle;
                import androidx.navigation.NavHostController;
                import androidx.navigation.fragment.NavHostFragment;

                public class MainActivity extends Activity {
                    static final class CustomNavHostController extends NavHostController {
                        CustomNavHostController(Context context) {
                            super(context);
                        }
                    }

                    @Override
                    protected void onCreate(Bundle savedInstanceState) {
                        super.onCreate(savedInstanceState);
                        NavHostController host = new NavHostController(this);
                        CustomNavHostController custom = new CustomNavHostController(this);
                        NavHostFragment fragment = new NavHostFragment();
                        if (host.getContext() != null && custom.getContext() != null && fragment != null) {
                            setTitle("nav-27");
                        }
                    }
                }
                """;
        TestProjectBuilder.writeMinimalAppModule(
                projectDir,
                "app",
                """
                dependencies {
                    implementation("org.jetbrains.kotlin:kotlin-stdlib:2.0.21")
                    implementation("androidx.navigation:navigation-compose:2.7.7")
                    implementation("androidx.navigation:navigation-fragment:2.7.7")
                }
                """,
                null,
                appSource);

        BuildResult result = runner(projectDir, ":app:assembleDebug", ":app:assembleRelease").build();
        assertEquals(TaskOutcome.SUCCESS, result.task(":app:assembleDebug").getOutcome());
        assertEquals(TaskOutcome.SUCCESS, result.task(":app:lionscopeReportDebug").getOutcome());
        assertEquals(TaskOutcome.SUCCESS, result.task(":app:lionscopeCheckRelease").getOutcome());

        String report = Files.readString(
                projectDir.resolve("app/build/reports/lionscope/instrumentation-report-debug.txt"),
                StandardCharsets.UTF_8);
        assertTrue("Expected NavHooks.created: 1 in report:\n" + report, report.contains("NavHooks.created: 1"));
        assertFalse(
                "Navigation 2.7.7 must not be reported as unhooked:\n" + report,
                report.contains("androidx.navigation:navigation-runtime"));

        Path debugApk = projectDir.resolve("app/build/outputs/apk/debug/app-debug.apk");
        CompatDexInspector debugDex = CompatDexInspector.inspectApk(debugApk);
        Set<String> navInv = debugDex.invocationsFrom("androidx.navigation.NavController");
        assertTrue(
                "Expected androidx.navigation.NavController in debug APK to call NavHooks.created, got: " + navInv,
                navInv.contains("io.github.risyadul.lionscope.hooks.NavHooks.created"));
        // Subclasses inherit the hook from NavController.<init> rather than getting a duplicate call.
        assertFalse(
                "Expected NavHostController not to get its own duplicate NavHooks.created call",
                debugDex.invocationsFrom("androidx.navigation.NavHostController")
                        .contains("io.github.risyadul.lionscope.hooks.NavHooks.created"));

        Path releaseApk = projectDir.resolve("app/build/outputs/apk/release/app-release-unsigned.apk");
        CompatDexInspector releaseDex = CompatDexInspector.inspectApk(releaseApk);
        assertFalse(
                "Release APK must never invoke NavHooks.created",
                releaseDex.invocationsFrom("androidx.navigation.NavController")
                        .contains("io.github.risyadul.lionscope.hooks.NavHooks.created"));
    }

    @Test
    public void hooksNavigation29KmpAndroidArtifactCoordinate() throws Exception {
        Path extraRepo = tmp.newFolder("nav29-repo").toPath();
        // Mirror AndroidX Navigation 2.9+'s KMP Android target coordinate (navigation-runtime-android).
        TestProjectBuilder.publishSyntheticJarArtifact(
                extraRepo,
                "androidx.navigation",
                "navigation-runtime-android",
                "2.9.0",
                Map.of(
                        "androidx/navigation/NavController.java",
                        """
                        package androidx.navigation;
                        public class NavController {
                            private final Object context;
                            public NavController(Object context) { this.context = context; }
                            public Object getContext() { return context; }
                        }
                        """));

        Path projectDir = newProjectDir("nav-29-kmp");
        TestProjectBuilder.writeSettingsWithExtraRepo(projectDir, sdkRepo, extraRepo, null, ":app");
        TestProjectBuilder.writeRootBuild(projectDir, TestProjectBuilder.DEFAULT_AGP);
        TestProjectBuilder.writeMinimalAppModule(
                projectDir,
                "app",
                """
                dependencies {
                    implementation("androidx.navigation:navigation-runtime-android:2.9.0")
                }
                """,
                null,
                """
                package com.example.testapp;

                import android.app.Activity;
                import android.os.Bundle;
                import androidx.navigation.NavController;

                public class MainActivity extends Activity {
                    @Override
                    protected void onCreate(Bundle savedInstanceState) {
                        super.onCreate(savedInstanceState);
                        new NavController(this).getContext();
                    }
                }
                """);

        BuildResult result = runner(projectDir, ":app:assembleDebug").build();
        assertEquals(TaskOutcome.SUCCESS, result.task(":app:assembleDebug").getOutcome());

        LibraryTable table = LibraryTable.readJson(
                projectDir.resolve("app/build/intermediates/lionscope/debug/libraries.json"));
        LibraryInfo navLib = table.lookupClass("androidx.navigation.NavController");
        assertNotNull("Expected navigation-runtime-android in libraries.json", navLib);
        assertEquals("androidx.navigation:navigation-runtime-android", navLib.coordinate());
        assertEquals("2.9.0", navLib.getVersion());

        String report = Files.readString(
                projectDir.resolve("app/build/reports/lionscope/instrumentation-report-debug.txt"),
                StandardCharsets.UTF_8);
        assertTrue("Expected NavHooks.created: 1 for Navigation 2.9 KMP:\n" + report, report.contains("NavHooks.created: 1"));

        CompatDexInspector dex =
                CompatDexInspector.inspectApk(projectDir.resolve("app/build/outputs/apk/debug/app-debug.apk"));
        assertTrue(
                "Expected NavController in Navigation 2.9 debug APK to invoke NavHooks.created",
                dex.invocationsFrom("androidx.navigation.NavController")
                        .contains("io.github.risyadul.lionscope.hooks.NavHooks.created"));
    }

    @Test
    public void skipsNavigationBelow27AndRespectsDslAutoTrackDisable() throws Exception {
        // 1. Navigation 2.6.0 (below 2.7) stays unhooked and is reported in instrumentation-report-debug.txt.
        Path extraRepo = tmp.newFolder("nav26-repo").toPath();
        TestProjectBuilder.publishSyntheticJarArtifact(
                extraRepo,
                "androidx.navigation",
                "navigation-runtime",
                "2.6.0",
                Map.of(
                        "androidx/navigation/NavController.java",
                        """
                        package androidx.navigation;
                        public class NavController {
                            private final Object context;
                            public NavController(Object context) { this.context = context; }
                            public Object getContext() { return context; }
                        }
                        """));

        Path nav26Dir = newProjectDir("nav-26-skipped");
        TestProjectBuilder.writeSettingsWithExtraRepo(nav26Dir, sdkRepo, extraRepo, null, ":app");
        TestProjectBuilder.writeRootBuild(nav26Dir, TestProjectBuilder.DEFAULT_AGP);
        TestProjectBuilder.writeMinimalAppModule(
                nav26Dir,
                "app",
                """
                dependencies {
                    implementation("androidx.navigation:navigation-runtime:2.6.0")
                }
                """,
                null,
                """
                package com.example.testapp;

                import android.app.Activity;
                import android.os.Bundle;
                import androidx.navigation.NavController;

                public class MainActivity extends Activity {
                    @Override
                    protected void onCreate(Bundle savedInstanceState) {
                        super.onCreate(savedInstanceState);
                        new NavController(this).getContext();
                    }
                }
                """);

        BuildResult nav26Result = runner(nav26Dir, ":app:assembleDebug").build();
        assertEquals(TaskOutcome.SUCCESS, nav26Result.task(":app:assembleDebug").getOutcome());
        String nav26Report = Files.readString(
                nav26Dir.resolve("app/build/reports/lionscope/instrumentation-report-debug.txt"),
                StandardCharsets.UTF_8);
        assertFalse("Navigation 2.6.0 must not invoke NavHooks.created:\n" + nav26Report, nav26Report.contains("NavHooks.created"));
        assertTrue(
                "Expected Navigation 2.6.0 unhooked reason in report:\n" + nav26Report,
                nav26Report.contains("androidx.navigation:navigation-runtime:2.6.0")
                        && nav26Report.contains("Navigation 2.7+"));

        CompatDexInspector nav26Dex =
                CompatDexInspector.inspectApk(nav26Dir.resolve("app/build/outputs/apk/debug/app-debug.apk"));
        assertFalse(
                "Navigation 2.6.0 debug APK must not call NavHooks.created",
                nav26Dex.invocationsFrom("androidx.navigation.NavController")
                        .contains("io.github.risyadul.lionscope.hooks.NavHooks.created"));

        // 2. Navigation 2.7.7 with lionscope.navigation.autoTrack = false stays unhooked and is reported.
        Path disabledDir = newProjectDir("nav-disabled-dsl");
        TestProjectBuilder.writeSettings(disabledDir, sdkRepo, null, ":app");
        TestProjectBuilder.writeRootBuild(disabledDir, TestProjectBuilder.DEFAULT_AGP);
        TestProjectBuilder.writeMinimalAppModule(
                disabledDir,
                "app",
                """
                lionscope {
                    navigation {
                        autoTrack.set(false)
                    }
                }
                dependencies {
                    implementation("org.jetbrains.kotlin:kotlin-stdlib:2.0.21")
                    implementation("androidx.navigation:navigation-runtime:2.7.7")
                }
                """,
                null,
                """
                package com.example.testapp;

                import android.app.Activity;
                import android.os.Bundle;
                import androidx.navigation.NavController;

                public class MainActivity extends Activity {
                    @Override
                    protected void onCreate(Bundle savedInstanceState) {
                        super.onCreate(savedInstanceState);
                        new NavController(this).getContext();
                    }
                }
                """);

        BuildResult disabledResult = runner(disabledDir, ":app:assembleDebug").build();
        assertEquals(TaskOutcome.SUCCESS, disabledResult.task(":app:assembleDebug").getOutcome());
        String disabledReport = Files.readString(
                disabledDir.resolve("app/build/reports/lionscope/instrumentation-report-debug.txt"),
                StandardCharsets.UTF_8);
        assertFalse("Disabled nav hook must not inject NavHooks.created:\n" + disabledReport, disabledReport.contains("NavHooks.created"));
        assertTrue(
                "Expected disabled navigation reason in report:\n" + disabledReport,
                disabledReport.contains("Disabled by lionscope.navigation.autoTrack = false"));

        CompatDexInspector disabledDex =
                CompatDexInspector.inspectApk(disabledDir.resolve("app/build/outputs/apk/debug/app-debug.apk"));
        assertFalse(
                "Disabled nav hook debug APK must not call NavHooks.created",
                disabledDex.invocationsFrom("androidx.navigation.NavController")
                        .contains("io.github.risyadul.lionscope.hooks.NavHooks.created"));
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
