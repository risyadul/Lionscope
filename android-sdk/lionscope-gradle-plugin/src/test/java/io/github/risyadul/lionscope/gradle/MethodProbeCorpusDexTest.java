package io.github.risyadul.lionscope.gradle;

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
import java.util.ArrayList;
import java.util.List;
import java.util.Set;
import java.util.regex.Pattern;
import java.util.zip.ZipEntry;
import java.util.zip.ZipFile;
import org.gradle.testkit.runner.BuildResult;
import org.gradle.testkit.runner.TaskOutcome;
import org.junit.Before;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

/**
 * ADR 0005 / issue #83 corpus DEX verification: instruments and dexes both the full {@code :sample}
 * runtime classpath and the third-party SDK set (Firebase Analytics &amp; Crashlytics, Google Mobile Ads,
 * Sentry, AppsFlyer, Braze, and Contentsquare) under {@code methods { scope("all") }} and asserts zero
 * unexpected D8 warnings.
 *
 * <p>Run via {@code ./gradlew :lionscope-gradle-plugin:corpusTest}.
 */
public class MethodProbeCorpusDexTest {

    private static final String ASSET_ENTRY = "assets/" + MethodLabelTable.PACKAGED_ASSET_RELATIVE_PATH;

    private static final List<Pattern> D8_WARNING_PATTERNS = List.of(
            Pattern.compile("Invalid stack map table", Pattern.CASE_INSENSITIVE),
            Pattern.compile("VerifyError", Pattern.CASE_INSENSITIVE),
            Pattern.compile("failed lock verification", Pattern.CASE_INSENSITIVE),
            Pattern.compile("CompilationFailedException", Pattern.CASE_INSENSITIVE),
            Pattern.compile("Warning in .*\\.class:", Pattern.CASE_INSENSITIVE),
            Pattern.compile("DexingNoClasspathTransform.*Warning", Pattern.CASE_INSENSITIVE),
            Pattern.compile("(?:\\bD8\\b.*\\bwarning\\b|\\bwarning\\b.*\\bD8\\b)", Pattern.CASE_INSENSITIVE));

    private static final List<Pattern> KNOWN_BENIGN_D8_PATTERNS = List.of(
            Pattern.compile("WARNING: D8: An error occurred when parsing kotlin metadata\\."),
            Pattern.compile(
                    "WARNING: D8: Unexpected error during rewriting of Kotlin metadata for class '(?:kotlin|kotlinx\\.parcelize|kotlinx\\.android)\\."));

    @Rule
    public TemporaryFolder tmp = new TemporaryFolder();

    private Path sdkRepo;

    @Before
    public void setUp() throws Exception {
        sdkRepo = tmp.newFolder("sdk-repo").toPath();
        TestProjectBuilder.publishSyntheticSdkArtifacts(sdkRepo, TestProjectBuilder.PLUGIN_VERSION);
    }

