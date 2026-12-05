package io.github.risyadul.lionscope.gradle;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotEquals;
import static org.junit.Assert.assertTrue;

import io.github.risyadul.lionscope.gradle.probes.ProbeClassVisitor;
import io.github.risyadul.lionscope.gradle.probes.ProbeClock;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.zip.ZipEntry;
import java.util.zip.ZipOutputStream;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

/**
 * Unit tests for {@link MethodIdHash}, {@link MethodLabelCollector}, {@link MethodLabelTable},
 * and {@link ManifestInspector#resolveMainProcessName(Path, String)}.
 */
public class MethodLabelTableTest {

    @Rule
    public TemporaryFolder tmp = new TemporaryFolder();

    @Test
    public void collectsConcreteMethodsExcludesLionscopeOwnSdkAndRoundTripsTsv() throws Exception {
        String appSource = """
                package com.example.app;
                public abstract class SampleService {
                    public abstract void skippedAbstract();
                    public native void skippedNative();
                    public String greet(int count) { return "hi:" + count; }
                }
                """;
        String libSource = """
                package okhttp3;
                public class FakeOkHttp {
                    public void execute() {}
                }
                """;
        String ownSdkSource = """
                package io.github.risyadul.lionscope.probe;
                public class Probe {
                    public static long i() { return 0L; }
                }
                """;

        Map<String, byte[]> compiled = BytecodeGoldenHarness.compileJava8(Map.of(
                "com/example/app/SampleService.java", appSource,
                "okhttp3/FakeOkHttp.java", libSource,
                "io/github/risyadul/lionscope/probe/Probe.java", ownSdkSource));

        Path classesDir = tmp.newFolder("classes").toPath();
        Path appFile = classesDir.resolve("com/example/app/SampleService.class");
        Files.createDirectories(appFile.getParent());
        Files.write(appFile, compiled.get("com/example/app/SampleService"));

        Path libJar = tmp.newFile("deps.jar").toPath();
        try (ZipOutputStream zos = new ZipOutputStream(Files.newOutputStream(libJar))) {
            zos.putNextEntry(new ZipEntry("okhttp3/FakeOkHttp.class"));
            zos.write(compiled.get("okhttp3/FakeOkHttp"));
            zos.closeEntry();
            zos.putNextEntry(new ZipEntry("io/github/risyadul/lionscope/probe/Probe.class"));
            zos.write(compiled.get("io/github/risyadul/lionscope/probe/Probe"));
            zos.closeEntry();
        }

        LibraryTable libs = new LibraryTable(
                Map.of("com.squareup.okhttp3:okhttp", new LibraryInfo("com.squareup.okhttp3", "okhttp", "4.12.0")),
                Map.of("okhttp3", "com.squareup.okhttp3:okhttp"));

        MethodLabelTable table = MethodLabelCollector.collect(
                List.of(libJar.toFile()), List.of(classesDir.toFile()), libs, MethodLabelFilter.ALL_CONCRETE);

        int greetId = MethodIdHash.computeId("com/example/app/SampleService", "greet", "(I)Ljava/lang/String;");
        int execId = MethodIdHash.computeId("okhttp3/FakeOkHttp", "execute", "()V");
        assertNotEquals(0, greetId);
        assertNotEquals(0, execId);

        assertEquals(1, table.lookup(greetId).size());
        assertEquals("com.example.app.SampleService.greet(I)Ljava/lang/String;", table.lookup(greetId).get(0).getLabel());
        assertEquals("", table.lookup(greetId).get(0).getLibrary());

        assertEquals(1, table.lookup(execId).size());
        assertEquals("okhttp3.FakeOkHttp.execute()V", table.lookup(execId).get(0).getLabel());
        assertEquals("com.squareup.okhttp3:okhttp", table.lookup(execId).get(0).getLibrary());

        // Abstract, native, and Lionscope's own SDK methods must be absent.
        for (MethodLabelEntry entry : table.getEntries()) {
            assertFalse("Abstract method leaked: " + entry, entry.getLabel().contains("skippedAbstract"));
            assertFalse("Native method leaked: " + entry, entry.getLabel().contains("skippedNative"));
            assertFalse("Own SDK method leaked: " + entry, entry.getLabel().startsWith("io.github.risyadul.lionscope.probe."));
        }

        // TSV round-trip preserves exact entries.
        Path tsv = tmp.newFile("method-labels.tsv").toPath();
        table.writeTsv(tsv);
        MethodLabelTable reread = MethodLabelTable.readTsv(tsv);
        assertEquals(table.getEntries(), reread.getEntries());
        assertEquals(0, reread.getCollisionCount());
    }

