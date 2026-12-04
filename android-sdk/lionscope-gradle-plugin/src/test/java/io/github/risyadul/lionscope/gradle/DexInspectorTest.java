package io.github.risyadul.lionscope.gradle;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.Paths;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.stream.Stream;
import java.util.zip.ZipEntry;
import java.util.zip.ZipOutputStream;
import javax.tools.JavaCompiler;
import javax.tools.ToolProvider;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

/**
 * Unit tests for {@link DexInspector} using real DEX files compiled with javac and Android build-tools {@code d8}.
 */
public class DexInspectorTest {

    @Rule
    public TemporaryFolder tmp = new TemporaryFolder();

    @Test
    public void cleanNoopReleasePassesEvenWithProbeAndHookStubs() throws Exception {
        Map<String, String> sources = new LinkedHashMap<>();
        sources.put(
                "io/github/risyadul/lionscope/Lionscope.java",
                """
                package io.github.risyadul.lionscope;
                import io.github.risyadul.lionscope.probe.Probe;
                public final class Lionscope {
                    public static void reportFullyDrawn() {
                        // Internal Lionscope calls inside io.github.risyadul.lionscope are allowed.
                        Probe.i();
                    }
                }
                """);
        sources.put(
                "io/github/risyadul/lionscope/probe/Probe.java",
                """
                package io.github.risyadul.lionscope.probe;
                public final class Probe {
                    public static long i() { return 0L; }
                    public static void o(long t, int id) {}
                }
                """);
        sources.put(
                "io/github/risyadul/lionscope/hooks/OkHttpHooks.java",
                """
                package io.github.risyadul.lionscope.hooks;
                public final class OkHttpHooks {
                    public static Object interceptors(Object list) { return list; }
                }
                """);
        sources.put(
                "com/example/app/Main.java",
                """
                package com.example.app;
                import io.github.risyadul.lionscope.Lionscope;
                public final class Main {
                    public void run() {
                        Lionscope.reportFullyDrawn();
                    }
                }
                """);

        Path apk = buildApk("clean.apk", sources);
        List<String> violations = DexInspector.inspectFile(apk);
        assertEquals("Expected no violations, got: " + violations, 0, violations.size());
    }

    @Test
    public void detectsPlantedProbeCallIncludingAfterSwitchAndArrayPayloads() throws Exception {
        Map<String, String> sources = new LinkedHashMap<>();
        sources.put(
                "io/github/risyadul/lionscope/probe/Probe.java",
                """
                package io.github.risyadul.lionscope.probe;
                public final class Probe {
                    public static long i() { return 0L; }
                    public static void o(long t, int id) {}
                }
                """);
        sources.put(
                "com/example/app/Instrumented.java",
                """
                package com.example.app;
                import io.github.risyadul.lionscope.probe.Probe;
                public final class Instrumented {
                    public int work(int x) {
                        int[] data = new int[] {1, 2, 3, 4, 5, 6, 7, 8, 9, 10};
                        int acc = data[x & 3];
                        switch (x) {
                            case 0: acc += 10; break;
                            case 1: acc += 20; break;
                            case 2: acc += 30; break;
                            case 3: acc += 40; break;
                            default: acc += 50; break;
                        }
                        switch (x * 1000) {
                            case 1000: acc += 1; break;
                            case 50000: acc += 2; break;
                            case 900000: acc += 3; break;
                            default: break;
                        }
                        long t = Probe.i();
                        Probe.o(t, 42);
                        return acc;
                    }
                }
                """);

        Path apk = buildApk("planted-probe.apk", sources);
        List<String> violations = DexInspector.inspectFile(apk);
        assertFalse("Expected probe violation", violations.isEmpty());
        assertTrue(
                "Expected violation naming caller and Probe.i, got: " + violations,
                violations.stream().anyMatch(v -> v.contains("com.example.app.Instrumented.work")
                        && v.contains("io.github.risyadul.lionscope.probe.Probe.i")));
    }

