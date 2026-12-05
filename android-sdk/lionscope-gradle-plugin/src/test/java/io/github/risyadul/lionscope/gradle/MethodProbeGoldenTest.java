package io.github.risyadul.lionscope.gradle;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;
import static org.junit.Assert.fail;

import io.github.risyadul.lionscope.gradle.probes.ProbeClassVisitor;
import io.github.risyadul.lionscope.gradle.probes.ProbeClock;
import io.github.risyadul.lionscope.gradle.probes.ProbeConfig;
import java.lang.reflect.InvocationTargetException;
import java.lang.reflect.Method;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.Callable;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import org.junit.Test;
import org.objectweb.asm.ClassWriter;
import org.objectweb.asm.Label;
import org.objectweb.asm.MethodVisitor;
import org.objectweb.asm.Opcodes;

/**
 * Golden-bytecode and in-memory execution tests for {@link ProbeClassVisitor} and
 * {@link io.github.risyadul.lionscope.gradle.probes.ProbeMethodAdapter} covering all ADR 0005 ASM rules:
 * constructors (including computed {@code super(...)} args, delegating {@code this(...)}, throwing
 * constructors, and multi-{@code super()} fallback), monitors vs {@code synchronized} methods,
 * {@code try}/{@code catch}/{@code finally} (including {@code finally} return overrides and recursion),
 * lambdas, interface defaults, Kotlin {@code suspend} state-machine resumptions, {@code @Composable} skip,
 * trivial/size filters, optimiser-only shapes, and {@code i()/o} vs {@code ci()/co} clock pairs.
 */
public class MethodProbeGoldenTest {

    private static final String RECORDING_PROBE_SOURCE = """
            package io.github.risyadul.lionscope.probe;

            import java.util.ArrayList;
            import java.util.Collections;
            import java.util.List;
            import java.util.concurrent.atomic.AtomicLong;

            public final class Probe {
                public static final long OFF = Long.MIN_VALUE;
                private static final AtomicLong TICK = new AtomicLong(100L);
                public static final List<String> EVENTS = Collections.synchronizedList(new ArrayList<>());

                public static void reset() {
                    EVENTS.clear();
                    TICK.set(100L);
                }

                public static long i() {
                    long t = TICK.incrementAndGet();
                    EVENTS.add("i:" + t);
                    return t;
                }

                public static void o(long start, int id) {
                    EVENTS.add("o:" + start + ":" + id);
                }

                public static long ci() {
                    long t = TICK.incrementAndGet();
                    EVENTS.add("ci:" + t);
                    return t;
                }

                public static void co(long start, int id) {
                    EVENTS.add("co:" + start + ":" + id);
                }
            }
            """;

