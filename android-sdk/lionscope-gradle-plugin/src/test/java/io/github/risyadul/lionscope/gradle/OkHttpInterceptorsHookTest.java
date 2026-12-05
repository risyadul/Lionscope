package io.github.risyadul.lionscope.gradle;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import com.android.build.api.instrumentation.ClassContext;
import com.android.build.api.instrumentation.ClassData;
import io.github.risyadul.lionscope.gradle.hooks.HookConfig;
import io.github.risyadul.lionscope.gradle.hooks.HookRegistry;
import io.github.risyadul.lionscope.gradle.hooks.OkHttpInterceptorsHook;
import java.lang.reflect.Method;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import org.junit.Test;
import org.objectweb.asm.Opcodes;

/**
 * Golden-bytecode, runtime execution, and version-gate unit tests for {@link OkHttpInterceptorsHook}
 * (ADR 0005, issue #77).
 */
public class OkHttpInterceptorsHookTest {

    private static final String FAKE_OKHTTP_HOOKS_SOURCE = """
            package io.github.risyadul.lionscope.hooks;

            import java.util.ArrayList;
            import java.util.Collections;
            import java.util.List;

            public final class OkHttpHooks {
                public static final List<String> CALLS = new ArrayList<String>();

                private OkHttpHooks() {}

                @SuppressWarnings("unchecked")
                public static <T> List<T> interceptors(Object client, List<T> interceptors) {
                    CALLS.add(client.getClass().getName() + ":" + interceptors.size());
                    List<T> out = new ArrayList<T>(interceptors.size() + 1);
                    for (T item : interceptors) {
                        if (!"lionscope-auto".equals(item)) {
                            out.add(item);
                        }
                    }
                    out.add((T) "lionscope-auto");
                    return Collections.unmodifiableList(out);
                }
            }
            """;

    private static final String FAKE_OKHTTP_CLIENT_SOURCE = """
            package okhttp3;

            import java.util.ArrayList;
            import java.util.Collections;
            import java.util.List;

            public class OkHttpClient {
                private final List<Object> interceptors;
                private final List<Object> networkInterceptors;

                public OkHttpClient(List<Object> interceptors, List<Object> networkInterceptors) {
                    this.interceptors = Collections.unmodifiableList(new ArrayList<Object>(interceptors));
                    this.networkInterceptors = Collections.unmodifiableList(new ArrayList<Object>(networkInterceptors));
                }

                public final List<Object> interceptors() {
                    return this.interceptors;
                }

                public final List<Object> networkInterceptors() {
                    return this.networkInterceptors;
                }

                public OkHttpClient derivedWith(Object extra) {
                    List<Object> copied = new ArrayList<Object>(this.interceptors());
                    copied.add(extra);
                    return new OkHttpClient(copied, this.networkInterceptors);
                }
            }
            """;

    @Test
    public void transformsOkHttpClientInterceptorsMatchingGoldenAndExecutesAtRuntime() throws Exception {
        Map<String, byte[]> compiled = BytecodeGoldenHarness.compileJava8(Map.of(
                "io/github/risyadul/lionscope/hooks/OkHttpHooks.java", FAKE_OKHTTP_HOOKS_SOURCE,
                "okhttp3/OkHttpClient.java", FAKE_OKHTTP_CLIENT_SOURCE));

        OkHttpInterceptorsHook hook = new OkHttpInterceptorsHook();
        LibraryTable table = okhttpTable("okhttp", "4.12.0");
        HookConfig config = HookConfig.defaults(table);
        ClassContext ctx = classContext("okhttp3.OkHttpClient");

        byte[] transformed = BytecodeGoldenHarness.transformAndVerify(
                compiled.get("okhttp3/OkHttpClient"),
                cv -> hook.createClassVisitor(Opcodes.ASM9, cv, ctx, config),
                compiled);

        BytecodeGoldenHarness.assertMatchesGolden("okhttp-interceptors-hook", transformed);

        Map<String, byte[]> runtime = new LinkedHashMap<>(compiled);
        runtime.put("okhttp3/OkHttpClient", transformed);
        ClassLoader cl = BytecodeGoldenHarness.loadInMemory(runtime);

        Class<?> clientClass = cl.loadClass("okhttp3.OkHttpClient");
        Class<?> hooksClass = cl.loadClass("io.github.risyadul.lionscope.hooks.OkHttpHooks");
        Object base = clientClass
                .getConstructor(List.class, List.class)
                .newInstance(List.of("auth"), List.of("net-log"));

        Method interceptors = clientClass.getMethod("interceptors");
        Method networkInterceptors = clientClass.getMethod("networkInterceptors");
        Method derivedWith = clientClass.getMethod("derivedWith", Object.class);

        assertEquals(List.of("auth", "lionscope-auto"), interceptors.invoke(base));
        assertEquals(List.of("net-log"), networkInterceptors.invoke(base));

        // Simulate newBuilder() copying via this.interceptors() then adding "retry":
        // derived.interceptors() must strip the copied auto entry and re-append last.
        Object derived = derivedWith.invoke(base, "retry");
        assertEquals(List.of("auth", "retry", "lionscope-auto"), interceptors.invoke(derived));

        @SuppressWarnings("unchecked")
        List<String> calls = (List<String>) hooksClass.getField("CALLS").get(null);
        assertEquals(
                List.of("okhttp3.OkHttpClient:1", "okhttp3.OkHttpClient:1", "okhttp3.OkHttpClient:3"),
                calls);
    }

