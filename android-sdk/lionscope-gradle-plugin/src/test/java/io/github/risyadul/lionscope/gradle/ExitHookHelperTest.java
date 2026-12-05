package io.github.risyadul.lionscope.gradle;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertThrows;
import static org.junit.Assert.assertTrue;

import io.github.risyadul.lionscope.gradle.hooks.ExitHookClassVisitor;
import io.github.risyadul.lionscope.gradle.hooks.ExitHookSpec;
import java.lang.reflect.Constructor;
import java.lang.reflect.InvocationTargetException;
import java.lang.reflect.Method;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import org.junit.Test;
import org.objectweb.asm.Opcodes;

/**
 * Golden-bytecode and runtime execution tests for {@link ExitHookClassVisitor} / {@link ExitHookSpec}.
 */
public class ExitHookHelperTest {

    private static final String HOOK_RECORDER_SOURCE = """
            package fixture;
            import java.util.ArrayList;
            import java.util.List;
            public final class HookRecorder {
                public static final List<String> EVENTS = new ArrayList<String>();
                public static List<String> transformList(Object self, List<String> items) {
                    EVENTS.add("transform:" + self.getClass().getSimpleName() + ":" + items.size());
                    List<String> out = new ArrayList<String>(items);
                    out.add("lionscope");
                    return out;
                }
                public static String transformNoReceiver(String value) {
                    EVENTS.add("transformNoRec:" + value);
                    return value + "+hook";
                }
                public static void observeObject(Object self, Object value) {
                    EVENTS.add("observeObj:" + self.getClass().getSimpleName() + ":" + value);
                }
                public static void observeLong(Object self, long value) {
                    EVENTS.add("observeLong:" + value);
                }
                public static long transformLong(Object self, long value) {
                    EVENTS.add("transformLong:" + value);
                    return value + 10L;
                }
                public static void observeDouble(double value) {
                    EVENTS.add("observeDouble:" + value);
                }
                public static void onCreated(Object self) {
                    EVENTS.add("created:" + self.getClass().getSimpleName());
                }
                public static void onCreatedLabeled(Object self) {
                    EVENTS.add("created:" + self.toString());
                }
                public static void onVoidDone() {
                    EVENTS.add("voidDone");
                }
                public static void observeArrayAsObject(Object value) {
                    EVENTS.add("observeArrayObj:" + ((byte[]) value).length);
                }
                public static byte[] transformBytes(Object value) {
                    byte[] src = (byte[]) value;
                    EVENTS.add("transformBytes:" + src.length);
                    byte[] copy = new byte[src.length + 1];
                    System.arraycopy(src, 0, copy, 0, src.length);
                    copy[src.length] = 99;
                    return copy;
                }
            }
            """;

