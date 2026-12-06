package io.github.risyadul.lionscope.gradle;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertThrows;
import static org.junit.Assert.assertTrue;

import com.android.build.api.instrumentation.ClassContext;
import com.android.build.api.instrumentation.ClassData;
import io.github.risyadul.lionscope.gradle.hooks.HookConfig;
import io.github.risyadul.lionscope.gradle.hooks.HookRegistry;
import io.github.risyadul.lionscope.gradle.hooks.NavControllerConstructorHook;
import java.lang.reflect.Constructor;
import java.lang.reflect.InvocationTargetException;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import org.junit.Test;
import org.objectweb.asm.Opcodes;

/**
 * Golden-bytecode, runtime execution, and version-gate unit tests for {@link NavControllerConstructorHook}
 * (ADR 0005, issue #81).
 */
public class NavControllerConstructorHookTest {

    private static final String FAKE_NAV_HOOKS_SOURCE = """
            package io.github.risyadul.lionscope.hooks;

            import java.util.ArrayList;
            import java.util.List;

            public final class NavHooks {
                public static final List<Object> CREATED = new ArrayList<Object>();
                public static final List<String> CLASS_NAMES = new ArrayList<String>();

                private NavHooks() {}

                public static void created(Object navController) {
                    CREATED.add(navController);
                    CLASS_NAMES.add(navController.getClass().getName());
                }
            }
            """;

    private static final String FAKE_NAV_CONTROLLER_SOURCE = """
            package androidx.navigation;

            public class NavController {
                private final Object context;

                public NavController(Object context) {
                    if (context == null) {
                        throw new IllegalArgumentException("null context");
                    }
                    this.context = context;
                }

                public NavController() {
                    this("default-context");
                }

                public final Object getContext() {
                    return this.context;
                }
            }
            """;

    private static final String FAKE_NAV_HOST_CONTROLLER_SOURCE = """
            package androidx.navigation;

            public class NavHostController extends NavController {
                private final String role;

                public NavHostController(Object context) {
                    super(context);
                    this.role = "host";
                }

                public String getRole() {
                    return this.role;
                }
            }
            """;

    private static final String FAKE_CUSTOM_SUBCLASS_SOURCE = """
            package com.example.shop;

            import androidx.navigation.NavHostController;

            public class CustomNavHostController extends NavHostController {
                private final String customTag;

                public CustomNavHostController(Object context) {
                    super(context);
                    this.customTag = "custom-ready";
                }

                public String getCustomTag() {
                    return this.customTag;
                }
            }
            """;

    @Test
    public void transformsNavControllerConstructorsMatchingGoldenAndCoversSubclassesAndDelegation()
            throws Exception {
        Map<String, byte[]> compiled = BytecodeGoldenHarness.compileJava8(Map.of(
                "io/github/risyadul/lionscope/hooks/NavHooks.java", FAKE_NAV_HOOKS_SOURCE,
                "androidx/navigation/NavController.java", FAKE_NAV_CONTROLLER_SOURCE,
                "androidx/navigation/NavHostController.java", FAKE_NAV_HOST_CONTROLLER_SOURCE,
                "com/example/shop/CustomNavHostController.java", FAKE_CUSTOM_SUBCLASS_SOURCE));

        NavControllerConstructorHook hook = new NavControllerConstructorHook();
        HookConfig config = HookConfig.defaults(navTable("navigation-runtime", "2.7.7"));
        ClassContext ctx = classContext("androidx.navigation.NavController");

        byte[] transformed = BytecodeGoldenHarness.transformAndVerify(
                compiled.get("androidx/navigation/NavController"),
                cv -> hook.createClassVisitor(Opcodes.ASM9, cv, ctx, config),
                compiled);

        BytecodeGoldenHarness.assertMatchesGolden("nav-controller-constructor-hook", transformed);

        Map<String, byte[]> runtime = new LinkedHashMap<>(compiled);
        runtime.put("androidx/navigation/NavController", transformed);
        ClassLoader cl = BytecodeGoldenHarness.loadInMemory(runtime);

        Class<?> navControllerClass = cl.loadClass("androidx.navigation.NavController");
        Class<?> navHostControllerClass = cl.loadClass("androidx.navigation.NavHostController");
        Class<?> customClass = cl.loadClass("com.example.shop.CustomNavHostController");
        Class<?> hooksClass = cl.loadClass("io.github.risyadul.lionscope.hooks.NavHooks");

        // 1. Direct NavController(context)
        Object direct = navControllerClass.getConstructor(Object.class).newInstance("activity-ctx");
        // 2. Delegating NavController() -> this("default-context") must invoke NavHooks.created ONCE.
        Object delegated = navControllerClass.getConstructor().newInstance();
        // 3. NavHostController subclass (as created by rememberNavController() and NavHostFragment)
        Object host = navHostControllerClass.getConstructor(Object.class).newInstance("activity-ctx");
        // 4. App-defined NavHostController subclass
        Object custom = customClass.getConstructor(Object.class).newInstance("activity-ctx");
        // 5. Throwing constructor must NOT invoke NavHooks.created.
        Constructor<?> navCtor = navControllerClass.getConstructor(Object.class);
        InvocationTargetException thrown =
                assertThrows(InvocationTargetException.class, () -> navCtor.newInstance((Object) null));
        assertTrue(thrown.getCause() instanceof IllegalArgumentException);

        @SuppressWarnings("unchecked")
        List<Object> created = (List<Object>) hooksClass.getField("CREATED").get(null);
        @SuppressWarnings("unchecked")
        List<String> classNames = (List<String>) hooksClass.getField("CLASS_NAMES").get(null);

        assertEquals(List.of(direct, delegated, host, custom), created);
        assertEquals(
                List.of(
                        "androidx.navigation.NavController",
                        "androidx.navigation.NavController",
                        "androidx.navigation.NavHostController",
                        "com.example.shop.CustomNavHostController"),
                classNames);
        // Subclass fields are initialized once construction completes (and NavHooks did not touch them early).
        assertEquals("host", navHostControllerClass.getMethod("getRole").invoke(host));
        assertEquals("custom-ready", customClass.getMethod("getCustomTag").invoke(custom));
    }

