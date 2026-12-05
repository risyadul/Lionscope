package io.github.risyadul.lionscope.gradle;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import com.android.build.api.instrumentation.ClassContext;
import com.android.build.api.instrumentation.ClassData;
import io.github.risyadul.lionscope.gradle.hooks.HookConfig;
import io.github.risyadul.lionscope.gradle.hooks.HookRegistry;
import io.github.risyadul.lionscope.gradle.hooks.OkHttpExclusionHook;
import io.github.risyadul.lionscope.gradle.hooks.OkHttpInterceptorsHook;
import java.lang.reflect.Method;
import java.util.Collections;
import java.util.IdentityHashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import org.gradle.api.Project;
import org.gradle.testfixtures.ProjectBuilder;
import org.junit.Test;
import org.objectweb.asm.Opcodes;

/**
 * Golden-bytecode, runtime execution, subclass-safety, {@code newBuilder()} propagation, prefix-boundary,
 * and DSL/version-gate unit tests for {@link OkHttpExclusionHook} (ADR 0005, issue #78).
 */
public class OkHttpExclusionHookTest {

    private static final String FAKE_OKHTTP_HOOKS_SOURCE = """
            package io.github.risyadul.lionscope.hooks;

            import java.util.ArrayList;
            import java.util.Collections;
            import java.util.IdentityHashMap;
            import java.util.List;
            import java.util.Set;

            public final class OkHttpHooks {
                public static final Set<Object> MARKED =
                        Collections.newSetFromMap(new IdentityHashMap<Object, Boolean>());
                public static final List<String> EVENTS = new ArrayList<String>();

                private OkHttpHooks() {}

                public static void markExcluded(Object client) {
                    if (client != null) {
                        MARKED.add(client);
                        EVENTS.add("mark:" + client.getClass().getName());
                    }
                }

                public static void onNewBuilder(Object client, Object builder) {
                    if (client != null && builder != null && isExcluded(client)) {
                        MARKED.add(builder);
                        EVENTS.add("newBuilder:" + client.getClass().getName());
                    }
                }

                public static void onBuild(Object builder, Object client) {
                    if (builder != null && client != null && MARKED.contains(builder)) {
                        MARKED.add(client);
                        EVENTS.add("build:" + client.getClass().getName());
                    }
                }

                private static boolean isExcluded(Object client) {
                    return MARKED.contains(client)
                            || client.getClass().getName().startsWith("com.example.analytics.");
                }

                @SuppressWarnings("unchecked")
                public static <T> List<T> interceptors(Object client, List<T> interceptors) {
                    if (client != null && isExcluded(client)) {
                        List<T> stripped = new ArrayList<T>(interceptors.size());
                        for (T item : interceptors) {
                            if (!"lionscope-auto".equals(item)) {
                                stripped.add(item);
                            }
                        }
                        return Collections.unmodifiableList(stripped);
                    }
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

                public OkHttpClient() {
                    this(new Builder());
                }

                public OkHttpClient(Builder builder) {
                    this.interceptors = Collections.unmodifiableList(new ArrayList<Object>(builder.interceptors));
                }

                public final List<Object> interceptors() {
                    return this.interceptors;
                }

                public Builder newBuilder() {
                    return new Builder(this);
                }

                public static final class Builder {
                    final List<Object> interceptors = new ArrayList<Object>();

                    public Builder() {}

                    Builder(OkHttpClient client) {
                        this.interceptors.addAll(client.interceptors());
                    }

                    public Builder addInterceptor(Object interceptor) {
                        this.interceptors.add(interceptor);
                        return this;
                    }

                    public OkHttpClient build() {
                        return new OkHttpClient(this);
                    }
                }
            }
            """;

