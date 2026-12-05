package io.github.risyadul.lionscope.gradle.compat;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import java.nio.file.Files;
import java.nio.file.Path;
import java.util.List;
import java.util.Set;
import java.util.regex.Pattern;
import java.util.stream.Collectors;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

/**
 * Fast unit tests for the bytecode-plugin compatibility harness helpers and dummy-credential safety invariants.
 * Runs as part of the default {@code :lionscope-gradle-plugin:test} suite.
 */
public class CompatHarnessUnitTest {

    @Rule
    public TemporaryFolder tmp = new TemporaryFolder();

    @Test
    public void fullMatrixCoversAllSixPluginsAloneAndTogetherInBothOrders() {
        List<CompatScenario> full = CompatScenario.fullMatrix();
        // 6 plugins * 2 apply orders + 1 all-together * 2 apply orders = 14 scenarios.
        assertEquals(14, full.size());

        Set<String> ids = full.stream().map(CompatScenario::id).collect(Collectors.toSet());
        assertEquals("Scenario IDs must be unique", 14, ids.size());

        for (CompatPluginSpec spec : CompatPluginSpec.values()) {
            assertTrue(ids.contains(spec.id() + "-lionscope-first"));
            assertTrue(ids.contains(spec.id() + "-other-first"));
        }
        assertTrue(ids.contains("all-together-lionscope-first"));
        assertTrue(ids.contains("all-together-other-first"));

        List<CompatScenario> smoke = CompatScenario.smokeMatrix();
        assertEquals(2, smoke.size());
        assertTrue(smoke.stream().allMatch(CompatScenario::isCombined));
    }

    @Test
    public void dummyConfigurationsNeverContainRealCredentialsOrRoutableEndpoints() {
        // Must never resemble a Google API key (`AIza...`) or a routable host.
        Pattern googleApiKeyPattern = Pattern.compile("AIza[0-9A-Za-z\\-_]{20,}");
        assertFalse(
                "Dummy google-services.json must not match Google API key pattern",
                googleApiKeyPattern.matcher(CompatPluginSpec.DUMMY_GOOGLE_SERVICES_JSON).find());
        assertTrue(CompatPluginSpec.DUMMY_GOOGLE_SERVICES_JSON.contains("lionscope-dummy-not-a-real-api-key"));
        assertTrue(CompatPluginSpec.DUMMY_GOOGLE_SERVICES_JSON.contains("lionscope-compat-dummy"));

        assertTrue(
                "Dummy Sentry DSN must use RFC 2606 .invalid host",
                CompatPluginSpec.DUMMY_SENTRY_DSN.contains("@example.invalid/"));

        CompatVersions versions = CompatVersions.load();
        String sentryConfig = CompatPluginSpec.SENTRY.extensionConfigBlock(versions);
        assertTrue(sentryConfig.contains("autoUploadProguardMapping.set(false)"));
        assertTrue(sentryConfig.contains("autoUploadNativeSymbols.set(false)"));
        assertTrue(sentryConfig.contains("telemetry.set(false)"));

        String newRelicConfig = CompatPluginSpec.NEW_RELIC.extensionConfigBlock(versions);
        assertTrue(newRelicConfig.contains("uploadMapsForVariant(\"\")"));
    }

    @Test
    public void detectsD8WarningsAndForbiddenUploadTasks() {
        String cleanOutput = "> Task :app:dexBuilderDebug\n"
                + "WARNING: D8: Unexpected error during rewriting of Kotlin metadata for class 'kotlinx.parcelize.Parcelize':\n"
                + "WARNING: D8: An error occurred when parsing kotlin metadata. This normally happens when using a newer version of kotlin\n"
                + "> Task :app:assembleDebug\nBUILD SUCCESSFUL\n";
        assertTrue(CompatHarness.findD8Warnings(cleanOutput).isEmpty());

        String badOutput = "Warning in com/example/Foo.class:\n"
                + "Invalid stack map table\n"
                + "D8: Warning: missing type\n"
                + "WARNING: D8: Unexpected error during rewriting of Kotlin metadata for class 'com.example.App':\n";
        List<String> warnings = CompatHarness.findD8Warnings(badOutput);
        assertEquals(4, warnings.size());

        CompatScenario scenario = CompatScenario.forSinglePlugin(CompatPluginSpec.SENTRY, ApplyOrder.LIONSCOPE_FIRST);
        CompatHarness.assertNoUploadTasksExecuted(scenario, List.of(":app:compileDebugKotlin", ":app:assembleDebug"));

        boolean threw = false;
        try {
            CompatHarness.assertNoUploadTasksExecuted(
                    scenario, List.of(":app:assembleDebug", ":app:uploadSentryProguardMappingsDebug"));
        } catch (AssertionError expected) {
            threw = true;
            assertTrue(expected.getMessage().contains("uploadSentryProguardMappingsDebug"));
        }
        assertTrue("Expected AssertionError when upload task executed", threw);
    }

