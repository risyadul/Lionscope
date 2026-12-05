package io.github.risyadul.lionscope.gradle;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import io.github.risyadul.lionscope.gradle.hooks.HookConfig;
import io.github.risyadul.lionscope.gradle.hooks.UrlConnectionHook;
import java.io.InputStream;
import java.net.Proxy;
import java.net.URL;
import java.net.URLConnection;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;
import org.objectweb.asm.Opcodes;

/**
 * Golden-bytecode, switch, exclusion, and APM double-wrap guard tests for {@link UrlConnectionHook}.
 */
public class UrlConnectionHookTest {

    @Rule
    public TemporaryFolder tmp = new TemporaryFolder();

    private static final String URL_HOOKS_STUB = """
            package io.github.risyadul.lionscope.hooks;
            import java.io.IOException;
            import java.io.InputStream;
            import java.net.Proxy;
            import java.net.URL;
            import java.net.URLConnection;
            import java.util.ArrayList;
            import java.util.List;
            public final class UrlHooks {
                public static final List<String> LOG = new ArrayList<String>();
                public static URLConnection openConnection(URL url) throws IOException {
                    LOG.add("openConnection:" + url.getProtocol());
                    return url.openConnection();
                }
                public static URLConnection openConnection(URL url, Proxy proxy) throws IOException {
                    LOG.add("openConnectionProxy:" + url.getProtocol() + ":" + proxy.type());
                    return url.openConnection(proxy);
                }
                public static InputStream openStream(URL url) throws IOException {
                    LOG.add("openStream:" + url.getProtocol());
                    return openConnection(url).getInputStream();
                }
            }
            """;

    @Test
    public void rewritesAllThreeUrlCallSitesMatchesGoldenAndRunsAtRuntime() throws Exception {
        String callerSource = """
                package fixture;
                import java.io.IOException;
                import java.io.InputStream;
                import java.net.Proxy;
                import java.net.URL;
                import java.net.URLConnection;
                public class UrlCaller {
                    public URLConnection openDirect(URL url) throws IOException {
                        return url.openConnection();
                    }
                    public URLConnection openProxied(URL url, Proxy proxy) throws IOException {
                        return url.openConnection(proxy);
                    }
                    public InputStream openStreamDirect(URL url) throws IOException {
                        return url.openStream();
                    }
                }
                """;

        Map<String, byte[]> compiled = BytecodeGoldenHarness.compileJava8(Map.of(
                "io/github/risyadul/lionscope/hooks/UrlHooks.java", URL_HOOKS_STUB,
                "fixture/UrlCaller.java", callerSource));

        UrlConnectionHook hook = new UrlConnectionHook();
        HookConfig config = HookConfig.defaults(LibraryTable.empty());
        byte[] transformed = BytecodeGoldenHarness.transformAndVerify(
                compiled.get("fixture/UrlCaller"),
                cv -> hook.createClassVisitor(Opcodes.ASM9, cv, null, config),
                compiled);

        BytecodeGoldenHarness.assertMatchesGolden("url-connection-hook", transformed);

        // Execute against a local file: URL to prove rewritten bytecode invokes UrlHooks cleanly.
        Path tempFile = tmp.newFile("sample.txt").toPath();
        Files.writeString(tempFile, "hello-hook", StandardCharsets.UTF_8);
        URL fileUrl = tempFile.toUri().toURL();

        Map<String, byte[]> runtime = new LinkedHashMap<>(compiled);
        runtime.put("fixture/UrlCaller", transformed);
        ClassLoader cl = BytecodeGoldenHarness.loadInMemory(runtime);
        Class<?> callerClass = cl.loadClass("fixture.UrlCaller");
        Class<?> hooksClass = cl.loadClass("io.github.risyadul.lionscope.hooks.UrlHooks");
        Object caller = callerClass.getDeclaredConstructor().newInstance();

        URLConnection c1 = (URLConnection) callerClass.getMethod("openDirect", URL.class).invoke(caller, fileUrl);
        try (InputStream in = c1.getInputStream()) {
            assertEquals("hello-hook", new String(in.readAllBytes(), StandardCharsets.UTF_8));
        }

        URLConnection c2 = (URLConnection)
                callerClass.getMethod("openProxied", URL.class, Proxy.class).invoke(caller, fileUrl, Proxy.NO_PROXY);
        try (InputStream in = c2.getInputStream()) {
            assertEquals("hello-hook", new String(in.readAllBytes(), StandardCharsets.UTF_8));
        }

        try (InputStream in = (InputStream)
                callerClass.getMethod("openStreamDirect", URL.class).invoke(caller, fileUrl)) {
            assertEquals("hello-hook", new String(in.readAllBytes(), StandardCharsets.UTF_8));
        }

        @SuppressWarnings("unchecked")
        List<String> log = (List<String>) hooksClass.getField("LOG").get(null);
        assertEquals(
                List.of(
                        "openConnection:file",
                        "openConnectionProxy:file:DIRECT",
                        "openStream:file",
                        "openConnection:file"),
                log);
    }