    @Test
    public void constructorsStartAfterSuperRecordNormalExitsOnlyAndSkipMultiSuper() throws Exception {
        String baseSource = """
                package fixture;
                public class BaseHolder {
                    public final String value;
                    public BaseHolder(String value) {
                        this.value = value;
                    }
                }
                """;
        String ctorSource = """
                package fixture;
                public class CtorTarget extends BaseHolder {
                    public final int tag;

                    public CtorTarget(boolean flag, int tag) {
                        super(flag ? compute("yes") : compute("no"));
                        this.tag = tag + compute("done").length();
                    }

                    public CtorTarget(int tag) {
                        this(tag > 0, tag);
                    }

                    public CtorTarget(String bad) {
                        super(bad);
                        if ("boom".equals(bad)) {
                            throw new IllegalArgumentException("ctor boom");
                        }
                        this.tag = bad.length();
                    }

                    private static String compute(String s) {
                        return s.trim();
                    }
                }
                """;

        Map<String, byte[]> compiled = BytecodeGoldenHarness.compileJava8(Map.of(
                "io/github/risyadul/lionscope/probe/Probe.java", RECORDING_PROBE_SOURCE,
                "fixture/BaseHolder.java", baseSource,
                "fixture/CtorTarget.java", ctorSource));

        byte[] transformed = BytecodeGoldenHarness.transformAndVerify(
                compiled.get("fixture/CtorTarget"),
                cv -> new ProbeClassVisitor(Opcodes.ASM9, cv, ProbeClock.PRECISE, 12, 8000, true),
                compiled);

        BytecodeGoldenHarness.assertMatchesGolden("probe-constructors", transformed);

        // Constructors (<init>) must NOT contain any TRYCATCHBLOCK (normal exits only); helper compute() does.
        String disasm = BytecodeGoldenHarness.disassembleNormalized(transformed);
        int computeIdx = disasm.indexOf("private static compute(");
        assertTrue("Expected compute() helper in disassembly", computeIdx > 0);
        String ctorsSection = disasm.substring(0, computeIdx);
        assertFalse(
                "Constructors must never receive catch-all handlers:\n" + ctorsSection,
                ctorsSection.contains("TRYCATCHBLOCK"));

        Map<String, byte[]> runtimeClasses = new LinkedHashMap<>(compiled);
        runtimeClasses.put("fixture/CtorTarget", transformed);
        ClassLoader cl = BytecodeGoldenHarness.loadInMemory(runtimeClasses);
        Class<?> probe = cl.loadClass("io.github.risyadul.lionscope.probe.Probe");
        Class<?> target = cl.loadClass("fixture.CtorTarget");

        // 1. ctorSuperArgs: compute() runs before super(), then constructor enters & exits cleanly.
        resetProbe(probe);
        Object instance = target.getConstructor(boolean.class, int.class).newInstance(true, 7);
        assertEquals("yes", target.getField("value").get(instance));
        assertEquals(11, target.getField("tag").get(instance));
        List<String> superArgsEvents = probeEvents(probe);
        int ctorId = MethodIdHash.computeId("fixture/CtorTarget", "<init>", "(ZI)V");
        assertTrue("Expected constructor exit event in " + superArgsEvents,
                superArgsEvents.stream().anyMatch(e -> e.endsWith(":" + ctorId)));

        // 2. Delegating this(...) constructor records both constructors' normal exits cleanly.
        resetProbe(probe);
        Object delegated = target.getConstructor(int.class).newInstance(5);
        assertEquals("yes", target.getField("value").get(delegated));
        List<String> delegatedEvents = probeEvents(probe);
        int delegatingId = MethodIdHash.computeId("fixture/CtorTarget", "<init>", "(I)V");
        assertTrue(delegatedEvents.stream().anyMatch(e -> e.endsWith(":" + ctorId)));
        assertTrue(delegatedEvents.stream().anyMatch(e -> e.endsWith(":" + delegatingId)));

        // 3. Throwing constructor: normal exits only, so NO Probe.o event on throw, and exception propagates!
        resetProbe(probe);
        try {
            target.getConstructor(String.class).newInstance("boom");
            fail("Expected IllegalArgumentException");
        } catch (InvocationTargetException e) {
            assertTrue(e.getCause() instanceof IllegalArgumentException);
            assertEquals("ctor boom", e.getCause().getMessage());
        }
        int throwingCtorId = MethodIdHash.computeId("fixture/CtorTarget", "<init>", "(Ljava/lang/String;)V");
        List<String> throwingEvents = probeEvents(probe);
        assertFalse(
                "Throwing constructor must not emit Probe.o (normal exits only): " + throwingEvents,
                throwingEvents.stream().anyMatch(e -> e.endsWith(":" + throwingCtorId)));

        // 4. Synthetic multi-super() constructor: safely left uninstrumented (enterCount == 2 != 1).
        byte[] multiSuper = buildMultiSuperConstructorClass();
        byte[] multiSuperOut = BytecodeGoldenHarness.transformAndVerify(
                multiSuper,
                cv -> new ProbeClassVisitor(Opcodes.ASM9, cv, ProbeClock.PRECISE, 12, 8000, true),
                compiled);
        String multiDisasm = BytecodeGoldenHarness.disassembleNormalized(multiSuperOut);
        assertFalse("Multi-super constructor must stay uninstrumented:\n" + multiDisasm,
                multiDisasm.contains("io/github/risyadul/lionscope/probe/Probe"));
    }