    @Test
    public void transformReturnHandlesMultiBranchTryCatchFinallyAndSkipsThrow() throws Exception {
        String targetSource = """
                package fixture;
                import java.util.Arrays;
                import java.util.Collections;
                import java.util.List;
                public class FakeClient {
                    public List<String> interceptors(int mode) {
                        if (mode < 0) {
                            throw new IllegalArgumentException("bad mode");
                        }
                        try {
                            if (mode == 0) {
                                return Collections.singletonList("zero");
                            }
                            if (mode == 1) {
                                throw new IllegalStateException("recoverable");
                            }
                            return Arrays.asList("a", "b");
                        } catch (IllegalStateException e) {
                            return Collections.singletonList("fallback");
                        } finally {
                            // Ensure finally executes before the return exit hook.
                            mode = mode + 1;
                        }
                    }

                    public static String tag(String input) {
                        return input;
                    }
                }
                """;

        Map<String, byte[]> compiled = BytecodeGoldenHarness.compileJava8(Map.of(
                "fixture/HookRecorder.java", HOOK_RECORDER_SOURCE,
                "fixture/FakeClient.java", targetSource));

        ExitHookSpec listSpec = ExitHookSpec.transformReturn(
                "interceptors",
                "(I)Ljava/util/List;",
                true,
                "fixture/HookRecorder",
                "transformList",
                "(Ljava/lang/Object;Ljava/util/List;)Ljava/util/List;");
        ExitHookSpec staticSpec = ExitHookSpec.transformReturn(
                "tag",
                "(Ljava/lang/String;)Ljava/lang/String;",
                false,
                "fixture/HookRecorder",
                "transformNoReceiver",
                "(Ljava/lang/String;)Ljava/lang/String;");

        byte[] transformed = BytecodeGoldenHarness.transformAndVerify(
                compiled.get("fixture/FakeClient"),
                cv -> new ExitHookClassVisitor(Opcodes.ASM9, cv, listSpec, staticSpec),
                compiled);

        BytecodeGoldenHarness.assertMatchesGolden("exit-hook-transform-return", transformed);

        // Execute transformed class to confirm runtime semantics on every branch.
        Map<String, byte[]> runtimeClasses = new LinkedHashMap<>(compiled);
        runtimeClasses.put("fixture/FakeClient", transformed);
        ClassLoader cl = BytecodeGoldenHarness.loadInMemory(runtimeClasses);
        Class<?> clientClass = cl.loadClass("fixture.FakeClient");
        Class<?> recorderClass = cl.loadClass("fixture.HookRecorder");
        Object client = clientClass.getDeclaredConstructor().newInstance();
        Method interceptors = clientClass.getMethod("interceptors", int.class);
        Method tag = clientClass.getMethod("tag", String.class);

        assertEquals(List.of("zero", "lionscope"), interceptors.invoke(client, 0));
        assertEquals(List.of("fallback", "lionscope"), interceptors.invoke(client, 1));
        assertEquals(List.of("a", "b", "lionscope"), interceptors.invoke(client, 2));
        assertEquals("abc+hook", tag.invoke(null, "abc"));

        // Throwing branch must NOT trigger the exit hook.
        InvocationTargetException thrown = assertThrows(
                InvocationTargetException.class, () -> interceptors.invoke(client, -1));
        assertTrue(thrown.getCause() instanceof IllegalArgumentException);

        @SuppressWarnings("unchecked")
        List<String> events = (List<String>) recorderClass.getField("EVENTS").get(null);
        assertEquals(
                List.of(
                        "transform:FakeClient:1",
                        "transform:FakeClient:1",
                        "transform:FakeClient:2",
                        "transformNoRec:abc"),
                events);
    }