    @Test
    public void individualSwitchesAndMasterToggleControlEachCallSiteIndependently() throws Exception {
        String callerSource = """
                package fixture;
                import java.io.IOException;
                import java.io.InputStream;
                import java.net.Proxy;
                import java.net.URL;
                import java.net.URLConnection;
                public class SwitchCaller {
                    public URLConnection a(URL url) throws IOException { return url.openConnection(); }
                    public URLConnection b(URL url, Proxy proxy) throws IOException { return url.openConnection(proxy); }
                    public InputStream c(URL url) throws IOException { return url.openStream(); }
                }
                """;
        Map<String, byte[]> compiled = BytecodeGoldenHarness.compileJava8(Map.of(
                "io/github/risyadul/lionscope/hooks/UrlHooks.java", URL_HOOKS_STUB,
                "fixture/SwitchCaller.java", callerSource));

        UrlConnectionHook hook = new UrlConnectionHook();

        // Only openStream enabled.
        HookConfig streamOnly = new HookConfig(
                true, true, false, false, true, Set.of(), Set.of(), true, true, true, true, true, LibraryTable.empty());
        byte[] streamOut = BytecodeGoldenHarness.transformAndVerify(
                compiled.get("fixture/SwitchCaller"),
                cv -> hook.createClassVisitor(Opcodes.ASM9, cv, null, streamOnly),
                compiled);
        String streamDisasm = BytecodeGoldenHarness.disassembleNormalized(streamOut);
        assertTrue(streamDisasm.contains("INVOKEVIRTUAL java/net/URL.openConnection ()Ljava/net/URLConnection;"));
        assertTrue(streamDisasm.contains("INVOKEVIRTUAL java/net/URL.openConnection (Ljava/net/Proxy;)Ljava/net/URLConnection;"));
        assertTrue(streamDisasm.contains("INVOKESTATIC io/github/risyadul/lionscope/hooks/UrlHooks.openStream"));
        assertFalse(streamDisasm.contains("INVOKESTATIC io/github/risyadul/lionscope/hooks/UrlHooks.openConnection"));

        // Master switch off disables all three.
        HookConfig masterOff = new HookConfig(
                true, false, true, true, true, Set.of(), Set.of(), true, true, true, true, true, LibraryTable.empty());
        assertFalse(hook.isEnabled(masterOff));
        assertTrue(UrlConnectionHook.activeRules(masterOff).isEmpty());
    }

    @Test
    public void skipsExcludedPackagesOwnSdkAndKnownApmPackagesWhileRewritingKotlinIo() throws Exception {
        String analyticsSource = """
                package com.example.analytics;
                import java.io.IOException;
                import java.net.URL;
                import java.net.URLConnection;
                public class Tracker {
                    public URLConnection send(URL url) throws IOException { return url.openConnection(); }
                }
                """;
        String siblingSource = """
                package com.example.analytics2;
                import java.io.IOException;
                import java.net.URL;
                import java.net.URLConnection;
                public class SiblingClient {
                    public URLConnection send(URL url) throws IOException { return url.openConnection(); }
                }
                """;
        String kotlinIoSource = """
                package kotlin.io;
                import java.io.IOException;
                import java.io.InputStream;
                import java.net.URL;
                public class FakeTextStreams {
                    public static InputStream read(URL url) throws IOException { return url.openStream(); }
                }
                """;
        String firebasePerfSource = """
                package com.google.firebase.perf.network;
                import java.io.IOException;
                import java.net.URL;
                import java.net.URLConnection;
                public final class FakeFirebasePerfUrlConnection {
                    public static URLConnection open(URL url) throws IOException { return url.openConnection(); }
                }
                """;
        Map<String, byte[]> compiled = BytecodeGoldenHarness.compileJava8(Map.of(
                "io/github/risyadul/lionscope/hooks/UrlHooks.java", URL_HOOKS_STUB,
                "com/example/analytics/Tracker.java", analyticsSource,
                "com/example/analytics2/SiblingClient.java", siblingSource,
                "kotlin/io/FakeTextStreams.java", kotlinIoSource,
                "com/google/firebase/perf/network/FakeFirebasePerfUrlConnection.java", firebasePerfSource));

        UrlConnectionHook hook = new UrlConnectionHook();
        HookConfig config = new HookConfig(
                true,
                true,
                true,
                true,
                true,
                Set.of("com.example.analytics."),
                Set.of(),
                true,
                true,
                true,
                true,
                true,
                LibraryTable.empty());

        // Excluded package stays untouched.
        byte[] analyticsOrig = compiled.get("com/example/analytics/Tracker");
        byte[] analyticsOut = BytecodeGoldenHarness.transformAndVerify(
                analyticsOrig, cv -> hook.createClassVisitor(Opcodes.ASM9, cv, null, config), compiled);
        assertEquals(
                BytecodeGoldenHarness.disassembleNormalized(analyticsOrig),
                BytecodeGoldenHarness.disassembleNormalized(analyticsOut));

        // Sibling package with shared string prefix MUST still be rewritten (dot boundary check).
        byte[] siblingOut = BytecodeGoldenHarness.transformAndVerify(
                compiled.get("com/example/analytics2/SiblingClient"),
                cv -> hook.createClassVisitor(Opcodes.ASM9, cv, null, config),
                compiled);
        assertTrue(BytecodeGoldenHarness.disassembleNormalized(siblingOut)
                .contains("INVOKESTATIC io/github/risyadul/lionscope/hooks/UrlHooks.openConnection"));

        // kotlin.io IS rewritten (so URL.readText() is captured).
        byte[] kotlinOut = BytecodeGoldenHarness.transformAndVerify(
                compiled.get("kotlin/io/FakeTextStreams"),
                cv -> hook.createClassVisitor(Opcodes.ASM9, cv, null, config),
                compiled);
        assertTrue(BytecodeGoldenHarness.disassembleNormalized(kotlinOut)
                .contains("INVOKESTATIC io/github/risyadul/lionscope/hooks/UrlHooks.openStream"));

        // Known APM SDK own class stays untouched.
        byte[] fpOrig = compiled.get("com/google/firebase/perf/network/FakeFirebasePerfUrlConnection");
        byte[] fpOut = BytecodeGoldenHarness.transformAndVerify(
                fpOrig, cv -> hook.createClassVisitor(Opcodes.ASM9, cv, null, config), compiled);
        assertEquals(
                BytecodeGoldenHarness.disassembleNormalized(fpOrig),
                BytecodeGoldenHarness.disassembleNormalized(fpOut));
    }

