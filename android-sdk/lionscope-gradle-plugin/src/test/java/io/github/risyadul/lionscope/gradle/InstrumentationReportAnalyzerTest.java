package io.github.risyadul.lionscope.gradle;

import static org.junit.Assert.assertEquals;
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
}
