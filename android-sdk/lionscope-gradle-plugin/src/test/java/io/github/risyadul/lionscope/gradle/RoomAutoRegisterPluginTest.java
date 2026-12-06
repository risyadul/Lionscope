package io.github.risyadul.lionscope.gradle;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertTrue;

import io.github.risyadul.lionscope.gradle.compat.CompatDexInspector;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.List;
import org.gradle.testkit.runner.BuildResult;
import org.gradle.testkit.runner.GradleRunner;
import org.gradle.testkit.runner.TaskOutcome;
import org.junit.Before;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

/**
 * Gradle TestKit functional tests for automatic Room registration (ADR 0005, issue #80):
 * <ul>
 *   <li>Room 2.5, 2.6, 2.7 and 2.8 matrix (plus WorkManager library attribution).</li>
 *   <li>{@code lionscope.storage.autoRegister = false} disables the hook and records the build-report reason.</li>
 *   <li>Room 3 ({@code androidx.room3}) builds with no error, injects no hook, and logs the Room 3 report line.</li>
 * </ul>
 */
public class RoomAutoRegisterPluginTest {

    @Rule
    public TemporaryFolder tmp = new TemporaryFolder();

    private Path sdkRepo;

    @Before
    public void setUp() throws Exception {
        sdkRepo = tmp.newFolder("sdk-repo").toPath();
        TestProjectBuilder.publishSyntheticSdkArtifacts(sdkRepo, TestProjectBuilder.PLUGIN_VERSION);
    }

    @Test
    public void room25Through28MatrixHooksRoomDatabaseBuilderBuildAndAttributesWorkManager() throws Exception {
        List<String> versions = List.of("2.5.2", "2.6.1", "2.7.2", "2.8.5");
        for (String version : versions) {
            boolean includeWorkManager = "2.7.2".equals(version);
            Path projectDir = newProjectDir("room-" + version.replace('.', '_'));
            TestProjectBuilder.writeSettings(projectDir, sdkRepo, null, ":app");
            TestProjectBuilder.writeRootBuild(projectDir, TestProjectBuilder.DEFAULT_AGP);

            String workDep = includeWorkManager
                    ? "    implementation(\"androidx.work:work-runtime:2.9.0\")\n"
                    : "";
            TestProjectBuilder.writeMinimalAppModule(
                    projectDir,
                    "app",
                    """
                    dependencies {
                        implementation("androidx.room:room-runtime:%s")
                    %s}
                    """.formatted(version, workDep),
                    null,
                    """
                    package com.example.testapp;

                    import android.app.Activity;
                    import android.os.Bundle;
                    import androidx.room.Room;
                    import androidx.room.RoomDatabase;

                    public class MainActivity extends Activity {
                        @Override
                        protected void onCreate(Bundle savedInstanceState) {
                            super.onCreate(savedInstanceState);
                            RoomDatabase.Builder<RoomDatabase> ref = null;
                            if (ref != null) {
                                ref.build();
                            }
                            if (Room.class.getName().isEmpty()) {
                                throw new AssertionError();
                            }
                        }
                    }
                    """);

            BuildResult result = runner(projectDir, ":app:assembleDebug").build();
            assertEquals(
                    "assembleDebug failed for Room " + version,
                    TaskOutcome.SUCCESS,
                    result.task(":app:assembleDebug").getOutcome());

            Path reportPath = projectDir.resolve("app/build/reports/lionscope/instrumentation-report-debug.txt");
            String report = Files.readString(reportPath, StandardCharsets.UTF_8);
            assertTrue(
                    "Expected RoomHooks.built in build report for Room " + version + ":\n" + report,
                    report.contains("RoomHooks.built:"));

            Path apk = projectDir.resolve("app/build/outputs/apk/debug/app-debug.apk");
            CompatDexInspector dex = CompatDexInspector.inspectApk(apk);
            assertTrue(
                    "Expected androidx.room.RoomDatabase$Builder in Room "
                            + version
                            + " APK to invoke RoomHooks.built, got: "
                            + dex.invocationsFrom("androidx.room.RoomDatabase$Builder"),
                    dex.invocationsFrom("androidx.room.RoomDatabase$Builder")
                            .contains("io.github.risyadul.lionscope.hooks.RoomHooks.built"));

            if (includeWorkManager) {
                LibraryTable table = LibraryTable.readJson(
                        projectDir.resolve("app/build/intermediates/lionscope/debug/libraries.json"));
                LibraryInfo workLib = table.lookupClass("androidx.work.impl.WorkDatabase");
                assertNotNull("Expected WorkDatabase in libraries.json", workLib);
                assertEquals("androidx.work:work-runtime", workLib.coordinate());
            }
        }
    }

