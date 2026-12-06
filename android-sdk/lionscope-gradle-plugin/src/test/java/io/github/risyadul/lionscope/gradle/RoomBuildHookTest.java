package io.github.risyadul.lionscope.gradle;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertSame;
import static org.junit.Assert.assertTrue;
import static org.junit.Assert.fail;

import com.android.build.api.instrumentation.ClassContext;
import com.android.build.api.instrumentation.ClassData;
import io.github.risyadul.lionscope.gradle.hooks.HookConfig;
import io.github.risyadul.lionscope.gradle.hooks.HookRegistry;
import io.github.risyadul.lionscope.gradle.hooks.RoomBuildHook;
import java.lang.reflect.InvocationTargetException;
import java.lang.reflect.Method;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import org.junit.Test;
import org.objectweb.asm.Opcodes;

/**
 * Golden-bytecode, runtime execution, and DSL-switch unit tests for {@link RoomBuildHook}
 * (ADR 0005, issue #80).
 */
public class RoomBuildHookTest {

    private static final String FAKE_ROOM_HOOKS_SOURCE = """
            package io.github.risyadul.lionscope.hooks;

            import java.util.ArrayList;
            import java.util.List;

            public final class RoomHooks {
                public static final List<Object> BUILT = new ArrayList<Object>();

                private RoomHooks() {}

                public static void built(Object database) {
                    BUILT.add(database);
                }
            }
            """;

    private static final String FAKE_ROOM_DATABASE_SOURCE = """
            package androidx.room;

            public abstract class RoomDatabase {
                public static class Builder<T extends RoomDatabase> {
                    private final T instance;
                    private final boolean earlyReturn;

                    public Builder(T instance, boolean earlyReturn) {
                        this.instance = instance;
                        this.earlyReturn = earlyReturn;
                    }

                    public T build() {
                        if (earlyReturn) {
                            return instance;
                        }
                        T built = instance;
                        return built;
                    }

                    public Builder<T> fallbackToDestructiveMigration() {
                        return this;
                    }
                }
            }
            """;

    private static final String FAKE_SHOP_DATABASE_SOURCE = """
            package com.example.shop;

            import androidx.room.RoomDatabase;

            public final class ShopDatabase extends RoomDatabase {
                public final String tag;

                public ShopDatabase(String tag) {
                    this.tag = tag;
                }
            }
            """;

    @Test
    public void transformsRoomDatabaseBuilderBuildMatchingGoldenAndObservesReturnAtRuntime() throws Exception {
        Map<String, byte[]> compiled = BytecodeGoldenHarness.compileJava8(Map.of(
                "io/github/risyadul/lionscope/hooks/RoomHooks.java", FAKE_ROOM_HOOKS_SOURCE,
                "androidx/room/RoomDatabase.java", FAKE_ROOM_DATABASE_SOURCE,
                "com/example/shop/ShopDatabase.java", FAKE_SHOP_DATABASE_SOURCE));

        RoomBuildHook hook = new RoomBuildHook();
        HookConfig config = HookConfig.defaults(LibraryTable.empty());
        ClassContext ctx = classContext("androidx.room.RoomDatabase$Builder");

        byte[] transformed = BytecodeGoldenHarness.transformAndVerify(
                compiled.get("androidx/room/RoomDatabase$Builder"),
                cv -> hook.createClassVisitor(Opcodes.ASM9, cv, ctx, config),
                compiled);

        BytecodeGoldenHarness.assertMatchesGolden("room-build-hook", transformed);

        Map<String, byte[]> runtime = new LinkedHashMap<>(compiled);
        runtime.put("androidx/room/RoomDatabase$Builder", transformed);
        ClassLoader cl = BytecodeGoldenHarness.loadInMemory(runtime);

        Class<?> roomDbClass = cl.loadClass("androidx.room.RoomDatabase");
        Class<?> builderClass = cl.loadClass("androidx.room.RoomDatabase$Builder");
        Class<?> shopClass = cl.loadClass("com.example.shop.ShopDatabase");
        Class<?> hooksClass = cl.loadClass("io.github.risyadul.lionscope.hooks.RoomHooks");

        Object shop1 = shopClass.getConstructor(String.class).newInstance("primary");
        Object shop2 = shopClass.getConstructor(String.class).newInstance("secondary");

        Object b1 = builderClass.getConstructor(roomDbClass, boolean.class).newInstance(shop1, true);
        Object b2 = builderClass.getConstructor(roomDbClass, boolean.class).newInstance(shop2, false);

        Method buildMethod = builderClass.getMethod("build");
        Method fallbackMethod = builderClass.getMethod("fallbackToDestructiveMigration");

        // Unhooked builder methods must not invoke RoomHooks.built.
        assertSame(b1, fallbackMethod.invoke(b1));

        // Both return paths of build() must return the exact database instance and notify RoomHooks.built.
        assertSame(shop1, buildMethod.invoke(b1));
        assertSame(shop2, buildMethod.invoke(b2));

        @SuppressWarnings("unchecked")
        List<Object> built = (List<Object>) hooksClass.getField("BUILT").get(null);
        assertEquals(2, built.size());
        assertSame(shop1, built.get(0));
        assertSame(shop2, built.get(1));
    }