    @Test
    public void observeReturnAndWidePrimitiveSlotsPreserveReturnValues() throws Exception {
        String targetSource = """
                package fixture;
                public class BuilderFixture {
                    public String build(boolean fast) {
                        if (fast) {
                            return "fast-db";
                        }
                        return "full-db";
                    }

                    public long computeLong(long base) {
                        return base * 2L;
                    }

                    public long transformLongValue(long base) {
                        return base + 1L;
                    }

                    public double computeDouble(double base) {
                        return base + 0.5d;
                    }
                }
                """;

        Map<String, byte[]> compiled = BytecodeGoldenHarness.compileJava8(Map.of(
                "fixture/HookRecorder.java", HOOK_RECORDER_SOURCE,
                "fixture/BuilderFixture.java", targetSource));

        ExitHookSpec observeObj = ExitHookSpec.observeReturn(
                "build",
                "(Z)Ljava/lang/String;",
                true,
                "fixture/HookRecorder",
                "observeObject",
                "(Ljava/lang/Object;Ljava/lang/Object;)V");
        ExitHookSpec observeLong = ExitHookSpec.observeReturn(
                "computeLong",
                "(J)J",
                true,
                "fixture/HookRecorder",
                "observeLong",
                "(Ljava/lang/Object;J)V");
        ExitHookSpec transformLong = ExitHookSpec.transformReturn(
                "transformLongValue",
                "(J)J",
                true,
                "fixture/HookRecorder",
                "transformLong",
                "(Ljava/lang/Object;J)J");
        ExitHookSpec observeDouble = ExitHookSpec.observeReturn(
                "computeDouble",
                "(D)D",
                false,
                "fixture/HookRecorder",
                "observeDouble",
                "(D)V");

        byte[] transformed = BytecodeGoldenHarness.transformAndVerify(
                compiled.get("fixture/BuilderFixture"),
                cv -> new ExitHookClassVisitor(
                        Opcodes.ASM9, cv, observeObj, observeLong, transformLong, observeDouble),
                compiled);

        BytecodeGoldenHarness.assertMatchesGolden("exit-hook-observe-and-wide", transformed);

        Map<String, byte[]> runtimeClasses = new LinkedHashMap<>(compiled);
        runtimeClasses.put("fixture/BuilderFixture", transformed);
        ClassLoader cl = BytecodeGoldenHarness.loadInMemory(runtimeClasses);
        Class<?> fixtureClass = cl.loadClass("fixture.BuilderFixture");
        Class<?> recorderClass = cl.loadClass("fixture.HookRecorder");
        Object fixture = fixtureClass.getDeclaredConstructor().newInstance();

        assertEquals("fast-db", fixtureClass.getMethod("build", boolean.class).invoke(fixture, true));
        assertEquals("full-db", fixtureClass.getMethod("build", boolean.class).invoke(fixture, false));
        assertEquals(42L, fixtureClass.getMethod("computeLong", long.class).invoke(fixture, 21L));
        assertEquals(16L, fixtureClass.getMethod("transformLongValue", long.class).invoke(fixture, 5L));
        assertEquals(3.5d, (Double) fixtureClass.getMethod("computeDouble", double.class).invoke(fixture, 3.0d), 0.0);

        @SuppressWarnings("unchecked")
        List<String> events = (List<String>) recorderClass.getField("EVENTS").get(null);
        assertEquals(
                List.of(
                        "observeObj:BuilderFixture:fast-db",
                        "observeObj:BuilderFixture:full-db",
                        "observeLong:42",
                        "transformLong:6",
                        "observeDouble:3.5"),
                events);
    }

    @Test
    public void constructorAndVoidExitHooksSkipThrowingConstructors() throws Exception {
        String targetSource = """
                package fixture;
                public class ControllerFixture {
                    public final String label;
                    public ControllerFixture(String label) {
                        if (label == null) {
                            throw new IllegalArgumentException("null label");
                        }
                        this.label = label;
                    }
                    public ControllerFixture() {
                        this("default");
                    }
                    public void close() {
                        if (label.isEmpty()) {
                            return;
                        }
                    }
                }
                """;

        Map<String, byte[]> compiled = BytecodeGoldenHarness.compileJava8(Map.of(
                "fixture/HookRecorder.java", HOOK_RECORDER_SOURCE,
                "fixture/ControllerFixture.java", targetSource));

        ExitHookSpec ctorHook = ExitHookSpec.voidExit(
                "<init>",
                "(Ljava/lang/String;)V",
                true,
                "fixture/HookRecorder",
                "onCreated",
                "(Ljava/lang/Object;)V");
        ExitHookSpec voidHook = ExitHookSpec.voidExit(
                "close",
                "()V",
                false,
                "fixture/HookRecorder",
                "onVoidDone",
                "()V");

        byte[] transformed = BytecodeGoldenHarness.transformAndVerify(
                compiled.get("fixture/ControllerFixture"),
                cv -> new ExitHookClassVisitor(Opcodes.ASM9, cv, ctorHook, voidHook),
                compiled);

        BytecodeGoldenHarness.assertMatchesGolden("exit-hook-ctor-and-void", transformed);

        Map<String, byte[]> runtimeClasses = new LinkedHashMap<>(compiled);
        runtimeClasses.put("fixture/ControllerFixture", transformed);
        ClassLoader cl = BytecodeGoldenHarness.loadInMemory(runtimeClasses);
        Class<?> ctrlClass = cl.loadClass("fixture.ControllerFixture");
        Class<?> recorderClass = cl.loadClass("fixture.HookRecorder");

        Constructor<?> strCtor = ctrlClass.getConstructor(String.class);
        Object a = strCtor.newInstance("home");
        Object b = ctrlClass.getConstructor().newInstance();
        ctrlClass.getMethod("close").invoke(a);
        ctrlClass.getMethod("close").invoke(b);

        InvocationTargetException thrown = assertThrows(
                InvocationTargetException.class, () -> strCtor.newInstance((Object) null));
        assertTrue(thrown.getCause() instanceof IllegalArgumentException);

        @SuppressWarnings("unchecked")
        List<String> events = (List<String>) recorderClass.getField("EVENTS").get(null);
        assertEquals(
                List.of("created:ControllerFixture", "created:ControllerFixture", "voidDone", "voidDone"),
                events);
    }