    @Test
    public void skipsExplicitMonitorsAndProbesSynchronizedMethodsSafelyUnderConcurrency() throws Exception {
        String source = """
                package fixture;
                public class MonitorTarget {
                    private final Object lock = new Object();
                    private int count = 0;

                    public synchronized int synchronizedMethod(int delta) {
                        count += Math.abs(delta);
                        return count;
                    }

                    public int explicitMonitorBlock(int delta) {
                        synchronized (lock) {
                            count += Math.abs(delta);
                            return count;
                        }
                    }
                }
                """;

        Map<String, byte[]> compiled = BytecodeGoldenHarness.compileJava8(Map.of(
                "io/github/risyadul/lionscope/probe/Probe.java", RECORDING_PROBE_SOURCE,
                "fixture/MonitorTarget.java", source));

        byte[] transformed = BytecodeGoldenHarness.transformAndVerify(
                compiled.get("fixture/MonitorTarget"),
                cv -> new ProbeClassVisitor(Opcodes.ASM9, cv, ProbeClock.PRECISE, 12, 8000, true),
                compiled);

        BytecodeGoldenHarness.assertMatchesGolden("probe-monitors-and-sync", transformed);

        Map<String, byte[]> runtimeClasses = new LinkedHashMap<>(compiled);
        runtimeClasses.put("fixture/MonitorTarget", transformed);
        ClassLoader cl = BytecodeGoldenHarness.loadInMemory(runtimeClasses);
        Class<?> probe = cl.loadClass("io.github.risyadul.lionscope.probe.Probe");
        Class<?> targetClass = cl.loadClass("fixture.MonitorTarget");
        Object target = targetClass.getConstructor().newInstance();

        // Explicit monitor block must stay unprobed.
        resetProbe(probe);
        Method monitorMethod = targetClass.getMethod("explicitMonitorBlock", int.class);
        assertEquals(3, monitorMethod.invoke(target, -3));
        assertTrue("Expected zero probe events for explicit MONITORENTER method", probeEvents(probe).isEmpty());

        // ACC_SYNCHRONIZED method IS probed and stays thread-safe under 4 concurrent threads.
        resetProbe(probe);
        Method syncMethod = targetClass.getMethod("synchronizedMethod", int.class);
        ExecutorService pool = Executors.newFixedThreadPool(4);
        try {
            List<Callable<Integer>> tasks = List.of(
                    () -> runIterations(syncMethod, target, 25),
                    () -> runIterations(syncMethod, target, 25),
                    () -> runIterations(syncMethod, target, 25),
                    () -> runIterations(syncMethod, target, 25));
            for (Future<Integer> future : pool.invokeAll(tasks)) {
                future.get();
            }
        } finally {
            pool.shutdownNow();
        }
        assertEquals(103, monitorMethod.invoke(target, 0));
        int syncId = MethodIdHash.computeId("fixture/MonitorTarget", "synchronizedMethod", "(I)I");
        long exitCount = probeEvents(probe).stream().filter(e -> e.endsWith(":" + syncId)).count();
        assertEquals("Expected 100 synchronized exits recorded", 100L, exitCount);
    }