    @Test
    public void throwingBuildPropagatesUnchangedWithoutCallingHook() throws Exception {
        String throwingBuilderSource = """
                package androidx.room;

                public abstract class RoomDatabase {
                    public static class Builder<T extends RoomDatabase> {
                        private final T instance;
                        private final boolean shouldThrow;

                        public Builder(T instance, boolean shouldThrow) {
                            this.instance = instance;
                            this.shouldThrow = shouldThrow;
                        }

                        public T build() {
                            if (shouldThrow) {
                                throw new IllegalStateException("room build boom");
                            }
                            return instance;
                        }
                    }
                }
                """;
        Map<String, byte[]> compiled = BytecodeGoldenHarness.compileJava8(Map.of(
                "io/github/risyadul/lionscope/hooks/RoomHooks.java", FAKE_ROOM_HOOKS_SOURCE,
                "androidx/room/RoomDatabase.java", throwingBuilderSource,
                "com/example/shop/ShopDatabase.java", FAKE_SHOP_DATABASE_SOURCE));

        RoomBuildHook hook = new RoomBuildHook();
        HookConfig config = HookConfig.defaults(LibraryTable.empty());
        ClassContext ctx = classContext("androidx.room.RoomDatabase$Builder");

        byte[] transformed = BytecodeGoldenHarness.transformAndVerify(
                compiled.get("androidx/room/RoomDatabase$Builder"),
                cv -> hook.createClassVisitor(Opcodes.ASM9, cv, ctx, config),
                compiled);

        Map<String, byte[]> runtime = new LinkedHashMap<>(compiled);
        runtime.put("androidx/room/RoomDatabase$Builder", transformed);
        ClassLoader cl = BytecodeGoldenHarness.loadInMemory(runtime);

        Class<?> roomDbClass = cl.loadClass("androidx.room.RoomDatabase");
        Class<?> builderClass = cl.loadClass("androidx.room.RoomDatabase$Builder");
        Class<?> shopClass = cl.loadClass("com.example.shop.ShopDatabase");
        Class<?> hooksClass = cl.loadClass("io.github.risyadul.lionscope.hooks.RoomHooks");

        Object shop = shopClass.getConstructor(String.class).newInstance("primary");
        Object throwingBuilder = builderClass.getConstructor(roomDbClass, boolean.class).newInstance(shop, true);
        Object okBuilder = builderClass.getConstructor(roomDbClass, boolean.class).newInstance(shop, false);
        Method buildMethod = builderClass.getMethod("build");

        try {
            buildMethod.invoke(throwingBuilder);
            fail("Expected build() exception to propagate unchanged");
        } catch (InvocationTargetException e) {
            assertTrue(e.getCause() instanceof IllegalStateException);
            assertEquals("room build boom", e.getCause().getMessage());
        }

        @SuppressWarnings("unchecked")
        List<Object> built = (List<Object>) hooksClass.getField("BUILT").get(null);
        assertTrue("Hook must not be called when build() throws", built.isEmpty());

        assertSame(shop, buildMethod.invoke(okBuilder));
        assertEquals(1, built.size());
        assertSame(shop, built.get(0));
    }

    @Test
    public void dslSwitchAndClassMatchingTargetRoom2BuilderOnly() {
        RoomBuildHook hook = new RoomBuildHook();

        HookConfig enabled = HookConfig.defaults(LibraryTable.empty());
        assertTrue(hook.isEnabled(enabled));

        HookConfig disabledByDsl = new HookConfig(
                true,
                true,
                true,
                true,
                true,
                Set.of(),
                Set.of(),
                false,
                true,
                true,
                true,
                true,
                LibraryTable.empty());
        assertFalse(hook.isEnabled(disabledByDsl));

        // Matches Room 2.x RoomDatabase$Builder only — never Room 3 or other classes.
        assertTrue(hook.matchesClass(classData("androidx.room.RoomDatabase$Builder"), enabled));
        assertFalse(hook.matchesClass(classData("androidx.room.RoomDatabase"), enabled));
        assertFalse(hook.matchesClass(classData("androidx.room3.RoomDatabase$Builder"), enabled));
        assertFalse(hook.matchesClass(classData("com.example.shop.ShopDatabase"), enabled));

        // Registered in HookRegistry.defaultRegistry().
        assertTrue(HookRegistry.defaultRegistry().getHooks().stream()
                .anyMatch(h -> RoomBuildHook.ID.equals(h.id())));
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