    @Test
    public void storageAutoRegisterFalseSkipsHookAndReportsReason() throws Exception {
        Path projectDir = newProjectDir("room-disabled");
        TestProjectBuilder.writeSettings(projectDir, sdkRepo, null, ":app");
        TestProjectBuilder.writeRootBuild(projectDir, TestProjectBuilder.DEFAULT_AGP);
        TestProjectBuilder.writeMinimalAppModule(
                projectDir,
                "app",
                """
                lionscope {
                    storage {
                        autoRegister.set(false)
                    }
                }
                dependencies {
                    implementation("androidx.room:room-runtime:2.7.2")
                }
                """,
                null,
                """
                package com.example.testapp;

                import android.app.Activity;
                import android.os.Bundle;
                import androidx.room.Room;

                public class MainActivity extends Activity {
                    @Override
                    protected void onCreate(Bundle savedInstanceState) {
                        super.onCreate(savedInstanceState);
                        if (Room.class.getName().isEmpty()) {
                            throw new AssertionError();
                        }
                    }
                }
                """);

        BuildResult result = runner(projectDir, ":app:assembleDebug").build();
        assertEquals(TaskOutcome.SUCCESS, result.task(":app:assembleDebug").getOutcome());

        String report = Files.readString(
                projectDir.resolve("app/build/reports/lionscope/instrumentation-report-debug.txt"),
                StandardCharsets.UTF_8);
        assertFalse("Disabled Room hook must not inject RoomHooks.built:\n" + report, report.contains("RoomHooks.built"));
        assertTrue(
                "Expected disabled Room reason in report:\n" + report,
                report.contains("Disabled by lionscope.storage.autoRegister = false"));

        Path apk = projectDir.resolve("app/build/outputs/apk/debug/app-debug.apk");
        CompatDexInspector dex = CompatDexInspector.inspectApk(apk);
        assertFalse(
                "androidx.room.RoomDatabase$Builder must stay unhooked when storage.autoRegister = false",
                dex.invocationsFrom("androidx.room.RoomDatabase$Builder")
                        .contains("io.github.risyadul.lionscope.hooks.RoomHooks.built"));
    }

    @Test
    public void room3ModuleBuildsWithoutErrorInjectsNoHookAndWritesRoom3BuildReportLine() throws Exception {
        Path projectDir = newProjectDir("room3-unhooked");
        TestProjectBuilder.writeSettings(projectDir, sdkRepo, null, ":app");
        TestProjectBuilder.writeRootBuild(projectDir, TestProjectBuilder.DEFAULT_AGP);
        TestProjectBuilder.writeMinimalAppModule(
                projectDir,
                "app",
                """
                dependencies {
                    implementation("androidx.room3:room3-runtime:3.0.3")
                }
                """,
                null,
                """
                package com.example.testapp;

                import android.app.Activity;
                import android.os.Bundle;
                import androidx.room3.RoomDatabase;

                public class MainActivity extends Activity {
                    @Override
                    protected void onCreate(Bundle savedInstanceState) {
                        super.onCreate(savedInstanceState);
                        RoomDatabase.Builder<RoomDatabase> ref = null;
                        if (ref != null) {
                            ref.build();
                        }
                    }
                }
                """);

        BuildResult result = runner(projectDir, ":app:assembleDebug").build();
        assertEquals(TaskOutcome.SUCCESS, result.task(":app:assembleDebug").getOutcome());

        LibraryTable table = LibraryTable.readJson(
                projectDir.resolve("app/build/intermediates/lionscope/debug/libraries.json"));
        LibraryInfo room3Lib = table.lookupClass("androidx.room3.RoomDatabase");
        assertNotNull("Expected real androidx.room3.RoomDatabase in libraries.json", room3Lib);
        assertEquals("androidx.room3", room3Lib.getGroup());
        assertEquals("3.0.3", room3Lib.getVersion());
        String expectedCoord = room3Lib.coordinate();
        assertTrue(
                "Expected Room 3 runtime coordinate, got: " + expectedCoord,
                expectedCoord.equals("androidx.room3:room3-runtime")
                        || expectedCoord.equals("androidx.room3:room3-runtime-android"));

        String text = Files.readString(
                projectDir.resolve("app/build/reports/lionscope/instrumentation-report-debug.txt"),
                StandardCharsets.UTF_8);
        String json = Files.readString(
                projectDir.resolve("app/build/reports/lionscope/instrumentation-report-debug.json"),
                StandardCharsets.UTF_8);

        assertFalse("Room 3 must not be hooked:\n" + text, text.contains("RoomHooks.built"));
        assertTrue(
                "Expected Room 3 unhooked line in text report:\n" + text,
                text.contains(expectedCoord + ":3.0.3: Room 3 (androidx.room3) is not hooked in v1"));
        assertTrue(
                "Expected Room 3 coordinate in JSON report:\n" + json,
                json.contains("\"coordinate\": \"" + expectedCoord + "\""));
        assertTrue(
                "Expected Room 3 warning in Gradle build output",
                result.getOutput().contains(expectedCoord + ":3.0.3"));

        Path apk = projectDir.resolve("app/build/outputs/apk/debug/app-debug.apk");
        CompatDexInspector dex = CompatDexInspector.inspectApk(apk);
        assertTrue(
                "Expected real androidx.room3.RoomDatabase$Builder in APK DEX",
                dex.hasClass("androidx.room3.RoomDatabase$Builder"));
        assertTrue(
                "Expected real androidx.room3.RoomDatabase$Builder.build() in APK DEX",
                dex.methodsOf("androidx.room3.RoomDatabase$Builder").contains("build"));
        assertFalse(
                "Room 3 RoomDatabase$Builder must not invoke RoomHooks.built",
                dex.invocationsFrom("androidx.room3.RoomDatabase$Builder")
                        .contains("io.github.risyadul.lionscope.hooks.RoomHooks.built"));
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