    @Test
    public void tryCatchFinallyOverrideThrowsAndRecursionPreservePrecedenceAndSingleExit() throws Exception {
        String source = """
                package fixture;
                public class ControlFlowTarget {
                    public int cleaned = 0;

                    public int innerCatch(boolean shouldThrow) {
                        try {
                            return failOrReturn(shouldThrow, 10);
                        } catch (IllegalStateException e) {
                            return 42;
                        }
                    }

                    public int throwsOut(boolean shouldThrow) {
                        return failOrReturn(shouldThrow, 7);
                    }

                    public int tryFinally(boolean shouldThrow) {
                        try {
                            return failOrReturn(shouldThrow, 21);
                        } finally {
                            cleaned++;
                        }
                    }

                    public int finallyOverride(boolean shouldThrow) {
                        try {
                            return failOrReturn(shouldThrow, 1);
                        } finally {
                            cleaned++;
                            return 99;
                        }
                    }

                    public int factorial(int n) {
                        if (n <= 1) {
                            return Math.max(1, n);
                        }
                        return n * factorial(n - 1);
                    }

                    private static int failOrReturn(boolean shouldThrow, int value) {
                        if (shouldThrow) {
                            throw new IllegalStateException("fail");
                        }
                        return value;
                    }
                }
                """;

        Map<String, byte[]> compiled = BytecodeGoldenHarness.compileJava8(Map.of(
                "io/github/risyadul/lionscope/probe/Probe.java", RECORDING_PROBE_SOURCE,
                "fixture/ControlFlowTarget.java", source));

        byte[] transformed = BytecodeGoldenHarness.transformAndVerify(
                compiled.get("fixture/ControlFlowTarget"),
                cv -> new ProbeClassVisitor(Opcodes.ASM9, cv, ProbeClock.PRECISE, 12, 8000, true),
                compiled);

        BytecodeGoldenHarness.assertMatchesGolden("probe-try-finally-and-exceptions", transformed);

        Map<String, byte[]> runtimeClasses = new LinkedHashMap<>(compiled);
        runtimeClasses.put("fixture/ControlFlowTarget", transformed);
        ClassLoader cl = BytecodeGoldenHarness.loadInMemory(runtimeClasses);
        Class<?> probe = cl.loadClass("io.github.risyadul.lionscope.probe.Probe");
        Class<?> targetClass = cl.loadClass("fixture.ControlFlowTarget");
        Object target = targetClass.getConstructor().newInstance();

        // 1. innerCatch: caught exception returns 42 with exactly 1 exit for innerCatch.
        resetProbe(probe);
        assertEquals(42, targetClass.getMethod("innerCatch", boolean.class).invoke(target, true));
        int innerCatchId = MethodIdHash.computeId("fixture/ControlFlowTarget", "innerCatch", "(Z)I");
        assertEquals(1L, probeEvents(probe).stream().filter(e -> e.endsWith(":" + innerCatchId)).count());

        // 2. throwsOut: uncaught exception runs catch-all exit once and rethrows exact exception.
        resetProbe(probe);
        try {
            targetClass.getMethod("throwsOut", boolean.class).invoke(target, true);
            fail("Expected IllegalStateException");
        } catch (InvocationTargetException e) {
            assertTrue(e.getCause() instanceof IllegalStateException);
            assertEquals("fail", e.getCause().getMessage());
        }
        int throwsOutId = MethodIdHash.computeId("fixture/ControlFlowTarget", "throwsOut", "(Z)I");
        assertEquals(1L, probeEvents(probe).stream().filter(e -> e.endsWith(":" + throwsOutId)).count());

        // 3. tryFinally throwing: finally runs first, then catch-all exit fires once and rethrows.
        resetProbe(probe);
        try {
            targetClass.getMethod("tryFinally", boolean.class).invoke(target, true);
            fail("Expected IllegalStateException");
        } catch (InvocationTargetException e) {
            assertTrue(e.getCause() instanceof IllegalStateException);
        }
        assertEquals(1, targetClass.getField("cleaned").get(target));
        int tryFinallyId = MethodIdHash.computeId("fixture/ControlFlowTarget", "tryFinally", "(Z)I");
        assertEquals(1L, probeEvents(probe).stream().filter(e -> e.endsWith(":" + tryFinallyId)).count());

        // 4. finallyOverride: returns 99 even on throw, with exactly 1 exit recorded.
        resetProbe(probe);
        assertEquals(99, targetClass.getMethod("finallyOverride", boolean.class).invoke(target, true));
        assertEquals(2, targetClass.getField("cleaned").get(target));
        int overrideId = MethodIdHash.computeId("fixture/ControlFlowTarget", "finallyOverride", "(Z)I");
        assertEquals(1L, probeEvents(probe).stream().filter(e -> e.endsWith(":" + overrideId)).count());

        // 5. Recursion: 4 nested calls produce 4 matched entries and 4 exits with LIFO start tokens.
        resetProbe(probe);
        assertEquals(24, targetClass.getMethod("factorial", int.class).invoke(target, 4));
        int factId = MethodIdHash.computeId("fixture/ControlFlowTarget", "factorial", "(I)I");
        List<String> factExits = probeEvents(probe).stream().filter(e -> e.endsWith(":" + factId)).toList();
        assertEquals(4, factExits.size());
        assertEquals("o:104:" + factId, factExits.get(0));
        assertEquals("o:103:" + factId, factExits.get(1));
        assertEquals("o:102:" + factId, factExits.get(2));
        assertEquals("o:101:" + factId, factExits.get(3));
    }