    private static final String EXCLUDED_CALLER_SOURCE = """
            package com.example.analytics;

            import okhttp3.OkHttpClient;

            public class AnalyticsFactory {
                public OkHttpClient viaBuilder() {
                    return new OkHttpClient.Builder().addInterceptor("vendor").build();
                }

                public OkHttpClient viaNoArgCtor() {
                    return new OkHttpClient();
                }

                public void viaDiscardedNoArgCtor() {
                    new OkHttpClient();
                }

                public OkHttpClient viaBuilderCtor(OkHttpClient.Builder builder) {
                    return new OkHttpClient(builder);
                }

                public OkHttpClient deriveFromApp(OkHttpClient appClient) {
                    return appClient.newBuilder().addInterceptor("vendor-derived").build();
                }
            }
            """;

    private static final String EXCLUDED_SUBCLASS_SOURCE = """
            package com.example.analytics;

            import okhttp3.OkHttpClient;

            public class AnalyticsSubClient extends OkHttpClient {
                public AnalyticsSubClient() {
                    super();
                }

                public AnalyticsSubClient(OkHttpClient.Builder builder) {
                    super(builder);
                }

                public OkHttpClient makeInnerClient() {
                    return new OkHttpClient();
                }
            }
            """;

    private static final String APP_CALLER_SOURCE = """
            package com.example.app;

            import okhttp3.OkHttpClient;

            public class AppFactory {
                public OkHttpClient viaBuilder() {
                    return new OkHttpClient.Builder().addInterceptor("app").build();
                }

                public OkHttpClient deriveFrom(OkHttpClient base) {
                    return base.newBuilder().addInterceptor("app-derived").build();
                }
            }
            """;

    private static final String SIBLING_CALLER_SOURCE = """
            package com.example.analytics2;

            import okhttp3.OkHttpClient;

            public class SiblingFactory {
                public OkHttpClient viaBuilder() {
                    return new OkHttpClient.Builder().addInterceptor("sibling").build();
                }
            }
            """;