    @Test
    public void sampleClasspathInstrumentsAndDexesWithoutD8Warnings() throws Exception {
        Path projectDir = newProjectDir("corpus-sample-classpath");
        TestProjectBuilder.writeSettings(projectDir, sdkRepo, null, ":app");
        TestProjectBuilder.writeRootBuild(projectDir, TestProjectBuilder.DEFAULT_AGP);
        TestProjectBuilder.writeMinimalAppModule(
                projectDir,
                "app",
                """
                lionscope {
                    methods {
                        scope("all")
                    }
                }
                dependencies {
                    implementation("org.jetbrains.kotlin:kotlin-stdlib:2.0.21")
                    implementation("androidx.appcompat:appcompat:1.4.1")
                    implementation("androidx.fragment:fragment-ktx:1.4.1")
                    implementation("androidx.recyclerview:recyclerview:1.0.0")
                    implementation("androidx.viewpager:viewpager:1.0.0")
                    implementation("androidx.asynclayoutinflater:asynclayoutinflater:1.0.0")
                    implementation("com.google.android.material:material:1.5.0")
                    implementation(platform("androidx.compose:compose-bom:2025.09.01"))
                    implementation("androidx.compose.ui:ui")
                    implementation("androidx.compose.foundation:foundation")
                    implementation("androidx.compose.material3:material3")
                    implementation("androidx.activity:activity-compose:1.8.2")
                    implementation("androidx.navigation:navigation-compose:2.7.7")
                    implementation("com.squareup.okhttp3:okhttp:4.12.0")
                    implementation("io.reactivex.rxjava2:rxjava:2.2.21")
                    implementation("io.reactivex.rxjava2:rxandroid:2.1.1")
                    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.8.1")
                    implementation("androidx.room:room-runtime:2.7.2")
                    implementation("androidx.room:room-ktx:2.7.2")
                }
                """,
                null,
                null);

        BuildResult result = TestProjectBuilder.gradleRunner(
                        projectDir, TestProjectBuilder.DEFAULT_GRADLE, ":app:assembleDebug", "--stacktrace")
                .build();
        assertEquals(TaskOutcome.SUCCESS, result.task(":app:transformDebugClassesWithAsm").getOutcome());
        assertEquals(TaskOutcome.SUCCESS, result.task(":app:assembleDebug").getOutcome());

        List<String> warnings = findD8Warnings(result.getOutput());
        assertTrue("Unexpected D8 warnings on sample classpath corpus:\n" + String.join("\n", warnings), warnings.isEmpty());

        Path debugApk = findSingleApk(projectDir.resolve("app/build/outputs/apk/debug"));
        MethodLabelTable labels = readPackagedLabels(debugApk);
        assertTrue("Expected >10 000 probed methods in sample classpath corpus, got " + labels.getEntries().size(),
                labels.getEntries().size() > 10_000);
        assertTrue("Expected OkHttp methods in sample corpus label table",
                hasLibrary(labels, "com.squareup.okhttp3:okhttp"));
        assertTrue("Expected RxJava methods in sample corpus label table",
                hasLibrary(labels, "io.reactivex.rxjava2:rxjava"));
        assertTrue("Expected Room methods in sample corpus label table",
                hasLibraryPrefix(labels, "androidx.room:room-runtime"));
    }

    @Test
    public void thirdPartySdkSetInstrumentsAndDexesWithoutD8Warnings() throws Exception {
        runThirdPartySdkCorpus(
                "corpus-third-party-sdks",
                TestProjectBuilder.DEFAULT_AGP,
                TestProjectBuilder.DEFAULT_GRADLE);
    }

    @Test
    public void thirdPartySdkSetInstrumentsAndDexesWithoutD8WarningsOnAgp9() throws Exception {
        runThirdPartySdkCorpus("corpus-third-party-sdks-agp9", "9.5.3", "9.6.0");
    }

    private void runThirdPartySdkCorpus(String dirName, String agpVersion, String gradleVersion) throws Exception {
        Path projectDir = newProjectDir(dirName);
        TestProjectBuilder.writeSettings(projectDir, sdkRepo, null, ":app");
        TestProjectBuilder.writeRootBuild(projectDir, agpVersion);
        String manifest = """
                <?xml version="1.0" encoding="utf-8"?>
                <manifest xmlns:android="http://schemas.android.com/apk/res/android">
                    <application android:label="CorpusApp">
                        <meta-data
                            android:name="com.google.android.gms.ads.APPLICATION_ID"
                            android:value="ca-app-pub-3940256099942544~3347511713" />
                        <activity android:name=".MainActivity" android:exported="true">
                            <intent-filter>
                                <action android:name="android.intent.action.MAIN" />
                                <category android:name="android.intent.category.LAUNCHER" />
                            </intent-filter>
                        </activity>
                    </application>
                </manifest>
                """;
        TestProjectBuilder.writeMinimalAppModule(
                projectDir,
                "app",
                """
                android {
                    defaultConfig {
                        minSdk = 25
                        multiDexEnabled = true
                    }
                }
                lionscope {
                    methods {
                        scope("all")
                    }
                }
                dependencies {
                    implementation("org.jetbrains.kotlin:kotlin-stdlib:2.0.21")
                    implementation(platform("com.google.firebase:firebase-bom:34.19.0"))
                    implementation("com.google.firebase:firebase-analytics")
                    implementation("com.google.firebase:firebase-crashlytics")
                    implementation("com.google.android.gms:play-services-ads:23.6.0")
                    implementation("io.sentry:sentry-android:8.67.0")
                    implementation("com.appsflyer:af-android-sdk:6.16.0")
                    implementation("com.braze:android-sdk-ui:35.0.0")
                    implementation("com.contentsquare.android:sdk:1.13.0")
                }
                """,
                manifest,
                null);

        BuildResult result = TestProjectBuilder.gradleRunner(
                        projectDir, gradleVersion, ":app:assembleDebug", "--stacktrace")
                .build();
        assertEquals(TaskOutcome.SUCCESS, result.task(":app:transformDebugClassesWithAsm").getOutcome());
        assertEquals(TaskOutcome.SUCCESS, result.task(":app:assembleDebug").getOutcome());

        List<String> warnings = findD8Warnings(result.getOutput());
        assertTrue(
                "Unexpected D8 warnings on third-party SDK corpus (AGP " + agpVersion + "):\n"
                        + String.join("\n", warnings),
                warnings.isEmpty());

        Path debugApk = findSingleApk(projectDir.resolve("app/build/outputs/apk/debug"));
        CompatDexInspector dex = CompatDexInspector.inspectApk(debugApk);
        Set<String> mainInv = dex.invocationsFrom("com.example.testapp.MainActivity");
        assertTrue("Expected Probe.i in MainActivity", mainInv.contains("io.github.risyadul.lionscope.probe.Probe.i"));

        MethodLabelTable labels = readPackagedLabels(debugApk);
        assertTrue("Expected >50 000 probed methods in third-party SDK corpus, got " + labels.getEntries().size(),
                labels.getEntries().size() > 50_000);
        assertTrue("Expected Firebase Crashlytics methods in corpus labels",
                hasLibraryPrefix(labels, "com.google.firebase:firebase-crashlytics"));
        assertTrue("Expected Play Services Ads methods in corpus labels",
                hasLibraryPrefix(labels, "com.google.android.gms:play-services-ads"));
        assertTrue("Expected Sentry methods in corpus labels",
                hasLibraryPrefix(labels, "io.sentry:sentry"));
        assertTrue("Expected AppsFlyer methods in corpus labels",
                hasLibraryPrefix(labels, "com.appsflyer:af-android-sdk"));
        assertTrue("Expected Braze methods in corpus labels",
                hasLibraryPrefix(labels, "com.braze:android-sdk"));
        assertTrue("Expected Contentsquare methods in corpus labels",
                hasLibraryPrefix(labels, "com.contentsquare.android:"));
    }

