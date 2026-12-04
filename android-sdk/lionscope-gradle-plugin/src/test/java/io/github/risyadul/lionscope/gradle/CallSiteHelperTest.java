package io.github.risyadul.lionscope.gradle;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertThrows;

import io.github.risyadul.lionscope.gradle.hooks.CallSiteClassVisitor;
import io.github.risyadul.lionscope.gradle.hooks.CallSiteRule;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import org.junit.Test;
import org.objectweb.asm.Opcodes;

/**
 * Golden-bytecode and runtime execution tests for {@link CallSiteClassVisitor} / {@link CallSiteRule}.
 */
public class CallSiteHelperTest {

    private static final String CALL_SITE_FIXTURES = """
            package fixture;
            import java.util.ArrayList;
            import java.util.List;
            public final class CallSiteHooks {
                public static final List<String> LOG = new ArrayList<String>();
                public static String open(BaseEndpoint target, String path) {
                    LOG.add("hook.open:" + path);
                    return "hooked:" + target.open(path);
                }
                public static String fetch(Fetcher fetcher, int id) {
                    LOG.add("hook.fetch:" + id);
                    return "hooked:" + fetcher.fetch(id);
                }
                public static String helper(String value) {
                    LOG.add("hook.helper:" + value);
                    return "hooked:" + BaseEndpoint.helper(value);
                }
            }
            """;

    private static final String BASE_AND_INTERFACE = """
            package fixture;
            public class BaseEndpoint {
                public String open(String path) {
                    return "base:" + path;
                }
                public static String helper(String value) {
                    return "static:" + value;
                }
            }
            """;

    private static final String FETCHER_INTERFACE = """
            package fixture;
            public interface Fetcher {
                String fetch(int id);
            }
            """;

    @Test
    public void rewritesVirtualInterfaceAndStaticCallsWhilePreservingInvokeSpecialSuper() throws Exception {
        String callerSource = """
                package fixture;
                public class SubEndpoint extends BaseEndpoint implements Fetcher {
                    @Override
                    public String open(String path) {
                        // super.open(...) compiles to INVOKESPECIAL and MUST NOT be rewritten.
                        return "sub(" + super.open(path) + ")";
                    }

                    @Override
                    public String fetch(int id) {
                        return "item-" + id;
                    }

                    public String callAll(BaseEndpoint other, Fetcher fetcher) {
                        String a = other.open("/a");
                        String b = fetcher.fetch(7);
                        String c = BaseEndpoint.helper("hi");
                        return a + "|" + b + "|" + c;
                    }
                }
                """;

        Map<String, byte[]> compiled = BytecodeGoldenHarness.compileJava8(Map.of(
                "fixture/CallSiteHooks.java", CALL_SITE_FIXTURES,
                "fixture/BaseEndpoint.java", BASE_AND_INTERFACE,
                "fixture/Fetcher.java", FETCHER_INTERFACE,
                "fixture/SubEndpoint.java", callerSource));

        List<CallSiteRule> rules = List.of(
                CallSiteRule.virtualCall(
                        "fixture/BaseEndpoint",
                        "open",
                        "(Ljava/lang/String;)Ljava/lang/String;",
                        "fixture/CallSiteHooks",
                        "open",
                        "(Lfixture/BaseEndpoint;Ljava/lang/String;)Ljava/lang/String;"),
                CallSiteRule.interfaceCall(
                        "fixture/Fetcher",
                        "fetch",
                        "(I)Ljava/lang/String;",
                        "fixture/CallSiteHooks",
                        "fetch",
                        "(Lfixture/Fetcher;I)Ljava/lang/String;"),
                CallSiteRule.staticCall(
                        "fixture/BaseEndpoint",
                        "helper",
                        "(Ljava/lang/String;)Ljava/lang/String;",
                        "fixture/CallSiteHooks",
                        "helper",
                        "(Ljava/lang/String;)Ljava/lang/String;"));

        byte[] transformed = BytecodeGoldenHarness.transformAndVerify(
                compiled.get("fixture/SubEndpoint"),
                cv -> new CallSiteClassVisitor(Opcodes.ASM9, cv, rules, Set.of()),
                compiled);

        BytecodeGoldenHarness.assertMatchesGolden("call-site-rewrite-and-super", transformed);

        Map<String, byte[]> runtimeClasses = new LinkedHashMap<>(compiled);
        runtimeClasses.put("fixture/SubEndpoint", transformed);
        ClassLoader cl = BytecodeGoldenHarness.loadInMemory(runtimeClasses);
        Class<?> subClass = cl.loadClass("fixture.SubEndpoint");
        Class<?> baseClass = cl.loadClass("fixture.BaseEndpoint");
        Class<?> fetcherClass = cl.loadClass("fixture.Fetcher");
        Class<?> hooksClass = cl.loadClass("fixture.CallSiteHooks");

        Object sub = subClass.getDeclaredConstructor().newInstance();
        Object base = baseClass.getDeclaredConstructor().newInstance();

        // Calling sub.open(...) calls super.open(...) via INVOKESPECIAL -> no recursion, no hook log!
        assertEquals("sub(base:/direct)", subClass.getMethod("open", String.class).invoke(sub, "/direct"));

        // Calling callAll(...) triggers all three rewritten call sites cleanly.
        String result = (String)
                subClass.getMethod("callAll", baseClass, fetcherClass).invoke(sub, base, sub);
        assertEquals("hooked:base:/a|hooked:item-7|hooked:static:hi", result);

        @SuppressWarnings("unchecked")
        List<String> log = (List<String>) hooksClass.getField("LOG").get(null);
        assertEquals(List.of("hook.open:/a", "hook.fetch:7", "hook.helper:hi"), log);
    }