    @Test
    public void lambdasAndInterfaceDefaultMethodsAreProbedCleanly() throws Exception {
        String ifaceSource = """
                package fixture;
                public interface DefaultComputable {
                    int baseValue();

                    default int computeWithLambda(int factor) {
                        java.util.function.IntUnaryOperator op = x -> Math.multiplyExact(x, factor);
                        return op.applyAsInt(baseValue());
                    }
                }
                """;
        String implSource = """
                package fixture;
                public class DefaultImpl implements DefaultComputable {
                    @Override
                    public int baseValue() {
                        return 6;
                    }
                }
                """;

        Map<String, byte[]> compiled = BytecodeGoldenHarness.compileJava8(Map.of(
                "io/github/risyadul/lionscope/probe/Probe.java", RECORDING_PROBE_SOURCE,
                "fixture/DefaultComputable.java", ifaceSource,
                "fixture/DefaultImpl.java", implSource));

        byte[] transformed = BytecodeGoldenHarness.transformAndVerify(
                compiled.get("fixture/DefaultComputable"),
                cv -> new ProbeClassVisitor(Opcodes.ASM9, cv, ProbeClock.PRECISE, 12, 8000, true),
                compiled);

        BytecodeGoldenHarness.assertMatchesGolden("probe-lambdas-and-interface-default", transformed);

        Map<String, byte[]> runtimeClasses = new LinkedHashMap<>(compiled);
        runtimeClasses.put("fixture/DefaultComputable", transformed);
        ClassLoader cl = BytecodeGoldenHarness.loadInMemory(runtimeClasses);
        Class<?> probe = cl.loadClass("io.github.risyadul.lionscope.probe.Probe");
        Class<?> implClass = cl.loadClass("fixture.DefaultImpl");
        Object impl = implClass.getConstructor().newInstance();

        resetProbe(probe);
        assertEquals(42, implClass.getMethod("computeWithLambda", int.class).invoke(impl, 7));
        List<String> events = probeEvents(probe);
        // Both computeWithLambda() and its synthetic lambda$computeWithLambda$0 body were probed!
        long exitCount = events.stream().filter(e -> e.startsWith("o:")).count();
        assertEquals("Expected exits for both default method and lambda body: " + events, 2L, exitCount);
    }