    @Test
    public void skipsRewritingUrlOpenConnectionWhenAlreadyFollowedByApmPostInstrumentWrapper() throws Exception {
        String firebasePerfStub = """
                package com.google.firebase.perf.network;
                public final class FirebasePerfUrlConnection {
                    public static Object instrument(Object conn) { return conn; }
                }
                """;
        String mixedCaller = """
                package fixture;
                import com.google.firebase.perf.network.FirebasePerfUrlConnection;
                import java.io.IOException;
                import java.net.URL;
                import java.net.URLConnection;
                public class MixedCaller {
                    public URLConnection alreadyInstrumented(URL url) throws IOException {
                        return (URLConnection) FirebasePerfUrlConnection.instrument(url.openConnection());
                    }
                    public URLConnection uninstrumented(URL url) throws IOException {
                        return url.openConnection();
                    }
                }
                """;

        Map<String, byte[]> compiled = BytecodeGoldenHarness.compileJava8(Map.of(
                "io/github/risyadul/lionscope/hooks/UrlHooks.java", URL_HOOKS_STUB,
                "com/google/firebase/perf/network/FirebasePerfUrlConnection.java", firebasePerfStub,
                "fixture/MixedCaller.java", mixedCaller));

        UrlConnectionHook hook = new UrlConnectionHook();
        HookConfig config = HookConfig.defaults(LibraryTable.empty());
        byte[] out = BytecodeGoldenHarness.transformAndVerify(
                compiled.get("fixture/MixedCaller"),
                cv -> hook.createClassVisitor(Opcodes.ASM9, cv, null, config),
                compiled);

        String disasm = BytecodeGoldenHarness.disassembleNormalized(out);
        int idxFirst = disasm.indexOf("alreadyInstrumented(");
        int idxSecond = disasm.indexOf("uninstrumented(");
        assertTrue(idxFirst >= 0 && idxSecond > idxFirst);

        String firstMethod = disasm.substring(idxFirst, idxSecond);
        String secondMethod = disasm.substring(idxSecond);

        // First method keeps raw URL.openConnection() + FirebasePerfUrlConnection.instrument(...) (no double-wrap).
        assertTrue(firstMethod.contains("INVOKEVIRTUAL java/net/URL.openConnection ()Ljava/net/URLConnection;"));
        assertTrue(firstMethod.contains("INVOKESTATIC com/google/firebase/perf/network/FirebasePerfUrlConnection.instrument"));
        assertFalse(firstMethod.contains("INVOKESTATIC io/github/risyadul/lionscope/hooks/UrlHooks.openConnection"));

        // Second method has no APM wrapper and IS rewritten to UrlHooks.openConnection.
        assertTrue(secondMethod.contains("INVOKESTATIC io/github/risyadul/lionscope/hooks/UrlHooks.openConnection"));
        assertFalse(secondMethod.contains("INVOKEVIRTUAL java/net/URL.openConnection"));
    }
}