    @Test
    public void detectsPlantedHookCallInAab() throws Exception {
        Map<String, String> sources = new LinkedHashMap<>();
        sources.put(
                "io/github/risyadul/lionscope/hooks/UrlHooks.java",
                """
                package io.github.risyadul.lionscope.hooks;
                public final class UrlHooks {
                    public static Object openConnection(Object url) { return url; }
                }
                """);
        sources.put(
                "com/example/app/NetCaller.java",
                """
                package com.example.app;
                import io.github.risyadul.lionscope.hooks.UrlHooks;
                public final class NetCaller {
                    public Object fetch(Object u) {
                        return UrlHooks.openConnection(u);
                    }
                }
                """);

        Path dex = compileToDex(sources);
        Path aab = tmp.newFile("planted-hook.aab").toPath();
        try (ZipOutputStream zos = new ZipOutputStream(Files.newOutputStream(aab))) {
            zos.putNextEntry(new ZipEntry("base/dex/classes.dex"));
            zos.write(Files.readAllBytes(dex));
            zos.closeEntry();
        }

        List<String> violations = DexInspector.inspectFile(aab);
        assertTrue(
                "Expected UrlHooks violation, got: " + violations,
                violations.stream().anyMatch(v -> v.contains("com.example.app.NetCaller.fetch")
                        && v.contains("io.github.risyadul.lionscope.hooks.UrlHooks.openConnection")));
    }

    @Test
    public void detectsPlantedProbeCallInSampleNamespace() throws Exception {
        Map<String, String> sources = new LinkedHashMap<>();
        sources.put(
                "io/github/risyadul/lionscope/probe/Probe.java",
                """
                package io.github.risyadul.lionscope.probe;
                public final class Probe {
                    public static long i() { return 0L; }
                }
                """);
        sources.put(
                "io/github/risyadul/lionscope/sample/SampleActivity.java",
                """
                package io.github.risyadul.lionscope.sample;
                import io.github.risyadul.lionscope.probe.Probe;
                public final class SampleActivity {
                    public void onCreate() {
                        Probe.i();
                    }
                }
                """);

        Path apk = buildApk("sample-planted-probe.apk", sources);
        List<String> violations = DexInspector.inspectFile(apk);
        assertTrue(
                "Expected sample namespace Probe.i violation, got: " + violations,
                violations.stream().anyMatch(v -> v.contains("io.github.risyadul.lionscope.sample.SampleActivity.onCreate")
                        && v.contains("io.github.risyadul.lionscope.probe.Probe.i")));
    }

    @Test
    public void detectsPlantedHookCallInDynamicFeatureModuleOfAab() throws Exception {
        Map<String, String> baseSources = new LinkedHashMap<>();
        baseSources.put(
                "com/example/app/Base.java",
                """
                package com.example.app;
                public final class Base {}
                """);
        Map<String, String> featureSources = new LinkedHashMap<>();
        featureSources.put(
                "io/github/risyadul/lionscope/hooks/UrlHooks.java",
                """
                package io.github.risyadul.lionscope.hooks;
                public final class UrlHooks {
                    public static Object openConnection(Object url) { return url; }
                }
                """);
        featureSources.put(
                "com/example/feature/Checkout.java",
                """
                package com.example.feature;
                import io.github.risyadul.lionscope.hooks.UrlHooks;
                public final class Checkout {
                    public Object pay(Object u) { return UrlHooks.openConnection(u); }
                }
                """);

        Path baseDex = compileToDex(baseSources);
        Path featureDex = compileToDex(featureSources);
        Path aab = tmp.newFile("dynamic-feature.aab").toPath();
        try (ZipOutputStream zos = new ZipOutputStream(Files.newOutputStream(aab))) {
            zos.putNextEntry(new ZipEntry("base/dex/classes.dex"));
            zos.write(Files.readAllBytes(baseDex));
            zos.closeEntry();
            zos.putNextEntry(new ZipEntry("feature_payments/dex/classes.dex"));
            zos.write(Files.readAllBytes(featureDex));
            zos.closeEntry();
        }

        List<String> violations = DexInspector.inspectFile(aab);
        assertTrue(
                "Expected dynamic-feature UrlHooks violation, got: " + violations,
                violations.stream().anyMatch(v -> v.contains("com.example.feature.Checkout.pay")
                        && v.contains("feature_payments/dex/classes.dex")));
    }