    @Test
    public void versionGateAndDslSwitchControlHookActivationAcrossNavigationVersions() {
        NavControllerConstructorHook hook = new NavControllerConstructorHook();

        // Supported Navigation 2.7+ (standard AAR and KMP -android / -jvm coordinates).
        assertTrue(hook.isEnabled(HookConfig.defaults(navTable("navigation-runtime", "2.7.0"))));
        assertTrue(hook.isEnabled(HookConfig.defaults(navTable("navigation-runtime", "2.7.7"))));
        assertTrue(hook.isEnabled(HookConfig.defaults(navTable("navigation-runtime", "2.8.9"))));
        assertTrue(hook.isEnabled(HookConfig.defaults(navTable("navigation-runtime-android", "2.9.0"))));
        assertTrue(hook.isEnabled(HookConfig.defaults(navTable("navigation-runtime-android", "2.10.0-alpha01"))));
        assertTrue(hook.isEnabled(HookConfig.defaults(navTable("navigation-runtime-jvm", "2.9.2"))));

        // Unsupported versions (< 2.7, 1.x, 3.x under androidx.navigation, unparseable, absent, Nav 3, Voyager).
        assertFalse(hook.isEnabled(HookConfig.defaults(navTable("navigation-runtime", "2.6.0"))));
        assertFalse(hook.isEnabled(HookConfig.defaults(navTable("navigation-runtime", "2.5.3"))));
        assertFalse(hook.isEnabled(HookConfig.defaults(navTable("navigation-runtime", "1.0.0"))));
        assertFalse(hook.isEnabled(HookConfig.defaults(navTable("navigation-runtime", "3.0.0"))));
        assertFalse(hook.isEnabled(HookConfig.defaults(navTable("navigation-runtime", "3.7.0"))));
        assertFalse(hook.isEnabled(HookConfig.defaults(navTable("navigation-runtime", "SNAPSHOT"))));
        assertFalse(hook.isEnabled(HookConfig.defaults(navTable("navigation-runtime", "2.beta"))));
        assertFalse(hook.isEnabled(HookConfig.defaults(LibraryTable.empty())));
        assertFalse(hook.isEnabled(HookConfig.defaults(new LibraryTable(
                Map.of("androidx.navigation3:navigation3-runtime", new LibraryInfo("androidx.navigation3", "navigation3-runtime", "1.0.0")),
                Map.of("androidx.navigation3", "androidx.navigation3:navigation3-runtime")))));
        assertFalse(hook.isEnabled(HookConfig.defaults(new LibraryTable(
                Map.of("cafe.adriel.voyager:voyager-navigator", new LibraryInfo("cafe.adriel.voyager", "voyager-navigator", "1.0.0")),
                Map.of("cafe.adriel.voyager", "cafe.adriel.voyager:voyager-navigator")))));

        // DSL switch lionscope.navigation.autoTrack = false disables the hook even on Navigation 2.7+.
        HookConfig disabledByDsl = new HookConfig(
                true,
                true,
                true,
                true,
                true,
                Set.of(),
                Set.of(),
                true,
                false,
                true,
                true,
                true,
                navTable("navigation-runtime", "2.7.7"));
        assertFalse(hook.isEnabled(disabledByDsl));

        // Class matching targets androidx.navigation.NavController only.
        HookConfig enabledConfig = HookConfig.defaults(navTable("navigation-runtime", "2.7.7"));
        assertTrue(hook.matchesClass(classData("androidx.navigation.NavController"), enabledConfig));
        assertFalse(hook.matchesClass(classData("androidx.navigation.NavHostController"), enabledConfig));
        assertFalse(hook.matchesClass(classData("androidx.navigation.fragment.NavHostFragment"), enabledConfig));
        assertFalse(hook.matchesClass(classData("com.example.shop.CustomNavHostController"), enabledConfig));

        // Registered in HookRegistry.defaultRegistry().
        assertTrue(HookRegistry.defaultRegistry().getHooks().stream()
                .anyMatch(h -> NavControllerConstructorHook.ID.equals(h.id())));
    }

    private static LibraryTable navTable(String artifact, String version) {
        String coord = "androidx.navigation:" + artifact;
        return new LibraryTable(
                Map.of(coord, new LibraryInfo("androidx.navigation", artifact, version)),
                Map.of("androidx.navigation", coord));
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