    @Test
    public void lionscopeOwnClassIsLeftUntouchedByExitHookClassVisitor() throws Exception {
        String ownSdkSource = """
                package io.github.risyadul.lionscope.hooks;
                public class OwnHookClass {
                    public String run() {
                        return "ok";
                    }
                }
                """;
        Map<String, byte[]> compiled = BytecodeGoldenHarness.compileJava8(
                Map.of("io/github/risyadul/lionscope/hooks/OwnHookClass.java", ownSdkSource));
        byte[] original = compiled.get("io/github/risyadul/lionscope/hooks/OwnHookClass");

        ExitHookSpec spec = ExitHookSpec.transformReturn(
                "run",
                "()Ljava/lang/String;",
                false,
                "fixture/HookRecorder",
                "transformNoReceiver",
                "(Ljava/lang/String;)Ljava/lang/String;");

        byte[] transformed = BytecodeGoldenHarness.transformAndVerify(
                original, cv -> new ExitHookClassVisitor(Opcodes.ASM9, cv, spec), compiled);

        assertEquals(
                BytecodeGoldenHarness.disassembleNormalized(original),
                BytecodeGoldenHarness.disassembleNormalized(transformed));
    }

    @Test
    public void passReceiverWithNullDescriptorSkipsStaticOverloadInsteadOfFailing() throws Exception {
        String targetSource = """
                package fixture;
                public class OverloadedInitFixture {
                    public void init() {}
                    public void init(int flag) {}
                    public static void init(String ctx) {}
                }
                """;

        Map<String, byte[]> compiled = BytecodeGoldenHarness.compileJava8(Map.of(
                "fixture/HookRecorder.java", HOOK_RECORDER_SOURCE,
                "fixture/OverloadedInitFixture.java", targetSource));

        ExitHookSpec spec = ExitHookSpec.voidExit(
                "init",
                null,
                true,
                "fixture/HookRecorder",
                "onCreated",
                "(Ljava/lang/Object;)V");

        byte[] transformed = BytecodeGoldenHarness.transformAndVerify(
                compiled.get("fixture/OverloadedInitFixture"),
                cv -> new ExitHookClassVisitor(Opcodes.ASM9, cv, spec),
                compiled);

        Map<String, byte[]> runtimeClasses = new LinkedHashMap<>(compiled);
        runtimeClasses.put("fixture/OverloadedInitFixture", transformed);
        ClassLoader cl = BytecodeGoldenHarness.loadInMemory(runtimeClasses);
        Class<?> fixtureClass = cl.loadClass("fixture.OverloadedInitFixture");
        Class<?> recorderClass = cl.loadClass("fixture.HookRecorder");
        Object instance = fixtureClass.getDeclaredConstructor().newInstance();

        fixtureClass.getMethod("init").invoke(instance);
        fixtureClass.getMethod("init", int.class).invoke(instance, 1);
        fixtureClass.getMethod("init", String.class).invoke(null, "ctx");

        @SuppressWarnings("unchecked")
        List<String> events = (List<String>) recorderClass.getField("EVENTS").get(null);
        assertEquals(List.of("created:OverloadedInitFixture", "created:OverloadedInitFixture"), events);
    }