    @Test
    public void filtersComposableTrivialOversizedOptimiserShapesAndEmitsCoarseClock() throws Exception {
        String composerStub = """
                package androidx.compose.runtime;
                public interface Composer {}
                """;
        String source = """
                package fixture;
                import androidx.compose.runtime.Composer;
                public class FilterTarget {
                    private int value = 1;

                    public int trivialGetter() {
                        return value;
                    }

                    public int nonTrivialWork(int x) {
                        return Math.max(value, x);
                    }

                    public void composableBody(String label, Composer composer, int changed) {
                        System.out.println(label + changed);
                    }
                }
                """;

        Map<String, byte[]> compiled = BytecodeGoldenHarness.compileJava8(Map.of(
                "io/github/risyadul/lionscope/probe/Probe.java", RECORDING_PROBE_SOURCE,
                "androidx/compose/runtime/Composer.java", composerStub,
                "fixture/FilterTarget.java", source));

        byte[] transformed = BytecodeGoldenHarness.transformAndVerify(
                compiled.get("fixture/FilterTarget"),
                cv -> new ProbeClassVisitor(Opcodes.ASM9, cv, ProbeClock.COARSE, 12, ProbeConfig.DEFAULT_MAX_INSTRUCTIONS, true),
                compiled);

        BytecodeGoldenHarness.assertMatchesGolden("probe-filters-and-coarse", transformed);

        String disasm = BytecodeGoldenHarness.disassembleNormalized(transformed);
        assertTrue("Expected coarse clock ci()", disasm.contains("INVOKESTATIC io/github/risyadul/lionscope/probe/Probe.ci ()J"));
        assertTrue("Expected coarse clock co()", disasm.contains("INVOKESTATIC io/github/risyadul/lionscope/probe/Probe.co (JI)V"));
        assertFalse("Must not emit precise i() on COARSE clock", disasm.contains("Probe.i ()J"));

        // Verify runtime: trivialGetter and composableBody emit 0 events; nonTrivialWork emits ci/co.
        Map<String, byte[]> runtimeClasses = new LinkedHashMap<>(compiled);
        runtimeClasses.put("fixture/FilterTarget", transformed);
        ClassLoader cl = BytecodeGoldenHarness.loadInMemory(runtimeClasses);
        Class<?> probe = cl.loadClass("io.github.risyadul.lionscope.probe.Probe");
        Class<?> targetClass = cl.loadClass("fixture.FilterTarget");
        Object target = targetClass.getConstructor().newInstance();

        resetProbe(probe);
        assertEquals(1, targetClass.getMethod("trivialGetter").invoke(target));
        assertTrue("Trivial getter must not emit probe events", probeEvents(probe).isEmpty());

        Class<?> composerClass = cl.loadClass("androidx.compose.runtime.Composer");
        targetClass.getMethod("composableBody", String.class, composerClass, int.class).invoke(target, "hi", null, 0);
        assertTrue("@Composable method must not emit probe events", probeEvents(probe).isEmpty());

        assertEquals(9, targetClass.getMethod("nonTrivialWork", int.class).invoke(target, 9));
        int workId = MethodIdHash.computeId("fixture/FilterTarget", "nonTrivialWork", "(I)I");
        List<String> events = probeEvents(probe);
        assertEquals(List.of("ci:101", "co:101:" + workId), events);

        // Synthetic optimiser-only shapes and >8000-insn method must stay untouched.
        byte[] optimiserClass = buildOptimiserAndOversizedClass();
        byte[] optimiserOut = BytecodeGoldenHarness.transformAndVerify(
                optimiserClass,
                cv -> new ProbeClassVisitor(Opcodes.ASM9, cv, ProbeClock.PRECISE, 12, 8000, true),
                compiled);
        String optDisasm = BytecodeGoldenHarness.disassembleNormalized(optimiserOut);
        assertFalse("Optimiser shapes and >8000-insn method must stay unprobed:\n" + optDisasm,
                optDisasm.contains("io/github/risyadul/lionscope/probe/Probe"));
    }