    @Test
    public void transformsExcludedCallSitesMatchesGoldenPreservesSuperAndPropagatesNewBuilderBothDirections()
            throws Exception {
        Map<String, byte[]> compiled = BytecodeGoldenHarness.compileJava8(Map.of(
                "io/github/risyadul/lionscope/hooks/OkHttpHooks.java", FAKE_OKHTTP_HOOKS_SOURCE,
                "okhttp3/OkHttpClient.java", FAKE_OKHTTP_CLIENT_SOURCE,
                "com/example/analytics/AnalyticsFactory.java", EXCLUDED_CALLER_SOURCE,
                "com/example/analytics/AnalyticsSubClient.java", EXCLUDED_SUBCLASS_SOURCE,
                "com/example/app/AppFactory.java", APP_CALLER_SOURCE,
                "com/example/analytics2/SiblingFactory.java", SIBLING_CALLER_SOURCE));

        OkHttpInterceptorsHook interceptorsHook = new OkHttpInterceptorsHook();
        OkHttpExclusionHook exclusionHook = new OkHttpExclusionHook();
        HookConfig config = configWithExcludes(okhttpTable("okhttp", "4.12.0"), Set.of("com.example.analytics"));

        // Transform excluded factory -> matches golden bytecode.
        byte[] transformedFactory = BytecodeGoldenHarness.transformAndVerify(
                compiled.get("com/example/analytics/AnalyticsFactory"),
                cv -> exclusionHook.createClassVisitor(
                        Opcodes.ASM9, cv, classContext("com.example.analytics.AnalyticsFactory"), config),
                compiled);
        BytecodeGoldenHarness.assertMatchesGolden("okhttp-exclusion-hook", transformedFactory);

        // Transform excluded subclass -> super() / super(Builder) MUST NOT be rewritten, makeInnerClient IS marked.
        byte[] transformedSubclass = BytecodeGoldenHarness.transformAndVerify(
                compiled.get("com/example/analytics/AnalyticsSubClient"),
                cv -> exclusionHook.createClassVisitor(
                        Opcodes.ASM9, cv, classContext("com.example.analytics.AnalyticsSubClient"), config),
                compiled);
        String subclassDisasm = BytecodeGoldenHarness.disassembleNormalized(transformedSubclass);
        assertEquals(
                "Only makeInnerClient() should invoke OkHttpHooks.markExcluded (never super() or super(Builder)):\n"
                        + subclassDisasm,
                1,
                countOccurrences(subclassDisasm, "INVOKESTATIC io/github/risyadul/lionscope/hooks/OkHttpHooks.markExcluded"));

        // Transform OkHttpClient (interceptors + newBuilder exit hooks) and OkHttpClient$Builder (build exit hook).
        byte[] transformedOkHttp = BytecodeGoldenHarness.transformAndVerify(
                compiled.get("okhttp3/OkHttpClient"),
                cv -> interceptorsHook.createClassVisitor(
                        Opcodes.ASM9,
                        exclusionHook.createClassVisitor(
                                Opcodes.ASM9, cv, classContext("okhttp3.OkHttpClient"), config),
                        classContext("okhttp3.OkHttpClient"),
                        config),
                compiled);
        byte[] transformedBuilder = BytecodeGoldenHarness.transformAndVerify(
                compiled.get("okhttp3/OkHttpClient$Builder"),
                cv -> exclusionHook.createClassVisitor(
                        Opcodes.ASM9, cv, classContext("okhttp3.OkHttpClient$Builder"), config),
                compiled);

        // Non-excluded app and prefix-boundary sibling classes stay completely untouched even if visited directly.
        byte[] appOrig = compiled.get("com/example/app/AppFactory");
        byte[] appOut = BytecodeGoldenHarness.transformAndVerify(
                appOrig,
                cv -> exclusionHook.createClassVisitor(
                        Opcodes.ASM9, cv, classContext("com.example.app.AppFactory"), config),
                compiled);
        assertEquals(
                BytecodeGoldenHarness.disassembleNormalized(appOrig),
                BytecodeGoldenHarness.disassembleNormalized(appOut));

        byte[] siblingOrig = compiled.get("com/example/analytics2/SiblingFactory");
        byte[] siblingOut = BytecodeGoldenHarness.transformAndVerify(
                siblingOrig,
                cv -> exclusionHook.createClassVisitor(
                        Opcodes.ASM9, cv, classContext("com.example.analytics2.SiblingFactory"), config),
                compiled);
        assertEquals(
                BytecodeGoldenHarness.disassembleNormalized(siblingOrig),
                BytecodeGoldenHarness.disassembleNormalized(siblingOut));

        // Execute transformed classes in memory and verify end-to-end runtime behavior!
        Map<String, byte[]> runtime = new LinkedHashMap<>(compiled);
        runtime.put("com/example/analytics/AnalyticsFactory", transformedFactory);
        runtime.put("com/example/analytics/AnalyticsSubClient", transformedSubclass);
        runtime.put("okhttp3/OkHttpClient", transformedOkHttp);
        runtime.put("okhttp3/OkHttpClient$Builder", transformedBuilder);
        ClassLoader cl = BytecodeGoldenHarness.loadInMemory(runtime);

        Class<?> clientClass = cl.loadClass("okhttp3.OkHttpClient");
        Class<?> builderClass = cl.loadClass("okhttp3.OkHttpClient$Builder");
        Method interceptors = clientClass.getMethod("interceptors");

        Object analyticsFactory = cl.loadClass("com.example.analytics.AnalyticsFactory")
                .getDeclaredConstructor()
                .newInstance();
        Object appFactory = cl.loadClass("com.example.app.AppFactory").getDeclaredConstructor().newInstance();
        Object siblingFactory = cl.loadClass("com.example.analytics2.SiblingFactory")
                .getDeclaredConstructor()
                .newInstance();

        // 1. Excluded Builder.build(), new OkHttpClient(), discarded new OkHttpClient(), new OkHttpClient(Builder).
        Object excludedBuilt = analyticsFactory.getClass().getMethod("viaBuilder").invoke(analyticsFactory);
        assertEquals(List.of("vendor"), interceptors.invoke(excludedBuilt));

        Object excludedCtor = analyticsFactory.getClass().getMethod("viaNoArgCtor").invoke(analyticsFactory);
        assertEquals(List.of(), interceptors.invoke(excludedCtor));

        analyticsFactory.getClass().getMethod("viaDiscardedNoArgCtor").invoke(analyticsFactory);

        Object rawBuilder = builderClass.getDeclaredConstructor().newInstance();
        Object excludedBuilderCtor = analyticsFactory
                .getClass()
                .getMethod("viaBuilderCtor", builderClass)
                .invoke(analyticsFactory, rawBuilder);
        assertEquals(List.of(), interceptors.invoke(excludedBuilderCtor));

        // 2. App client and prefix-boundary sibling (com.example.analytics2) ARE hooked.
        Object appClient = appFactory.getClass().getMethod("viaBuilder").invoke(appFactory);
        assertEquals(List.of("app", "lionscope-auto"), interceptors.invoke(appClient));

        Object siblingClient = siblingFactory.getClass().getMethod("viaBuilder").invoke(siblingFactory);
        assertEquals(List.of("sibling", "lionscope-auto"), interceptors.invoke(siblingClient));

        // 3. newBuilder() direction 1: excludedClient.newBuilder().build() from APP code STAYS excluded.
        Object appDerivedFromExcluded = appFactory
                .getClass()
                .getMethod("deriveFrom", clientClass)
                .invoke(appFactory, excludedBuilt);
        assertEquals(List.of("vendor", "app-derived"), interceptors.invoke(appDerivedFromExcluded));

        // 4. newBuilder() direction 2 (reverse): appClient.newBuilder().build() from EXCLUDED package becomes
        //    excluded and strips copied lionscope-auto, while appClient remains hooked!
        Object excludedDerivedFromApp = analyticsFactory
                .getClass()
                .getMethod("deriveFromApp", clientClass)
                .invoke(analyticsFactory, appClient);
        assertEquals(List.of("app", "vendor-derived"), interceptors.invoke(excludedDerivedFromApp));
        assertEquals(List.of("app", "lionscope-auto"), interceptors.invoke(appClient));

        // 5. Subclass in excluded package: constructors run safely, instance is excluded, newBuilder() stays excluded,
        //    and inner new OkHttpClient() is marked excluded too.
        Object subClient = cl.loadClass("com.example.analytics.AnalyticsSubClient")
                .getDeclaredConstructor()
                .newInstance();
        assertEquals(List.of(), interceptors.invoke(subClient));
        Object appDerivedFromSub = appFactory
                .getClass()
                .getMethod("deriveFrom", clientClass)
                .invoke(appFactory, subClient);
        assertEquals(List.of("app-derived"), interceptors.invoke(appDerivedFromSub));
        Object innerFromSub = subClient.getClass().getMethod("makeInnerClient").invoke(subClient);
        assertEquals(List.of(), interceptors.invoke(innerFromSub));

        // Verify distinct objects were tracked without collision.
        @SuppressWarnings("unchecked")
        Set<Object> marked = (Set<Object>) cl.loadClass("io.github.risyadul.lionscope.hooks.OkHttpHooks")
                .getField("MARKED")
                .get(null);
        Set<Object> identityCheck = Collections.newSetFromMap(new IdentityHashMap<>());
        identityCheck.addAll(marked);
        assertTrue(identityCheck.contains(excludedBuilt));
        assertTrue(identityCheck.contains(excludedCtor));
        assertTrue(identityCheck.contains(excludedBuilderCtor));
        assertTrue(identityCheck.contains(appDerivedFromExcluded));
        assertTrue(identityCheck.contains(excludedDerivedFromApp));
        assertTrue(identityCheck.contains(appDerivedFromSub));
        assertTrue(identityCheck.contains(innerFromSub));
        assertFalse(identityCheck.contains(appClient));
        assertFalse(identityCheck.contains(siblingClient));
    }