    @Test
    public void versionGateAndDslSwitchControlHookActivationAcrossOkHttp34And5() {
        OkHttpInterceptorsHook hook = new OkHttpInterceptorsHook();

        assertTrue(hook.isEnabled(HookConfig.defaults(okhttpTable("okhttp", "4.12.0"))));
        assertTrue(hook.isEnabled(HookConfig.defaults(okhttpTable("okhttp", "5.4.0"))));
        assertTrue(hook.isEnabled(HookConfig.defaults(okhttpTable("okhttp-jvm", "5.4.0"))));
        assertTrue(hook.isEnabled(HookConfig.defaults(okhttpTable("okhttp-android", "5.1.0"))));

        // OkHttp 3.x and unknown/absent versions must stay disabled.
        assertFalse(hook.isEnabled(HookConfig.defaults(okhttpTable("okhttp", "3.14.9"))));
        assertFalse(hook.isEnabled(HookConfig.defaults(okhttpTable("okhttp", "3.12.1"))));
        assertFalse(hook.isEnabled(HookConfig.defaults(okhttpTable("okhttp", "SNAPSHOT"))));
        assertFalse(hook.isEnabled(HookConfig.defaults(LibraryTable.empty())));

        // DSL switch lionscope.network.okhttp = false disables the hook even on OkHttp 4+.
        HookConfig disabledByDsl = new HookConfig(
                false,
                true,
                true,
                true,
                true,
                Set.of(),
                Set.of(),
                true,
                true,
                true,
                true,
                true,
                okhttpTable("okhttp", "4.12.0"));
        assertFalse(hook.isEnabled(disabledByDsl));

        // Class matching targets okhttp3.OkHttpClient only.
        HookConfig enabledConfig = HookConfig.defaults(okhttpTable("okhttp", "4.12.0"));
        assertTrue(hook.matchesClass(classData("okhttp3.OkHttpClient"), enabledConfig));
        assertFalse(hook.matchesClass(classData("okhttp3.OkHttpClient$Builder"), enabledConfig));
        assertFalse(hook.matchesClass(classData("com.example.testapp.MainActivity"), enabledConfig));

        // Registered in HookRegistry.defaultRegistry().
        assertTrue(HookRegistry.defaultRegistry().getHooks().stream()
                .anyMatch(h -> OkHttpInterceptorsHook.ID.equals(h.id())));
    }

    private static LibraryTable okhttpTable(String artifact, String version) {
        String coord = "com.squareup.okhttp3:" + artifact;
        return new LibraryTable(
                Map.of(coord, new LibraryInfo("com.squareup.okhttp3", artifact, version)),
                Map.of("okhttp3", coord));
    }

    private static ClassData classData(String dotName) {
        return new ClassData() {
            @Override
            public String getClassName() {
                return dotName;
            }

            @Override
            public List<String> getClassAnnotations() {
                return Collections.emptyList();
            }

            @Override
            public List<String> getInterfaces() {
                return Collections.emptyList();
            }

            @Override
            public List<String> getSuperClasses() {
                return List.of("java.lang.Object");
            }
        };
    }

    private static ClassContext classContext(String dotName) {
        ClassData data = classData(dotName);
        return new ClassContext() {
            @Override
            public ClassData getCurrentClassData() {
                return data;
            }

            @Override
            public ClassData loadClassData(String className) {
                return classData(className);
            }
        };
    }
}
