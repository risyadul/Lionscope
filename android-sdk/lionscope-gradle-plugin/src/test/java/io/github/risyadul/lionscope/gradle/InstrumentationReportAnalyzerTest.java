package io.github.risyadul.lionscope.gradle;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import java.nio.file.Files;
import java.nio.file.Path;
import java.util.List;
import java.util.Map;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

/**
 * Unit tests for {@link InstrumentationReportAnalyzer}, {@link InstrumentationReport}, and
 * {@link KnownApmWrappers}.
 */
public class InstrumentationReportAnalyzerTest {

    @Rule
    public TemporaryFolder tmp = new TemporaryFolder();

    @Test
    public void countsHookSitesDetectsApmMissedCallSitesAndReportsUnhookedLibraries() throws Exception {
        String urlHooksStub = """
                package io.github.risyadul.lionscope.hooks;
                public final class UrlHooks {
                    public static Object openConnection(Object url) { return url; }
                }
                """;
        String firebasePerfStub = """
                package com.google.firebase.perf.network;
                public final class FirebasePerfUrlConnection {
                    public static Object openConnection(Object url) { return url; }
                    public static Object selfCall(Object url) { return openConnection(url); }
                }
                """;
        String appCaller = """
                package com.example.app;
                import com.google.firebase.perf.network.FirebasePerfUrlConnection;
                import io.github.risyadul.lionscope.hooks.UrlHooks;
                public class NetworkCaller {
                    public Object fetch(Object url) {
                        Object a = UrlHooks.openConnection(url);
                        Object b = UrlHooks.openConnection(a);
                        return FirebasePerfUrlConnection.openConnection(b);
                    }
                }
                """;

        Map<String, byte[]> compiled = BytecodeGoldenHarness.compileJava8(Map.of(
                "io/github/risyadul/lionscope/hooks/UrlHooks.java", urlHooksStub,
                "com/google/firebase/perf/network/FirebasePerfUrlConnection.java", firebasePerfStub,
                "com/example/app/NetworkCaller.java", appCaller));

        Path classesDir = tmp.newFolder("report-classes").toPath();
        for (Map.Entry<String, byte[]> entry : compiled.entrySet()) {
            Path file = classesDir.resolve(entry.getKey() + ".class");
            Files.createDirectories(file.getParent());
            Files.write(file, entry.getValue());
        }

        LibraryTable libs = new LibraryTable(
                Map.of(
                        "com.squareup.okhttp3:okhttp",
                        new LibraryInfo("com.squareup.okhttp3", "okhttp", "3.14.9"),
                        "androidx.room3:room-runtime",
                        new LibraryInfo("androidx.room3", "room-runtime", "3.0.0-alpha01"),
                        "androidx.navigation:navigation-runtime",
                        new LibraryInfo("androidx.navigation", "navigation-runtime", "2.8.0")),
                Map.of(
                        "okhttp3", "com.squareup.okhttp3:okhttp",
                        "androidx.room3", "androidx.room3:room-runtime",
                        "androidx.navigation", "androidx.navigation:navigation-runtime"));

        InstrumentationReportAnalyzer.HookSwitches switches =
                new InstrumentationReportAnalyzer.HookSwitches(true, true, true, false, true, true, true);

        InstrumentationReport report = InstrumentationReportAnalyzer.analyze(
                "debug", "0.14.0", List.of(), List.of(classesDir.toFile()), libs, switches);

        // Hook counts: 2 calls to UrlHooks.openConnection in NetworkCaller (UrlHooks itself excluded).
        assertEquals(2, report.getTotalHookSites());
        assertEquals(1, report.getHookedClassCount());
        assertEquals(Integer.valueOf(2), report.getHookCounts().get("UrlHooks.openConnection"));

        // Missed call sites: 1 call from NetworkCaller to FirebasePerfUrlConnection.openConnection
        // (self-call inside FirebasePerfUrlConnection is ignored!).
        assertEquals(1, report.getMissedCallSites().size());
        InstrumentationReport.MissedCallSite missed = report.getMissedCallSites().get(0);
        assertEquals("com.example.app.NetworkCaller", missed.getCallerClass());
        assertEquals("fetch", missed.getCallerMethod());
        assertEquals("Firebase Performance", missed.getToolName());
        assertEquals(1, missed.getCount());

        // Libraries found but not hooked: OkHttp 3.14.9, Room 3, and disabled Navigation 2.x.
        assertEquals(3, report.getUnhookedLibraries().size());
        String text = report.toText();
        assertTrue(text.contains("UrlHooks.openConnection: 2"));
        assertTrue(text.contains("FirebasePerfUrlConnection.openConnection"));
        assertTrue(text.contains("com.squareup.okhttp3:okhttp:3.14.9"));
        assertTrue(text.contains("OkHttp 3.x"));
        assertTrue(text.contains("androidx.room3:room-runtime:3.0.0-alpha01"));
        assertTrue(text.contains("Room 3"));
        assertTrue(text.contains("androidx.navigation:navigation-runtime:2.8.0"));
        assertTrue(text.contains("autoTrack = false"));

        String json = report.toJson();
        assertTrue(json.contains("\"totalHookSites\": 2"));
        assertTrue(json.contains("\"tool\": \"Firebase Performance\""));
        assertTrue(json.contains("\"coordinate\": \"androidx.room3:room-runtime\""));
    }