    @Test
    public void gatesPrefixBoundariesAndDslConfigCacheSafety() {
        OkHttpExclusionHook hook = new OkHttpExclusionHook();

        // Registered in HookRegistry.defaultRegistry().
        assertTrue(HookRegistry.defaultRegistry().getHooks().stream()
                .anyMatch(h -> OkHttpExclusionHook.ID.equals(h.id())));

        // isDslEnabled MUST NOT gate on excludePackages.isEmpty() at config time (cache safety!).
        Project project = ProjectBuilder.builder().build();
        LionscopeExtension ext = project.getExtensions().create("lionscope", LionscopeExtension.class);
        assertTrue(ext.getNetwork().getExcludePackages().get().isEmpty());
        assertTrue(
                "isDslEnabled must stay true when network.okhttp is true even if excludePackages is empty",
                hook.isDslEnabled(ext));
        ext.getNetwork().getOkhttp().set(false);
        assertFalse(hook.isDslEnabled(ext));

        // isEnabled requires OkHttp 4+, network.okhttp=true, AND non-empty excludePackages.
        assertFalse(hook.isEnabled(HookConfig.defaults(okhttpTable("okhttp", "4.12.0"))));
        assertTrue(hook.isEnabled(configWithExcludes(okhttpTable("okhttp", "4.12.0"), Set.of("com.example.analytics"))));
        assertTrue(hook.isEnabled(configWithExcludes(okhttpTable("okhttp-android", "5.4.0"), Set.of("com.example.analytics"))));
        assertTrue(hook.isEnabled(configWithExcludes(okhttpTable("okhttp-jvm", "5.4.0"), Set.of("com.example.analytics"))));
        assertFalse(hook.isEnabled(configWithExcludes(okhttpTable("okhttp", "3.14.9"), Set.of("com.example.analytics"))));
        assertFalse(hook.isEnabled(configWithExcludes(LibraryTable.empty(), Set.of("com.example.analytics"))));

        HookConfig disabledOkHttp = new HookConfig(
                false,
                true,
                true,
                true,
                true,
                Set.of("com.example.analytics"),
                Set.of(),
                true,
                true,
                true,
                true,
                true,
                okhttpTable("okhttp", "4.12.0"));
        assertFalse(hook.isEnabled(disabledOkHttp));

        // Prefix boundary matching: exact + subpackage match; sibling prefixes and app classes do NOT match.
        HookConfig config = configWithExcludes(okhttpTable("okhttp", "4.12.0"), Set.of("com.example.analytics"));
        assertTrue(hook.matchesClass(classData("okhttp3.OkHttpClient"), config));
        assertTrue(hook.matchesClass(classData("okhttp3.OkHttpClient$Builder"), config));
        assertTrue(hook.matchesClass(classData("com.example.analytics.Client"), config));
        assertTrue(hook.matchesClass(classData("com.example.analytics.sub.Nested"), config));
        assertFalse(hook.matchesClass(classData("com.example.analytics2.Other"), config));
        assertFalse(hook.matchesClass(classData("com.example.analytics_extra.Other"), config));
        assertFalse(hook.matchesClass(classData("com.example.app.MainActivity"), config));
        assertFalse(hook.matchesClass(null, config));
    }

    private static HookConfig configWithExcludes(LibraryTable table, Set<String> excludePackages) {
        return new HookConfig(
                true,
                true,
                true,
                true,
                true,
                excludePackages,
                Set.of(),
                true,
                true,
                true,
                true,
                true,
                table);
    }

    private static LibraryTable okhttpTable(String artifact, String version) {
        String coord = "com.squareup.okhttp3:" + artifact;
        return new LibraryTable(
                Map.of(coord, new LibraryInfo("com.squareup.okhttp3", artifact, version)),
                Map.of("okhttp3", coord));
    }

    private static int countOccurrences(String text, String needle) {
        int count = 0;
        int idx = 0;
        while ((idx = text.indexOf(needle, idx)) >= 0) {
            count++;
            idx += needle.length();
        }
        return count;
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