    @Test
    public void excludedPackagesAndLionscopeOwnPackagesAreUntouched() throws Exception {
        String excludedCaller = """
                package com.excluded.analytics;
                import fixture.BaseEndpoint;
                public class AnalyticsClient {
                    public String send(BaseEndpoint endpoint) {
                        return endpoint.open("/ping");
                    }
                }
                """;
        String ownSdkCaller = """
                package io.github.risyadul.lionscope;
                import fixture.BaseEndpoint;
                public class InternalClient {
                    public String send(BaseEndpoint endpoint) {
                        return endpoint.open("/sdk");
                    }
                }
                """;
        Map<String, byte[]> compiled = BytecodeGoldenHarness.compileJava8(Map.of(
                "fixture/CallSiteHooks.java", CALL_SITE_FIXTURES,
                "fixture/BaseEndpoint.java", BASE_AND_INTERFACE,
                "fixture/Fetcher.java", FETCHER_INTERFACE,
                "com/excluded/analytics/AnalyticsClient.java", excludedCaller,
                "io/github/risyadul/lionscope/InternalClient.java", ownSdkCaller));

        CallSiteRule rule = CallSiteRule.virtualCall(
                "fixture/BaseEndpoint",
                "open",
                "(Ljava/lang/String;)Ljava/lang/String;",
                "fixture/CallSiteHooks",
                "open",
                "(Lfixture/BaseEndpoint;Ljava/lang/String;)Ljava/lang/String;");

        byte[] excludedOrig = compiled.get("com/excluded/analytics/AnalyticsClient");
        byte[] excludedOut = BytecodeGoldenHarness.transformAndVerify(
                excludedOrig,
                cv -> new CallSiteClassVisitor(
                        Opcodes.ASM9, cv, List.of(rule), Set.of("com.excluded.analytics")),
                compiled);
        assertEquals(
                BytecodeGoldenHarness.disassembleNormalized(excludedOrig),
                BytecodeGoldenHarness.disassembleNormalized(excludedOut));

        byte[] ownOrig = compiled.get("io/github/risyadul/lionscope/InternalClient");
        byte[] ownOut = BytecodeGoldenHarness.transformAndVerify(
                ownOrig,
                cv -> new CallSiteClassVisitor(Opcodes.ASM9, cv, List.of(rule), Set.of()),
                compiled);
        assertEquals(
                BytecodeGoldenHarness.disassembleNormalized(ownOrig),
                BytecodeGoldenHarness.disassembleNormalized(ownOut));
    }

    @Test
    public void mismatchedHookDescriptorsFailFast() {
        assertThrows(
                IllegalArgumentException.class,
                () -> CallSiteRule.virtualCall(
                        "java/net/URL",
                        "openConnection",
                        "()Ljava/net/URLConnection;",
                        "io/github/risyadul/lionscope/hooks/UrlHooks",
                        "openConnection",
                        "()Ljava/net/URLConnection;"));
        assertThrows(
                IllegalArgumentException.class,
                () -> CallSiteRule.staticCall(
                        "fixture/Base",
                        "helper",
                        "(Ljava/lang/String;)Ljava/lang/String;",
                        "fixture/Hooks",
                        "helper",
                        "(Ljava/lang/Object;Ljava/lang/String;)Ljava/lang/String;"));
    }
}