    @Test
    public void reportsUnparseableOkHttpVersionAsUnhooked() throws Exception {
        LibraryTable libs = new LibraryTable(
                Map.of(
                        "com.squareup.okhttp3:okhttp",
                        new LibraryInfo("com.squareup.okhttp3", "okhttp", "dev-snapshot")),
                Map.of("okhttp3", "com.squareup.okhttp3:okhttp"));

        InstrumentationReport report = InstrumentationReportAnalyzer.analyze(
                "debug", "0.14.0", List.of(), List.of(), libs, InstrumentationReportAnalyzer.HookSwitches.allEnabled());

        assertEquals(1, report.getUnhookedLibraries().size());
        InstrumentationReport.UnhookedLibrary entry = report.getUnhookedLibraries().get(0);
        assertEquals("com.squareup.okhttp3:okhttp", entry.getCoordinate());
        assertEquals("dev-snapshot", entry.getVersion());
        assertTrue(
                "Expected unparseable version reason, got: " + entry.getReason(),
                entry.getReason().contains("could not be parsed"));
    }

    @Test
    public void reportsUnsupportedAndUnparseableNavigationVersionsAsUnhooked() throws Exception {
        LibraryTable unsupported = new LibraryTable(
                Map.of(
                        "androidx.navigation:navigation-runtime",
                        new LibraryInfo("androidx.navigation", "navigation-runtime", "2.6.0")),
                Map.of("androidx.navigation", "androidx.navigation:navigation-runtime"));
        InstrumentationReport unsupportedReport = InstrumentationReportAnalyzer.analyze(
                "debug",
                "0.14.0",
                List.of(),
                List.of(),
                unsupported,
                InstrumentationReportAnalyzer.HookSwitches.allEnabled());
        assertEquals(1, unsupportedReport.getUnhookedLibraries().size());
        assertTrue(
                "Expected Navigation 2.7+ requirement, got: "
                        + unsupportedReport.getUnhookedLibraries().get(0).getReason(),
                unsupportedReport.getUnhookedLibraries().get(0).getReason().contains("Navigation 2.7+"));

        LibraryTable unsupportedMajor3 = new LibraryTable(
                Map.of(
                        "androidx.navigation:navigation-runtime",
                        new LibraryInfo("androidx.navigation", "navigation-runtime", "3.7.0")),
                Map.of("androidx.navigation", "androidx.navigation:navigation-runtime"));
        InstrumentationReport major3Report = InstrumentationReportAnalyzer.analyze(
                "debug",
                "0.14.0",
                List.of(),
                List.of(),
                unsupportedMajor3,
                InstrumentationReportAnalyzer.HookSwitches.allEnabled());
        assertEquals(1, major3Report.getUnhookedLibraries().size());
        assertTrue(
                "Expected Navigation 3.7.0 to be reported as unhooked, got: "
                        + major3Report.getUnhookedLibraries().get(0).getReason(),
                major3Report.getUnhookedLibraries().get(0).getReason().contains("Navigation 2.7+"));

        LibraryTable unparseable = new LibraryTable(
                Map.of(
                        "androidx.navigation:navigation-runtime-android",
                        new LibraryInfo("androidx.navigation", "navigation-runtime-android", "2.beta")),
                Map.of("androidx.navigation", "androidx.navigation:navigation-runtime-android"));
        InstrumentationReport unparseableReport = InstrumentationReportAnalyzer.analyze(
                "debug",
                "0.14.0",
                List.of(),
                List.of(),
                unparseable,
                InstrumentationReportAnalyzer.HookSwitches.allEnabled());
        assertEquals(1, unparseableReport.getUnhookedLibraries().size());
        assertTrue(
                "Expected unparseable Navigation version reason, got: "
                        + unparseableReport.getUnhookedLibraries().get(0).getReason(),
                unparseableReport.getUnhookedLibraries().get(0).getReason().contains("could not be parsed"));

        // Navigation 2.7+ with autoTrack enabled must NOT be reported as unhooked.
        LibraryTable supported = new LibraryTable(
                Map.of(
                        "androidx.navigation:navigation-runtime-android",
                        new LibraryInfo("androidx.navigation", "navigation-runtime-android", "2.9.0")),
                Map.of("androidx.navigation", "androidx.navigation:navigation-runtime-android"));
        InstrumentationReport supportedReport = InstrumentationReportAnalyzer.analyze(
                "debug",
                "0.14.0",
                List.of(),
                List.of(),
                supported,
                InstrumentationReportAnalyzer.HookSwitches.allEnabled());
        assertTrue(
                "Expected Navigation 2.9.0 to be hooked without unhooked entry, got: "
                        + supportedReport.getUnhookedLibraries(),
                supportedReport.getUnhookedLibraries().isEmpty());
    }