    @Test
    public void collectProbedMatchesExactlyMethodsWithProbeExitCalls() throws Exception {
        String probeSource = """
                package io.github.risyadul.lionscope.probe;
                public final class Probe {
                    public static long i() { return 0L; }
                    public static void o(long t, int id) {}
                    public static long ci() { return 0L; }
                    public static void co(long t, int id) {}
                }
                """;
        String appSource = """
                package com.example.app;
                public class MixedClass {
                    public int trivial() { return 1; }
                    public int probed(int x) { return Math.abs(x); }
                }
                """;
        String libSource = """
                package okhttp3;
                public class LibClient {
                    public long call() { return System.nanoTime(); }
                }
                """;

        Map<String, byte[]> compiled = BytecodeGoldenHarness.compileJava8(Map.of(
                "io/github/risyadul/lionscope/probe/Probe.java", probeSource,
                "com/example/app/MixedClass.java", appSource,
                "okhttp3/LibClient.java", libSource));

        byte[] appProbed = BytecodeGoldenHarness.transformAndVerify(
                compiled.get("com/example/app/MixedClass"),
                cv -> new ProbeClassVisitor(org.objectweb.asm.Opcodes.ASM9, cv, ProbeClock.PRECISE, 12, 8000, true),
                compiled);
        byte[] libProbed = BytecodeGoldenHarness.transformAndVerify(
                compiled.get("okhttp3/LibClient"),
                cv -> new ProbeClassVisitor(org.objectweb.asm.Opcodes.ASM9, cv, ProbeClock.COARSE, 12, 8000, true),
                compiled);

        Path dir = tmp.newFolder("probed-classes").toPath();
        Path appFile = dir.resolve("com/example/app/MixedClass.class");
        Files.createDirectories(appFile.getParent());
        Files.write(appFile, appProbed);

        Path jar = tmp.newFile("probed-lib.jar").toPath();
        try (ZipOutputStream zos = new ZipOutputStream(Files.newOutputStream(jar))) {
            zos.putNextEntry(new ZipEntry("okhttp3/LibClient.class"));
            zos.write(libProbed);
            zos.closeEntry();
            zos.putNextEntry(new ZipEntry("io/github/risyadul/lionscope/probe/Probe.class"));
            zos.write(compiled.get("io/github/risyadul/lionscope/probe/Probe"));
            zos.closeEntry();
        }

        LibraryTable libs = new LibraryTable(
                Map.of("com.squareup.okhttp3:okhttp", new LibraryInfo("com.squareup.okhttp3", "okhttp", "4.12.0")),
                Map.of("okhttp3", "com.squareup.okhttp3:okhttp"));

        MethodLabelTable probed = MethodLabelCollector.collectProbed(List.of(jar.toFile()), List.of(dir.toFile()), libs);

        int trivialId = MethodIdHash.computeId("com/example/app/MixedClass", "trivial", "()I");
        int probedId = MethodIdHash.computeId("com/example/app/MixedClass", "probed", "(I)I");
        int libCallId = MethodIdHash.computeId("okhttp3/LibClient", "call", "()J");

        assertTrue("Trivial unprobed method must be absent from probed label table", probed.lookup(trivialId).isEmpty());
        assertEquals(1, probed.lookup(probedId).size());
        assertEquals("", probed.lookup(probedId).get(0).getLibrary());
        assertEquals(1, probed.lookup(libCallId).size());
        assertEquals("com.squareup.okhttp3:okhttp", probed.lookup(libCallId).get(0).getLibrary());
    }