    @Test
    public void detectsDebugOnlyRuntimeAndInitializerClasses() throws Exception {
        Map<String, String> sources = new LinkedHashMap<>();
        sources.put(
                "io/github/risyadul/lionscope/LionscopeRuntime.java",
                """
                package io.github.risyadul.lionscope;
                public final class LionscopeRuntime {}
                """);
        sources.put(
                "io/github/risyadul/lionscope/LionscopeInitializer.java",
                """
                package io.github.risyadul.lionscope;
                public final class LionscopeInitializer {}
                """);

        Path dex = compileToDex(sources);
        List<String> violations = DexInspector.inspectFile(dex);
        assertTrue(
                "Expected LionscopeRuntime violation, got: " + violations,
                violations.stream().anyMatch(v -> v.contains("LionscopeRuntime")));
        assertTrue(
                "Expected LionscopeInitializer violation, got: " + violations,
                violations.stream().anyMatch(v -> v.contains("LionscopeInitializer")));
    }

    private Path buildApk(String name, Map<String, String> sources) throws Exception {
        Path dex = compileToDex(sources);
        Path apk = tmp.newFile(name).toPath();
        try (ZipOutputStream zos = new ZipOutputStream(Files.newOutputStream(apk))) {
            zos.putNextEntry(new ZipEntry("classes.dex"));
            zos.write(Files.readAllBytes(dex));
            zos.closeEntry();
        }
        return apk;
    }

    private Path compileToDex(Map<String, String> sources) throws Exception {
        Path srcDir = tmp.newFolder().toPath();
        Path classesDir = tmp.newFolder().toPath();
        Path dexDir = tmp.newFolder().toPath();

        List<String> javaFiles = new ArrayList<>();
        for (Map.Entry<String, String> entry : sources.entrySet()) {
            Path file = srcDir.resolve(entry.getKey());
            Files.createDirectories(file.getParent());
            Files.writeString(file, entry.getValue(), StandardCharsets.UTF_8);
            javaFiles.add(file.toString());
        }

        JavaCompiler compiler = ToolProvider.getSystemJavaCompiler();
        List<String> args = new ArrayList<>();
        args.add("--release");
        args.add("8");
        args.add("-d");
        args.add(classesDir.toString());
        args.addAll(javaFiles);
        ByteArrayOutputStream err = new ByteArrayOutputStream();
        int rc = compiler.run(null, null, err, args.toArray(new String[0]));
        assertEquals("javac failed: " + err.toString(StandardCharsets.UTF_8), 0, rc);

        List<String> classFiles = new ArrayList<>();
        try (Stream<Path> walk = Files.walk(classesDir)) {
            walk.filter(p -> p.toString().endsWith(".class"))
                    .map(Path::toString)
                    .forEach(classFiles::add);
        }

        Path d8 = findD8();
        List<String> d8Cmd = new ArrayList<>();
        d8Cmd.add(d8.toString());
        d8Cmd.add("--min-api");
        d8Cmd.add("23");
        d8Cmd.add("--output");
        d8Cmd.add(dexDir.toString());
        d8Cmd.addAll(classFiles);

        Process process = new ProcessBuilder(d8Cmd).redirectErrorStream(true).start();
        String output;
        try (InputStream in = process.getInputStream()) {
            output = new String(in.readAllBytes(), StandardCharsets.UTF_8);
        }
        int d8Exit = process.waitFor();
        assertEquals("d8 failed: " + output, 0, d8Exit);
        return dexDir.resolve("classes.dex");
    }

    private static Path findD8() throws IOException {
        String sdkDir = System.getProperty("lionscope.androidSdkDir", "");
        if (sdkDir.isEmpty()) {
            sdkDir = System.getenv("ANDROID_HOME");
        }
        if (sdkDir == null || sdkDir.isEmpty()) {
            throw new IllegalStateException("Android SDK directory not found; set ANDROID_HOME or android-sdk/local.properties");
        }
        Path buildTools = Paths.get(sdkDir, "build-tools");
        String d8Name = System.getProperty("os.name", "").startsWith("Windows") ? "d8.bat" : "d8";
        try (Stream<Path> versions = Files.list(buildTools)) {
            return versions.filter(Files::isDirectory)
                    .sorted(Comparator.reverseOrder())
                    .map(dir -> dir.resolve(d8Name))
                    .filter(Files::isRegularFile)
                    .findFirst()
                    .orElseThrow(() -> new IOException("No d8 binary found under " + buildTools));
        }
    }
}