    @Test
    public void summarizesPreciseAndCoarseMethodProbesAndTopPackages() throws Exception {
        String probeStub = """
                package io.github.risyadul.lionscope.probe;
                public final class Probe {
                    public static long i() { return 0L; }
                    public static void o(long start, int id) {}
                    public static long ci() { return 0L; }
                    public static void co(long start, int id) {}
                }
                """;
        String appClass = """
                package com.example.app.ui;
                import io.github.risyadul.lionscope.probe.Probe;
                public class HomeScreen {
                    public void render() {
                        long t = Probe.i();
                        Probe.o(t, 1);
                    }
                    public void bind() {
                        long t = Probe.i();
                        Probe.o(t, 2);
                    }
                }
                """;
        String vendorClass = """
                package com.vendor.analytics.core;
                import io.github.risyadul.lionscope.probe.Probe;
                public class Tracker {
                    public void onCreate() {
                        long t = Probe.i();
                        Probe.o(t, 3);
                    }
                    public void flush() {
                        long t = Probe.ci();
                        Probe.co(t, 4);
                    }
                    public void compact() {
                        long t = Probe.ci();
                        Probe.co(t, 5);
                    }
                }
                """;
        Map<String, byte[]> compiled = BytecodeGoldenHarness.compileJava8(Map.of(
                "io/github/risyadul/lionscope/probe/Probe.java", probeStub,
                "com/example/app/ui/HomeScreen.java", appClass,
                "com/vendor/analytics/core/Tracker.java", vendorClass));

        Path classesDir = tmp.newFolder("probe-report-classes").toPath();
        for (Map.Entry<String, byte[]> entry : compiled.entrySet()) {
            Path file = classesDir.resolve(entry.getKey() + ".class");
            Files.createDirectories(file.getParent());
            Files.write(file, entry.getValue());
        }

        LibraryTable libs = new LibraryTable(
                Map.of("com.vendor:analytics", new LibraryInfo("com.vendor", "analytics", "1.0.0")),
                Map.of("com.vendor.analytics", "com.vendor:analytics"));
        InstrumentationReportAnalyzer.ProbeSummaryConfig probeCfg =
                new InstrumentationReportAnalyzer.ProbeSummaryConfig(MethodScope.EXTENDED, 3L, 20L, 2L);

        InstrumentationReport report = InstrumentationReportAnalyzer.analyze(
                "debug",
                "0.14.0",
                List.of(),
                List.of(classesDir.toFile()),
                libs,
                InstrumentationReportAnalyzer.HookSwitches.allEnabled(),
                probeCfg);

        InstrumentationReport.MethodProbeSummary summary = report.getMethodProbes();
        assertEquals(MethodScope.EXTENDED, summary.getScope());
        assertEquals(3L, summary.getAppThresholdMs());
        assertEquals(20L, summary.getDeepThresholdMs());
        assertEquals(2L, summary.getSemanticThresholdMs());
        assertEquals(2, summary.getProbedClassCount());
        assertEquals(3, summary.getPreciseMethodCount());
        assertEquals(2, summary.getCoarseMethodCount());
        assertEquals(5, summary.getTotalProbedMethodCount());
        assertEquals(2, summary.getTopPackages().size());
        assertEquals("com.vendor.analytics", summary.getTopPackages().get(0).getPackagePrefix());
        assertEquals("com.vendor:analytics", summary.getTopPackages().get(0).getLibrary());
        assertEquals(1, summary.getTopPackages().get(0).getPreciseMethods());
        assertEquals(2, summary.getTopPackages().get(0).getCoarseMethods());
        assertEquals("com.example.app", summary.getTopPackages().get(1).getPackagePrefix());
        assertEquals("", summary.getTopPackages().get(1).getLibrary());
        assertEquals(2, summary.getTopPackages().get(1).getPreciseMethods());

        String text = report.toText();
        assertTrue(text.contains("[Method probes]"));
        assertTrue(text.contains("scope: extended"));
        assertTrue(text.contains("thresholdsMs: app=3, deep=20, semantic=2"));
        assertTrue(text.contains("com.vendor.analytics: 3 (precise=1, coarse=2) [com.vendor:analytics]"));

        String json = report.toJson();
        assertTrue(json.contains("\"methodProbes\": {"));
        assertTrue(json.contains("\"enabled\": true"));
        assertTrue(json.contains("\"scope\": \"extended\""));
        assertTrue(json.contains("\"preciseMethods\": 3"));
        assertTrue(json.contains("\"coarseMethods\": 2"));
        assertTrue(json.contains("\"package\": \"com.vendor.analytics\""));
    }