    @Test
    public void nullDescriptorConstructorHookFiresOnceThroughThisDelegationAndNestedConstruction()
            throws Exception {
        String targetSource = """
                package fixture;
                public class ChainedControllerFixture {
                    public final String label;

                    public ChainedControllerFixture(String label) {
                        if (label == null) {
                            throw new IllegalArgumentException("null label");
                        }
                        this.label = label;
                    }

                    public ChainedControllerFixture() {
                        this("default");
                    }

                    public ChainedControllerFixture(int code) {
                        this(new ChainedControllerFixture("nested-" + code).label + "-outer");
                    }

                    public ChainedControllerFixture(boolean withHelper) {
                        this.label = withHelper ? new ChainedControllerFixture("helper").label + "+main" : "solo";
                    }

                    @Override
                    public String toString() {
                        return label;
                    }
                }
                """;

        Map<String, byte[]> compiled = BytecodeGoldenHarness.compileJava8(Map.of(
                "fixture/HookRecorder.java", HOOK_RECORDER_SOURCE,
                "fixture/ChainedControllerFixture.java", targetSource));

        ExitHookSpec nullDescCtorHook = ExitHookSpec.voidExit(
                "<init>",
                null,
                true,
                "fixture/HookRecorder",
                "onCreatedLabeled",
                "(Ljava/lang/Object;)V");

        byte[] transformed = BytecodeGoldenHarness.transformAndVerify(
                compiled.get("fixture/ChainedControllerFixture"),
                cv -> new ExitHookClassVisitor(Opcodes.ASM9, cv, nullDescCtorHook),
                compiled);

        BytecodeGoldenHarness.assertMatchesGolden("exit-hook-ctor-null-descriptor-delegation", transformed);

        Map<String, byte[]> runtimeClasses = new LinkedHashMap<>(compiled);
        runtimeClasses.put("fixture/ChainedControllerFixture", transformed);
        ClassLoader cl = BytecodeGoldenHarness.loadInMemory(runtimeClasses);
        Class<?> ctrlClass = cl.loadClass("fixture.ChainedControllerFixture");
        Class<?> recorderClass = cl.loadClass("fixture.HookRecorder");

        ctrlClass.getConstructor(String.class).newInstance("direct");
        ctrlClass.getConstructor().newInstance();
        ctrlClass.getConstructor(int.class).newInstance(7);
        ctrlClass.getConstructor(boolean.class).newInstance(true);
        InvocationTargetException thrown = assertThrows(
                InvocationTargetException.class,
                () -> ctrlClass.getConstructor(String.class).newInstance((Object) null));
        assertTrue(thrown.getCause() instanceof IllegalArgumentException);

        @SuppressWarnings("unchecked")
        List<String> events = (List<String>) recorderClass.getField("EVENTS").get(null);
        assertEquals(
                List.of(
                        "created:direct",
                        "created:default",
                        "created:nested-7",
                        "created:nested-7-outer",
                        "created:helper",
                        "created:helper+main"),
                events);
    }

    @Test
    public void arrayReturnTypesValidateAndExecuteCleanly() throws Exception {
        String targetSource = """
                package fixture;
                public class BytesFixture {
                    public byte[] observeOnly() {
                        return new byte[] {1, 2};
                    }
                    public byte[] transformIt() {
                        return new byte[] {3, 4};
                    }
                }
                """;
        Map<String, byte[]> compiled = BytecodeGoldenHarness.compileJava8(Map.of(
                "fixture/HookRecorder.java", HOOK_RECORDER_SOURCE,
                "fixture/BytesFixture.java", targetSource));

        ExitHookSpec observeArray = ExitHookSpec.observeReturn(
                "observeOnly",
                "()[B",
                false,
                "fixture/HookRecorder",
                "observeArrayAsObject",
                "(Ljava/lang/Object;)V");
        ExitHookSpec transformArray = ExitHookSpec.transformReturn(
                "transformIt",
                "()[B",
                false,
                "fixture/HookRecorder",
                "transformBytes",
                "(Ljava/lang/Object;)[B");

        byte[] transformed = BytecodeGoldenHarness.transformAndVerify(
                compiled.get("fixture/BytesFixture"),
                cv -> new ExitHookClassVisitor(Opcodes.ASM9, cv, observeArray, transformArray),
                compiled);

        Map<String, byte[]> runtimeClasses = new LinkedHashMap<>(compiled);
        runtimeClasses.put("fixture/BytesFixture", transformed);
        ClassLoader cl = BytecodeGoldenHarness.loadInMemory(runtimeClasses);
        Class<?> fixtureClass = cl.loadClass("fixture.BytesFixture");
        Class<?> recorderClass = cl.loadClass("fixture.HookRecorder");
        Object fixture = fixtureClass.getDeclaredConstructor().newInstance();

        byte[] observed = (byte[]) fixtureClass.getMethod("observeOnly").invoke(fixture);
        byte[] transformedBytes = (byte[]) fixtureClass.getMethod("transformIt").invoke(fixture);
        assertEquals(2, observed.length);
        assertEquals(3, transformedBytes.length);
        assertEquals(99, transformedBytes[2]);

        @SuppressWarnings("unchecked")
        List<String> events = (List<String>) recorderClass.getField("EVENTS").get(null);
        assertEquals(List.of("observeArrayObj:2", "transformBytes:2"), events);
    }