    @Test
    public void suspendStateMachineShapeEmitsOneProbePairPerResumption() throws Exception {
        // Simulates the Kotlin suspend state-machine bytecode shape (switch on label, COROUTINE_SUSPENDED return,
        // re-entry on resume) and verifies one probe pair per resumption + golden snapshot.
        String source = """
                package fixture;
                public class SuspendShapeTarget {
                    public static final Object COROUTINE_SUSPENDED = new Object();

                    public static final class ContinuationState {
                        public int label = 0;
                        public int acc = 0;
                    }

                    public Object fetch(ContinuationState cont) {
                        switch (cont.label) {
                            case 0:
                                cont.acc = Math.max(10, cont.acc + 10);
                                cont.label = 1;
                                return COROUTINE_SUSPENDED;
                            case 1:
                                cont.acc = Math.addExact(cont.acc, 20);
                                cont.label = 2;
                                return COROUTINE_SUSPENDED;
                            case 2:
                                return Integer.valueOf(cont.acc + 12);
                            default:
                                throw new IllegalStateException("resume with invalid label");
                        }
                    }
                }
                """;

        Map<String, byte[]> compiled = BytecodeGoldenHarness.compileJava8(Map.of(
                "io/github/risyadul/lionscope/probe/Probe.java", RECORDING_PROBE_SOURCE,
                "fixture/SuspendShapeTarget.java", source));

        byte[] transformed = BytecodeGoldenHarness.transformAndVerify(
                compiled.get("fixture/SuspendShapeTarget"),
                cv -> new ProbeClassVisitor(Opcodes.ASM9, cv, ProbeClock.PRECISE, 12, 8000, true),
                compiled);

        BytecodeGoldenHarness.assertMatchesGolden("probe-suspend-shape", transformed);

        Map<String, byte[]> runtimeClasses = new LinkedHashMap<>(compiled);
        runtimeClasses.put("fixture/SuspendShapeTarget", transformed);
        ClassLoader cl = BytecodeGoldenHarness.loadInMemory(runtimeClasses);
        Class<?> probe = cl.loadClass("io.github.risyadul.lionscope.probe.Probe");
        Class<?> targetClass = cl.loadClass("fixture.SuspendShapeTarget");
        Class<?> stateClass = cl.loadClass("fixture.SuspendShapeTarget$ContinuationState");
        Object target = targetClass.getConstructor().newInstance();
        Object state = stateClass.getConstructor().newInstance();
        Object suspended = targetClass.getField("COROUTINE_SUSPENDED").get(null);
        Method fetch = targetClass.getMethod("fetch", stateClass);

        resetProbe(probe);
        assertEquals(suspended, fetch.invoke(target, state));
        assertEquals(suspended, fetch.invoke(target, state));
        assertEquals(42, fetch.invoke(target, state));

        int fetchId = MethodIdHash.computeId(
                "fixture/SuspendShapeTarget", "fetch", "(Lfixture/SuspendShapeTarget$ContinuationState;)Ljava/lang/Object;");
        long exitCount = probeEvents(probe).stream().filter(e -> e.endsWith(":" + fetchId)).count();
        assertEquals("Expected one probe exit per suspend resumption (3 segments)", 3L, exitCount);
    }

    private static byte[] buildMultiSuperConstructorClass() {
        ClassWriter cw = new ClassWriter(ClassWriter.COMPUTE_FRAMES);
        cw.visit(Opcodes.V1_8, Opcodes.ACC_PUBLIC, "fixture/MultiSuperCtor", null, "fixture/BaseHolder", null);
        MethodVisitor mv = cw.visitMethod(Opcodes.ACC_PUBLIC, "<init>", "(Z)V", null, null);
        mv.visitCode();
        Label elseLabel = new Label();
        Label doneLabel = new Label();
        mv.visitVarInsn(Opcodes.ILOAD, 1);
        mv.visitJumpInsn(Opcodes.IFEQ, elseLabel);
        mv.visitVarInsn(Opcodes.ALOAD, 0);
        mv.visitLdcInsn("a");
        mv.visitMethodInsn(Opcodes.INVOKESPECIAL, "fixture/BaseHolder", "<init>", "(Ljava/lang/String;)V", false);
        mv.visitJumpInsn(Opcodes.GOTO, doneLabel);
        mv.visitLabel(elseLabel);
        mv.visitVarInsn(Opcodes.ALOAD, 0);
        mv.visitLdcInsn("b");
        mv.visitMethodInsn(Opcodes.INVOKESPECIAL, "fixture/BaseHolder", "<init>", "(Ljava/lang/String;)V", false);
        mv.visitLabel(doneLabel);
        mv.visitInsn(Opcodes.RETURN);
        mv.visitMaxs(0, 0);
        mv.visitEnd();
        cw.visitEnd();
        return cw.toByteArray();
    }