    private Path newProjectDir(String name) throws Exception {
        Path dir = tmp.newFolder(name).toPath();
        TestProjectBuilder.writeLocalProperties(dir);
        TestProjectBuilder.writeGradleProperties(dir, "org.gradle.jvmargs=-Xmx3g -Dfile.encoding=UTF-8\n");
        return dir;
    }

    private MethodLabelTable readPackagedLabels(Path apk) throws IOException {
        Path extracted = tmp.newFile("corpus-labels.tsv").toPath();
        try (ZipFile zip = new ZipFile(apk.toFile())) {
            ZipEntry entry = zip.getEntry(ASSET_ENTRY);
            assertNotNull("Missing " + ASSET_ENTRY + " in " + apk, entry);
            try (InputStream in = zip.getInputStream(entry)) {
                Files.write(extracted, in.readAllBytes());
            }
        }
        return MethodLabelTable.readTsv(extracted);
    }

    private static boolean hasLibrary(MethodLabelTable table, String coordinate) {
        return table.getEntries().stream().anyMatch(e -> coordinate.equals(e.getLibrary()));
    }

    private static boolean hasLibraryPrefix(MethodLabelTable table, String prefix) {
        return table.getEntries().stream().anyMatch(e -> e.getLibrary().startsWith(prefix));
    }

    private static List<String> findD8Warnings(String buildOutput) {
        List<String> matches = new ArrayList<>();
        if (buildOutput == null || buildOutput.isEmpty()) {
            return matches;
        }
        for (String line : buildOutput.split("\r?\n")) {
            boolean benign = false;
            for (Pattern p : KNOWN_BENIGN_D8_PATTERNS) {
                if (p.matcher(line).find()) {
                    benign = true;
                    break;
                }
            }
            if (benign) {
                continue;
            }
            for (Pattern p : D8_WARNING_PATTERNS) {
                if (p.matcher(line).find()) {
                    matches.add(line.trim());
                    break;
                }
            }
        }
        return matches;
    }

    private static Path findSingleApk(Path apkDir) throws IOException {
        try (var walk = Files.walk(apkDir)) {
            return walk.filter(p -> Files.isRegularFile(p) && p.getFileName().toString().endsWith(".apk"))
                    .findFirst()
                    .orElseThrow(() -> new IOException("No APK found under " + apkDir));
        }
    }
}