    @Test
    public void invalidDescriptorsFailFast() {
        // Void target for TRANSFORM_RETURN.
        assertThrows(
                IllegalArgumentException.class,
                () -> ExitHookSpec.transformReturn(
                        "foo", "()V", false, "fixture/H", "wrap", "(Ljava/lang/Object;)Ljava/lang/Object;"));
        // Non-void hook return for OBSERVE_RETURN.
        assertThrows(
                IllegalArgumentException.class,
                () -> ExitHookSpec.observeReturn(
                        "foo",
                        "()Ljava/lang/String;",
                        false,
                        "fixture/H",
                        "obs",
                        "(Ljava/lang/String;)Ljava/lang/String;"));
        // Missing receiver arg for VOID_EXIT with passReceiver=true.
        assertThrows(
                IllegalArgumentException.class,
                () -> ExitHookSpec.voidExit("foo", "()V", true, "fixture/H", "done", "()V"));
        // Primitive receiver arg for passReceiver=true.
        assertThrows(
                IllegalArgumentException.class,
                () -> ExitHookSpec.voidExit("foo", "()V", true, "fixture/H", "done", "(I)V"));
        // TRANSFORM_RETURN returning wider java/lang/Object for a narrower target return type (VerifyError risk).
        assertThrows(
                IllegalArgumentException.class,
                () -> ExitHookSpec.transformReturn(
                        "build",
                        "()Lokhttp3/OkHttpClient;",
                        false,
                        "fixture/H",
                        "wrap",
                        "(Lokhttp3/OkHttpClient;)Ljava/lang/Object;"));
        // TRANSFORM_RETURN returning unrelated/narrower subtype instead of exact target return type.
        assertThrows(
                IllegalArgumentException.class,
                () -> ExitHookSpec.transformReturn(
                        "interceptors",
                        "()Ljava/util/List;",
                        false,
                        "fixture/H",
                        "wrap",
                        "(Ljava/util/List;)Ljava/util/ArrayList;"));
        // Value parameter narrower than target return type (VerifyError risk).
        assertThrows(
                IllegalArgumentException.class,
                () -> ExitHookSpec.observeReturn(
                        "get",
                        "()Ljava/lang/Object;",
                        false,
                        "fixture/H",
                        "obs",
                        "(Ljava/lang/String;)V"));
        assertThrows(
                IllegalArgumentException.class,
                () -> ExitHookSpec.transformReturn(
                        "interceptors",
                        "()Ljava/util/List;",
                        false,
                        "fixture/H",
                        "wrap",
                        "(Ljava/util/ArrayList;)Ljava/util/List;"));
        // Primitive target return type cannot widen to java/lang/Object.
        assertThrows(
                IllegalArgumentException.class,
                () -> ExitHookSpec.observeReturn(
                        "count", "()I", false, "fixture/H", "obs", "(Ljava/lang/Object;)V"));
    }
}