    @Test
    public void reportsMethodScopeOffWhenMethodProbesDisabled() throws Exception {
        InstrumentationReportAnalyzer.ProbeSummaryConfig disabledCfg =
                new InstrumentationReportAnalyzer.ProbeSummaryConfig(false, MethodScope.EXTENDED, 2L, 16L, 1L);

        InstrumentationReport report = InstrumentationReportAnalyzer.analyze(
                "overheadPlain",
                "0.14.0",
                List.of(),
                List.of(),
                LibraryTable.empty(),
                InstrumentationReportAnalyzer.HookSwitches.allEnabled(),
                disabledCfg);

        InstrumentationReport.MethodProbeSummary summary = report.getMethodProbes();
        assertFalse(summary.isEnabled());
        assertEquals("off", summary.scopeName());

        String text = report.toText();
        assertTrue("Expected methodScope=off in text report:\n" + text, text.contains("methodScope=off"));
        assertTrue("Expected scope: off in text report:\n" + text, text.contains("  scope: off"));
        assertFalse("Disabled probes report must not say scope: extended", text.contains("scope: extended"));

        String json = report.toJson();
        assertTrue("Expected enabled: false in JSON report:\n" + json, json.contains("\"enabled\": false"));
        assertTrue("Expected scope: \"off\" in JSON report:\n" + json, json.contains("\"scope\": \"off\""));
    }
}