    private static byte[] buildOptimiserAndOversizedClass() {
        ClassWriter cw = new ClassWriter(ClassWriter.COMPUTE_FRAMES);
        cw.visit(Opcodes.V1_8, Opcodes.ACC_PUBLIC, "fixture/OptimiserShapes", null, "java/lang/Object", null);

        // 1. Argument slot reuse (ISTORE 0 in static method)
        MethodVisitor argReuse = cw.visitMethod(
                Opcodes.ACC_PUBLIC | Opcodes.ACC_STATIC, "reuseArg", "(I)I", null, null);
        argReuse.visitCode();
        argReuse.visitVarInsn(Opcodes.ILOAD, 0);
        argReuse.visitMethodInsn(Opcodes.INVOKESTATIC, "java/lang/Math", "abs", "(I)I", false);
        argReuse.visitVarInsn(Opcodes.ISTORE, 0);
        argReuse.visitVarInsn(Opcodes.ILOAD, 0);
        argReuse.visitInsn(Opcodes.IRETURN);
        argReuse.visitMaxs(0, 0);
        argReuse.visitEnd();

        // 2. Uninitialised NEW stored in local without immediate DUP
        MethodVisitor uninitNew = cw.visitMethod(
                Opcodes.ACC_PUBLIC | Opcodes.ACC_STATIC, "uninitLocal", "()Ljava/lang/Object;", null, null);
        uninitNew.visitCode();
        uninitNew.visitTypeInsn(Opcodes.NEW, "java/lang/Object");
        uninitNew.visitVarInsn(Opcodes.ASTORE, 0);
        uninitNew.visitVarInsn(Opcodes.ALOAD, 0);
        uninitNew.visitMethodInsn(Opcodes.INVOKESPECIAL, "java/lang/Object", "<init>", "()V", false);
        uninitNew.visitVarInsn(Opcodes.ALOAD, 0);
        uninitNew.visitInsn(Opcodes.ARETURN);
        uninitNew.visitMaxs(0, 0);
        uninitNew.visitEnd();

        // 3. Method over 8000 real instructions
        MethodVisitor oversized = cw.visitMethod(
                Opcodes.ACC_PUBLIC | Opcodes.ACC_STATIC, "oversized", "()I", null, null);
        oversized.visitCode();
        oversized.visitInsn(Opcodes.ICONST_0);
        for (int i = 0; i < 8001; i++) {
            oversized.visitInsn(Opcodes.NOP);
        }
        oversized.visitInsn(Opcodes.IRETURN);
        oversized.visitMaxs(0, 0);
        oversized.visitEnd();

        cw.visitEnd();
        return cw.toByteArray();
    }

    private static int runIterations(Method method, Object target, int count) throws Exception {
        int last = 0;
        for (int i = 0; i < count; i++) {
            last = (Integer) method.invoke(target, 1);
        }
        return last;
    }

    private static void resetProbe(Class<?> probe) throws Exception {
        probe.getMethod("reset").invoke(null);
    }

    @SuppressWarnings("unchecked")
    private static List<String> probeEvents(Class<?> probe) throws Exception {
        return List.copyOf((List<String>) probe.getField("EVENTS").get(null));
    }
}