    @Test
    public void tracksHashCollisionsDeterministically() {
        MethodLabelTable table = new MethodLabelTable(List.of(
                new MethodLabelEntry(42, "com.example.B.run()V", "com.example:b"),
                new MethodLabelEntry(42, "com.example.A.run()V", "com.example:a")));
        assertEquals(1, table.getCollisionCount());
        assertEquals(2, table.lookup(42).size());
        assertEquals("com.example.A.run()V", table.lookup(42).get(0).getLabel());
        assertEquals("com.example.B.run()V", table.lookup(42).get(1).getLabel());
    }

    @Test
    public void resolvesMainProcessNameFromMergedManifest() throws Exception {
        Path defaultManifest = tmp.newFile("default-manifest.xml").toPath();
        Files.writeString(
                defaultManifest,
                """
                <?xml version="1.0" encoding="utf-8"?>
                <manifest xmlns:android="http://schemas.android.com/apk/res/android"
                    package="com.example.shop">
                    <application android:label="Shop" />
                </manifest>
                """,
                StandardCharsets.UTF_8);
        assertEquals("com.example.shop", ManifestInspector.resolveMainProcessName(defaultManifest, "fallback.id"));

        Path colonManifest = tmp.newFile("colon-manifest.xml").toPath();
        Files.writeString(
                colonManifest,
                """
                <?xml version="1.0" encoding="utf-8"?>
                <manifest xmlns:android="http://schemas.android.com/apk/res/android"
                    package="com.example.shop">
                    <application android:label="Shop" android:process=":mainproc" />
                </manifest>
                """,
                StandardCharsets.UTF_8);
        assertEquals(
                "com.example.shop:mainproc",
                ManifestInspector.resolveMainProcessName(colonManifest, "fallback.id"));

        Path explicitManifest = tmp.newFile("explicit-manifest.xml").toPath();
        Files.writeString(
                explicitManifest,
                """
                <?xml version="1.0" encoding="utf-8"?>
                <manifest xmlns:android="http://schemas.android.com/apk/res/android"
                    package="com.example.shop">
                    <application android:label="Shop" android:process="com.example.shared.process" />
                </manifest>
                """,
                StandardCharsets.UTF_8);
        assertEquals(
                "com.example.shared.process",
                ManifestInspector.resolveMainProcessName(explicitManifest, "fallback.id"));

        // Generated LionscopeBuildInfo compiles cleanly and exposes MAIN_PROCESS_NAME and network exclusions.
        String javaSrc = LionscopeBuildInfoTask.generateJavaSource(
                "com.example.shop:mainproc",
                "com.example.shop",
                "debug",
                "0.14.0",
                Set.of("com.example.analytics.", "com.vendor.ads"),
                Set.of("Telemetry.Example.COM.", "*.metrics.internal"));
        Map<String, byte[]> compiled = BytecodeGoldenHarness.compileJava8(
                Map.of("io/github/risyadul/lionscope/internal/LionscopeBuildInfo.java", javaSrc));
        ClassLoader cl = BytecodeGoldenHarness.loadInMemory(compiled);
        Class<?> infoClass = cl.loadClass(LionscopeBuildInfoTask.GENERATED_CLASS_NAME);
        assertEquals("com.example.shop:mainproc", infoClass.getField("MAIN_PROCESS_NAME").get(null));
        assertEquals("com.example.shop", infoClass.getField("APPLICATION_ID").get(null));
        assertEquals("debug", infoClass.getField("VARIANT_NAME").get(null));
        assertEquals(
                "com.example.analytics\ncom.vendor.ads",
                infoClass.getField("NETWORK_EXCLUDE_PACKAGES").get(null));
        assertEquals(
                "*.metrics.internal\ntelemetry.example.com",
                infoClass.getField("NETWORK_EXCLUDE_HOSTS").get(null));
        assertTrue(javaSrc.contains("MAIN_PROCESS_NAME"));
    }
}