    @Test
    public void publishesOrderProbePluginWithMarkerAndNormalizesDecoratedNames() throws Exception {
        Path repo = tmp.newFolder("probe-repo").toPath();
        CompatVisitorRecorder.publishOrderProbePlugin(repo);

        Path jar = repo.resolve("io/github/risyadul/lionscope/compat/order-probe-plugin/1.0.0/order-probe-plugin-1.0.0.jar");
        Path markerPom = repo.resolve(
                "io/github/risyadul/lionscope/compat/orderprobe/"
                        + "io.github.risyadul.lionscope.compat.orderprobe.gradle.plugin/1.0.0/"
                        + "io.github.risyadul.lionscope.compat.orderprobe.gradle.plugin-1.0.0.pom");
        assertTrue("Expected order probe plugin JAR", Files.isRegularFile(jar));
        assertTrue("Expected order probe plugin marker POM", Files.isRegularFile(markerPom));

        assertEquals(
                "com.example.MyVisitorFactory",
                LionscopeCompatOrderProbePlugin.normalizeFactoryClassName("com.example.MyVisitorFactory_Decorated"));
        assertEquals(
                "com.example.MyVisitorFactory",
                LionscopeCompatOrderProbePlugin.normalizeFactoryClassName("com.example.MyVisitorFactory"));
    }

    @Test
    public void visitorOrderCheckFailsWhenExpectedThirdPartyVisitorIsMissing() {
        CompatScenario sentry = CompatScenario.forSinglePlugin(CompatPluginSpec.SENTRY, ApplyOrder.LIONSCOPE_FIRST);
        boolean threw = false;
        try {
            CompatHarness.assertVisitorOrderMatchesApplyOrder(
                    sentry,
                    List.of(LionscopeOrderProbeVisitorFactory.class.getName()),
                    0,
                    List.of(),
                    List.of(":app:transformDebugClassesWithAsm"));
        } catch (AssertionError expected) {
            threw = true;
            assertTrue(expected.getMessage().contains("io.sentry"));
        }
        assertTrue("Expected AssertionError when expected ASM visitor is missing", threw);
    }

    @Test
    public void postAsmPipelineCheckEnforcesNewRelicAndJacocoOrder() {
        CompatScenario all = CompatScenario.smokeMatrix().get(0);
        CompatHarness.assertPostAsmPipelineOrder(
                all,
                List.of("CALL com/example/testapp/CompatNetworkFixtures.openUrlConnection -> java/net/URL.openConnection()Ljava/net/URLConnection;"),
                List.of(
                        ":app:transformDebugClassesWithAsm",
                        ":app:newrelicTransformClassesForDebug",
                        ":app:jacocoDebug"));

        boolean threwOrder = false;
        try {
            CompatHarness.assertPostAsmPipelineOrder(
                    all,
                    List.of(),
                    List.of(
                            ":app:transformDebugClassesWithAsm",
                            ":app:jacocoDebug",
                            ":app:newrelicTransformClassesForDebug"));
        } catch (AssertionError expected) {
            threwOrder = true;
            assertTrue(expected.getMessage().contains("jacocoDebug"));
        }
        assertTrue("Expected AssertionError when jacocoDebug precedes newrelicTransformClassesForDebug", threwOrder);

        boolean threwObs = false;
        try {
            CompatHarness.assertPostAsmPipelineOrder(
                    all,
                    List.of("CALL com/example/testapp/CompatNetworkFixtures.openUrlConnection -> com/newrelic/agent/android/instrumentation/URLConnectionInstrumentation.openConnection"),
                    List.of(
                            ":app:transformDebugClassesWithAsm",
                            ":app:newrelicTransformClassesForDebug",
                            ":app:jacocoDebug"));
        } catch (AssertionError expected) {
            threwObs = true;
            assertTrue(expected.getMessage().contains("New Relic"));
        }
        assertTrue("Expected AssertionError when probe sees New Relic bytecode inside ASM pass", threwObs);
    }

    @Test
    public void compatVersionsStayAlignedWithVersionCatalogAndGradleWrapper() throws Exception {
        CompatVersions compat = CompatVersions.load();
        Path gradleDir = Path.of(System.getProperty("lionscope.compatVersionsFile", "../gradle/compat-versions.properties"))
                .toAbsolutePath()
                .getParent();
        String toml = Files.readString(gradleDir.resolve("libs.versions.toml"));
        String wrapper = Files.readString(gradleDir.resolve("wrapper/gradle-wrapper.properties"));

        assertTrue("agp mismatch vs libs.versions.toml", toml.contains("agp = \"" + compat.agp() + "\""));
        assertTrue("kotlin mismatch vs libs.versions.toml", toml.contains("kotlin = \"" + compat.kotlin() + "\""));
        assertTrue(
                "kotlinStdlibApp mismatch vs libs.versions.toml",
                toml.contains("kotlinStdlibApp = \"" + compat.kotlinStdlibApp() + "\""));
        assertTrue("ksp mismatch vs libs.versions.toml", toml.contains("ksp = \"" + compat.ksp() + "\""));
        assertTrue("appcompat mismatch vs libs.versions.toml", toml.contains("appcompat = \"" + compat.appcompat() + "\""));
        assertTrue("fragment mismatch vs libs.versions.toml", toml.contains("fragment = \"" + compat.fragment() + "\""));
        assertTrue("okhttp mismatch vs libs.versions.toml", toml.contains("okhttp = \"" + compat.okhttp() + "\""));
        assertTrue(
                "gradle mismatch vs gradle-wrapper.properties",
                wrapper.contains("gradle-" + compat.gradle() + "-bin.zip"));
    }
}
