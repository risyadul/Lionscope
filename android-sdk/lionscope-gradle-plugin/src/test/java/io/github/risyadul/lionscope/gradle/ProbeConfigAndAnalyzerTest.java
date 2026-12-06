package io.github.risyadul.lionscope.gradle;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertSame;
import static org.junit.Assert.assertTrue;
import static org.junit.Assert.fail;

import com.android.build.api.instrumentation.ClassContext;
import com.android.build.api.instrumentation.ClassData;
import com.android.build.api.instrumentation.InstrumentationContext;
import io.github.risyadul.lionscope.gradle.probes.BoundaryIndex;
import io.github.risyadul.lionscope.gradle.probes.ProbeClassVisitor;
import io.github.risyadul.lionscope.gradle.probes.ProbeClassVisitorFactory;
import io.github.risyadul.lionscope.gradle.probes.ProbeClock;
import io.github.risyadul.lionscope.gradle.probes.ProbeConfig;
import io.github.risyadul.lionscope.gradle.probes.ProbeMethodAdapter;
import io.github.risyadul.lionscope.gradle.probes.ProbeMethodAnalyzer;
import io.github.risyadul.lionscope.gradle.probes.ProbeParameters;
import java.io.File;
import java.nio.file.Path;
import java.util.List;
import java.util.Map;
import java.util.Set;
import org.gradle.api.Project;
import org.gradle.api.provider.Property;
import org.gradle.testfixtures.ProjectBuilder;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;
import org.objectweb.asm.ClassVisitor;
import org.objectweb.asm.ClassWriter;
import org.objectweb.asm.Label;
import org.objectweb.asm.MethodVisitor;
import org.objectweb.asm.Opcodes;
import org.objectweb.asm.tree.AbstractInsnNode;
import org.objectweb.asm.tree.ClassNode;
import org.objectweb.asm.tree.MethodInsnNode;
import org.objectweb.asm.tree.MethodNode;
import org.objectweb.asm.tree.VarInsnNode;

/**
 * Unit tests for {@link ProbeConfig}, {@link ProbeMethodAnalyzer}, and {@link ProbeClassVisitorFactory}.
 */
public class ProbeConfigAndAnalyzerTest {

    @Rule
    public TemporaryFolder tmp = new TemporaryFolder();

    @Test
    public void extendedAndBoundaryScopesAreActiveAndEnforceSkipAndBoundaryPlans() {
        LibraryTable libs = sampleLibraryTable();
        ProbeConfig extended = new ProbeConfig(
                MethodScope.EXTENDED,
                Set.of("com.partner.sdk"),
                Set.of("com.thirdparty.noisy"),
                Set.of("androidx.room", "okio.internal"),
                12,
                8000,
                true,
                libs);

        // App & include -> ALL_PRECISE
        assertEquals(ProbeConfig.ClassProbePlan.ALL_PRECISE, extended.resolveClassPlan("com.example.app.MainActivity"));
        assertEquals(ProbeConfig.ClassProbePlan.ALL_PRECISE, extended.resolveClassPlan("com.partner.sdk.Client"));
        // Non-skipped external library -> COARSE_WITH_PRECISE_BOUNDARIES (coarse for general, precise for boundaries)
        assertEquals(
                ProbeConfig.ClassProbePlan.COARSE_WITH_PRECISE_BOUNDARIES,
                extended.resolveClassPlan("okhttp3.OkHttpClient"));
        assertEquals(
                ProbeConfig.ClassProbePlan.COARSE_WITH_PRECISE_BOUNDARIES,
                extended.resolveClassPlan("kotlinx.serialization.json.Json"));
        // Extended skip list (androidx.*, com.google.android.material.*, com.google.protobuf.*, okio.*)
        // always skips unless opted into deep.
        assertEquals(ProbeConfig.ClassProbePlan.SKIP, extended.resolveClassPlan("androidx.compose.ui.Modifier"));
        assertEquals(ProbeConfig.ClassProbePlan.SKIP, extended.resolveClassPlan("androidx.work.impl.WorkManagerInitializer"));
        assertEquals(
                ProbeConfig.ClassProbePlan.SKIP,
                extended.resolveClassPlan("com.google.android.material.shape.MaterialShapeDrawable"));
        assertEquals(ProbeConfig.ClassProbePlan.SKIP, extended.resolveClassPlan("com.google.protobuf.MessageLite"));
        assertEquals(ProbeConfig.ClassProbePlan.SKIP, extended.resolveClassPlan("okio.Buffer"));
        // Base skip list always skips
        assertEquals(ProbeConfig.ClassProbePlan.SKIP, extended.resolveClassPlan("kotlin.collections.MapsKt"));
        assertEquals(ProbeConfig.ClassProbePlan.SKIP, extended.resolveClassPlan("androidx.collection.ArrayMap"));
        // deep overrides extended skip list on ALL_COARSE (including com.google.android.material)
        assertEquals(ProbeConfig.ClassProbePlan.ALL_COARSE, extended.resolveClassPlan("androidx.room.RoomDatabase"));
        assertEquals(ProbeConfig.ClassProbePlan.ALL_COARSE, extended.resolveClassPlan("okio.internal.BufferKt"));
        ProbeConfig extendedDeepMaterial = new ProbeConfig(
                MethodScope.EXTENDED,
                Set.of(),
                Set.of(),
                Set.of("com.google.android.material"),
                12,
                8000,
                true,
                libs);
        assertEquals(
                ProbeConfig.ClassProbePlan.ALL_COARSE,
                extendedDeepMaterial.resolveClassPlan("com.google.android.material.shape.MaterialShapeDrawable"));
        // exclude always skips
        assertEquals(ProbeConfig.ClassProbePlan.SKIP, extended.resolveClassPlan("com.thirdparty.noisy.Spam"));
        // Skip list wins over include
        ProbeConfig includeOnExtendedSkip = new ProbeConfig(
                MethodScope.EXTENDED,
                Set.of("androidx.work", "com.google.android.material", "com.google.protobuf", "okio"),
                Set.of(),
                Set.of(),
                12,
                8000,
                true,
                libs);
        assertEquals(ProbeConfig.ClassProbePlan.SKIP, includeOnExtendedSkip.resolveClassPlan("androidx.work.Worker"));
        assertEquals(
                ProbeConfig.ClassProbePlan.SKIP,
                includeOnExtendedSkip.resolveClassPlan("com.google.android.material.button.MaterialButton"));
        assertEquals(ProbeConfig.ClassProbePlan.SKIP, includeOnExtendedSkip.resolveClassPlan("com.google.protobuf.Any"));
        assertEquals(ProbeConfig.ClassProbePlan.SKIP, includeOnExtendedSkip.resolveClassPlan("okio.BufferedSource"));
        // ALL scope drops the extended skips (including com.google.android.material)
        ProbeConfig allScope = new ProbeConfig(
                MethodScope.ALL,
                Set.of(),
                Set.of(),
                Set.of(),
                12,
                8000,
                true,
                libs);
        assertEquals(
                ProbeConfig.ClassProbePlan.COARSE_WITH_PRECISE_BOUNDARIES,
                allScope.resolveClassPlan("com.google.android.material.shape.MaterialShapeDrawable"));

        // BOUNDARY scope: app/include -> ALL_PRECISE, non-base-skipped libraries -> BOUNDARY_ONLY_PRECISE,
        // base skips -> SKIP, deep -> ALL_COARSE.
        ProbeConfig boundary = new ProbeConfig(
                MethodScope.BOUNDARY,
                Set.of("com.partner.sdk"),
                Set.of("com.thirdparty.noisy"),
                Set.of("androidx.collection"),
                12,
                8000,
                true,
                libs);
        assertEquals(ProbeConfig.ClassProbePlan.ALL_PRECISE, boundary.resolveClassPlan("com.example.app.MainActivity"));
        assertEquals(ProbeConfig.ClassProbePlan.ALL_PRECISE, boundary.resolveClassPlan("com.partner.sdk.Client"));
        assertEquals(
                ProbeConfig.ClassProbePlan.BOUNDARY_ONLY_PRECISE,
                boundary.resolveClassPlan("okhttp3.OkHttpClient"));
        assertEquals(
                ProbeConfig.ClassProbePlan.BOUNDARY_ONLY_PRECISE,
                boundary.resolveClassPlan("androidx.room.RoomDatabase"));
        assertEquals(ProbeConfig.ClassProbePlan.ALL_COARSE, boundary.resolveClassPlan("androidx.collection.ArrayMap"));
        assertEquals(ProbeConfig.ClassProbePlan.SKIP, boundary.resolveClassPlan("kotlin.Unit"));
        assertEquals(ProbeConfig.ClassProbePlan.SKIP, boundary.resolveClassPlan("com.thirdparty.noisy.Worker"));
        assertEquals(ProbeConfig.ClassProbePlan.SKIP, boundary.resolveClassPlan("io.github.risyadul.lionscope.probe.Probe"));
    }

    @Test
    public void boundaryIndexMatchesAndroidProviderJdkTasksAndCovariantInitializerAndCallable() throws Exception {
        // Build a minimal synthetic boot JAR containing android/content/ContentProvider, Runnable, Callable, Thread, TimerTask.
        File bootJar = tmp.newFile("synthetic-android.jar");
        try (java.util.jar.JarOutputStream jos =
                new java.util.jar.JarOutputStream(java.nio.file.Files.newOutputStream(bootJar.toPath()))) {
            writeStubClass(jos, "android/content/ContentProvider", cw -> {
                cw.visitMethod(Opcodes.ACC_PUBLIC | Opcodes.ACC_ABSTRACT, "onCreate", "()Z", null, null).visitEnd();
                cw.visitMethod(Opcodes.ACC_PUBLIC, "attachInfo", "(Landroid/content/Context;Landroid/content/pm/ProviderInfo;)V", null, null).visitEnd();
                cw.visitMethod(Opcodes.ACC_PUBLIC | Opcodes.ACC_FINAL, "getContext", "()Landroid/content/Context;", null, null).visitEnd();
                cw.visitMethod(Opcodes.ACC_PRIVATE, "secret", "()V", null, null).visitEnd();
                cw.visitMethod(Opcodes.ACC_PUBLIC | Opcodes.ACC_STATIC, "staticHelper", "()V", null, null).visitEnd();
            });
            writeStubClass(jos, "java/lang/Runnable", cw ->
                    cw.visitMethod(Opcodes.ACC_PUBLIC | Opcodes.ACC_ABSTRACT, "run", "()V", null, null).visitEnd());
            writeStubClass(jos, "java/util/concurrent/Callable", cw ->
                    cw.visitMethod(Opcodes.ACC_PUBLIC | Opcodes.ACC_ABSTRACT, "call", "()Ljava/lang/Object;", null, null).visitEnd());
            writeStubClass(jos, "java/lang/Thread", cw ->
                    cw.visitMethod(Opcodes.ACC_PUBLIC, "run", "()V", null, null).visitEnd());
            writeStubClass(jos, "java/util/TimerTask", cw ->
                    cw.visitMethod(Opcodes.ACC_PUBLIC | Opcodes.ACC_ABSTRACT, "run", "()V", null, null).visitEnd());
            writeStubClass(jos, "java/util/HashMap", cw ->
                    cw.visitMethod(Opcodes.ACC_PUBLIC, "get", "(Ljava/lang/Object;)Ljava/lang/Object;", null, null).visitEnd());
        }

        BoundaryIndex index = BoundaryIndex.forBootClasspath(List.of(bootJar));
        // Overridable methods from ContentProvider indexed; final/private/static excluded.
        assertTrue(index.methodsForType("android.content.ContentProvider").contains("onCreate()Z"));
        assertTrue(index.methodsForType("android.content.ContentProvider")
                .contains("attachInfo(Landroid/content/Context;Landroid/content/pm/ProviderInfo;)V"));
        assertFalse(index.methodsForType("android.content.ContentProvider").contains("getContext()Landroid/content/Context;"));
        assertFalse(index.methodsForType("android.content.ContentProvider").contains("secret()V"));
        assertFalse(index.methodsForType("android.content.ContentProvider").contains("staticHelper()V"));
        // Non-boundary JDK class is ignored.
        assertTrue(index.methodsForType("java.util.HashMap").isEmpty());
        // Built-in androidx.startup.Initializer is always present.
        assertTrue(index.methodsForType("androidx.startup.Initializer")
                .contains("create(Landroid/content/Context;)Ljava/lang/Object;"));
        assertTrue(index.methodsForType("androidx.startup.Initializer").contains("dependencies()Ljava/util/List;"));

        // Covariant return on Initializer<MySdk>.create(Context) and Callable<String>.call().
        BoundaryIndex.BoundaryMatcher initMatcher = index.matcherForSupertypes(
                List.of("java.lang.Object"), List.of("androidx.startup.Initializer"));
        assertFalse(initMatcher.isEmpty());
        assertTrue(initMatcher.matches(Opcodes.ACC_PUBLIC, "create", "(Landroid/content/Context;)Lcom/vendor/MySdk;"));
        assertTrue(initMatcher.matches(Opcodes.ACC_PUBLIC, "create", "(Landroid/content/Context;)Ljava/lang/Object;"));
        assertTrue(initMatcher.matches(Opcodes.ACC_PUBLIC, "dependencies", "()Ljava/util/List;"));
        assertFalse(initMatcher.matches(Opcodes.ACC_PUBLIC, "internalHelper", "()V"));
        assertFalse(initMatcher.matches(Opcodes.ACC_PRIVATE, "create", "(Landroid/content/Context;)Lcom/vendor/MySdk;"));
        assertFalse(initMatcher.matches(Opcodes.ACC_PUBLIC | Opcodes.ACC_STATIC, "create", "(Landroid/content/Context;)Lcom/vendor/MySdk;"));
        assertFalse(initMatcher.matches(Opcodes.ACC_PUBLIC, "<init>", "()V"));

        BoundaryIndex.BoundaryMatcher callableMatcher = index.matcherForSupertypes(
                List.of("java.lang.Object"), List.of("java.util.concurrent.Callable"));
        assertTrue(callableMatcher.matches(Opcodes.ACC_PUBLIC, "call", "()Ljava/lang/String;"));
        assertTrue(callableMatcher.matches(Opcodes.ACC_PUBLIC, "call", "()Ljava/lang/Object;"));
        assertFalse(callableMatcher.matches(Opcodes.ACC_PUBLIC, "call", "()V"));

        // Verify ProbeClassVisitor upgrades boundary method to PRECISE and keeps helper on COARSE (in extended)
        // or skips helper (in boundary).
        ClassWriter cw = new ClassWriter(ClassWriter.COMPUTE_FRAMES);
        cw.visit(Opcodes.V1_8, Opcodes.ACC_PUBLIC, "com/vendor/SdkInit", null, "java/lang/Object", new String[] {"androidx/startup/Initializer"});
        MethodVisitor createMv = cw.visitMethod(Opcodes.ACC_PUBLIC, "create", "(Landroid/content/Context;)Ljava/lang/String;", null, null);
        createMv.visitCode();
        createMv.visitMethodInsn(Opcodes.INVOKESTATIC, "java/lang/System", "nanoTime", "()J", false);
        createMv.visitInsn(Opcodes.POP2);
        createMv.visitLdcInsn("sdk");
        createMv.visitInsn(Opcodes.ARETURN);
        createMv.visitMaxs(2, 2);
        createMv.visitEnd();
        MethodVisitor helperMv = cw.visitMethod(Opcodes.ACC_PUBLIC, "helper", "()J", null, null);
        helperMv.visitCode();
        helperMv.visitMethodInsn(Opcodes.INVOKESTATIC, "java/lang/System", "nanoTime", "()J", false);
        helperMv.visitInsn(Opcodes.LRETURN);
        helperMv.visitMaxs(2, 1);
        helperMv.visitEnd();
        cw.visitEnd();
        byte[] input = cw.toByteArray();

        Map<String, byte[]> verifyMap = Map.of("io/github/risyadul/lionscope/probe/Probe", minimalProbeStub());
        byte[] extendedOut = BytecodeGoldenHarness.transformAndVerify(
                input,
                v -> new ProbeClassVisitor(Opcodes.ASM9, v, ProbeClock.COARSE, initMatcher, 12, 8000, true),
                verifyMap);
        String extDisasm = BytecodeGoldenHarness.disassembleNormalized(extendedOut);
        assertTrue("Extended boundary method must use Probe.i/o:\n" + extDisasm,
                extDisasm.contains("INVOKESTATIC io/github/risyadul/lionscope/probe/Probe.i ()J")
                        && extDisasm.contains("INVOKESTATIC io/github/risyadul/lionscope/probe/Probe.o (JI)V"));
        assertTrue("Extended non-boundary library method must use Probe.ci/co:\n" + extDisasm,
                extDisasm.contains("INVOKESTATIC io/github/risyadul/lionscope/probe/Probe.ci ()J")
                        && extDisasm.contains("INVOKESTATIC io/github/risyadul/lionscope/probe/Probe.co (JI)V"));

        byte[] boundaryOut = BytecodeGoldenHarness.transformAndVerify(
                input,
                v -> new ProbeClassVisitor(Opcodes.ASM9, v, ProbeClock.NONE, initMatcher, 12, 8000, true),
                verifyMap);
        String bndDisasm = BytecodeGoldenHarness.disassembleNormalized(boundaryOut);
        assertTrue("Boundary method must use Probe.i/o:\n" + bndDisasm,
                bndDisasm.contains("INVOKESTATIC io/github/risyadul/lionscope/probe/Probe.i ()J")
                        && bndDisasm.contains("INVOKESTATIC io/github/risyadul/lionscope/probe/Probe.o (JI)V"));
        assertFalse("Boundary scope must NOT probe non-boundary helper with coarse clock:\n" + bndDisasm,
                bndDisasm.contains("Probe.ci"));
    }

    private static void writeStubClass(
            java.util.jar.JarOutputStream jos,
            String internalName,
            java.util.function.Consumer<ClassWriter> methods)
            throws Exception {
        ClassWriter cw = new ClassWriter(0);
        cw.visit(Opcodes.V1_8, Opcodes.ACC_PUBLIC, internalName, null, "java/lang/Object", null);
        methods.accept(cw);
        cw.visitEnd();
        jos.putNextEntry(new java.util.jar.JarEntry(internalName + ".class"));
        jos.write(cw.toByteArray());
        jos.closeEntry();
    }

    @Test
    public void allScopeRespectsOwnSdkBaseSkipIncludeExcludeDeepAndClockSelection() {
        LibraryTable libs = sampleLibraryTable();
        ProbeConfig config = new ProbeConfig(
                MethodScope.ALL,
                Set.of("com.partner.sdk.", "io.github.risyadul.lionscope"),
                Set.of("com.example.noisy", "okhttp3.internal.ws."),
                Set.of("androidx.collection", "io.github.risyadul.lionscope.probe"),
                12,
                8000,
                true,
                libs);

        // Lionscope's own SDK classes are NEVER probed even if named in include or deep.
        assertEquals(ProbeClock.NONE, config.resolveClock("io.github.risyadul.lionscope.Lionscope"));
        assertEquals(ProbeClock.NONE, config.resolveClock("io.github.risyadul.lionscope.LionscopeRuntime"));
        assertEquals(ProbeClock.NONE, config.resolveClock("io.github.risyadul.lionscope.probe.Probe"));
        assertEquals(ProbeClock.NONE, config.resolveClock("io.github.risyadul.lionscope.hooks.OkHttpHooks"));
        assertEquals(ProbeClock.NONE, config.resolveClock("io.github.risyadul.lionscope.internal.LionscopeLibraries"));

        // Sibling sample app package IS probed on precise clock.
        assertEquals(ProbeClock.PRECISE, config.resolveClock("io.github.risyadul.lionscope.sample.MainActivity"));

        // App / local project classes (not in LibraryTable) use precise clock.
        assertEquals(ProbeClock.PRECISE, config.resolveClock("com.example.app.HomeViewModel"));

        // External library classes use coarse clock unless explicitly included.
        assertEquals(ProbeClock.COARSE, config.resolveClock("okhttp3.OkHttpClient"));
        assertEquals(ProbeClock.COARSE, config.resolveClock("androidx.room.RoomDatabase"));
        assertEquals(ProbeClock.COARSE, config.resolveClock("kotlinx.serialization.json.Json"));
        assertEquals(ProbeClock.COARSE, config.resolveClock("androidx.compose.ui.Modifier"));

        // include promotes external library package to precise clock.
        assertEquals(ProbeClock.PRECISE, config.resolveClock("com.partner.sdk.Client"));

        // exclude skips exact package prefix and inner classes without matching sibling prefixes.
        assertEquals(ProbeClock.NONE, config.resolveClock("com.example.noisy.Spammer"));
        assertEquals(ProbeClock.NONE, config.resolveClock("com.example.noisy.Spammer$1"));
        assertEquals(ProbeClock.PRECISE, config.resolveClock("com.example.noisier.KeepMe"));
        assertEquals(ProbeClock.NONE, config.resolveClock("okhttp3.internal.ws.RealWebSocket"));
        assertEquals(ProbeClock.COARSE, config.resolveClock("okhttp3.internal.http.BridgeInterceptor"));

        // Base skip list always skips unless opted into deep.
        assertEquals(ProbeClock.NONE, config.resolveClock("java.lang.String"));
        assertEquals(ProbeClock.NONE, config.resolveClock("javax.net.ssl.SSLSocket"));
        assertEquals(ProbeClock.NONE, config.resolveClock("sun.misc.Unsafe"));
        assertEquals(ProbeClock.NONE, config.resolveClock("kotlin.collections.MapsKt"));
        assertEquals(ProbeClock.NONE, config.resolveClock("kotlinx.coroutines.BuildersKt"));
        assertEquals(ProbeClock.NONE, config.resolveClock("androidx.compose.runtime.ComposerImpl"));

        // deep overrides the base skip list using the coarse clock.
        assertEquals(ProbeClock.COARSE, config.resolveClock("androidx.collection.ArrayMap"));

        // exclude wins even over deep.
        ProbeConfig excludeOverDeep = new ProbeConfig(
                MethodScope.ALL,
                Set.of(),
                Set.of("androidx.collection.ArrayMap"),
                Set.of("androidx.collection"),
                12,
                8000,
                true,
                libs);
        assertEquals(ProbeClock.NONE, excludeOverDeep.resolveClock("androidx.collection.ArrayMap"));
        assertEquals(ProbeClock.NONE, excludeOverDeep.resolveClock("androidx.collection.ArrayMap$KeySet"));
        assertEquals(ProbeClock.COARSE, excludeOverDeep.resolveClock("androidx.collection.LruCache"));

        // Base skip list wins over include; only deep can opt base-skipped packages in (on coarse clock).
        ProbeConfig includeOnBaseSkip = new ProbeConfig(
                MethodScope.ALL,
                Set.of("kotlin.collections", "java.lang", "kotlinx.coroutines"),
                Set.of(),
                Set.of("androidx.collection"),
                12,
                8000,
                true,
                libs);
        assertEquals(ProbeClock.NONE, includeOnBaseSkip.resolveClock("kotlin.collections.MapsKt"));
        assertEquals(ProbeClock.NONE, includeOnBaseSkip.resolveClock("java.lang.StringBuilder"));
        assertEquals(ProbeClock.NONE, includeOnBaseSkip.resolveClock("kotlinx.coroutines.BuildersKt"));
        assertEquals(ProbeClock.COARSE, includeOnBaseSkip.resolveClock("androidx.collection.ArrayMap"));
    }

    @Test
    public void constructorAdviceAdapterThrowFallsBackToUntouchedConstructor() {
        // Synthetic <init> whose pre-super() POP underflows AdviceAdapter's empty simulated stack frame.
        ClassNode input = new ClassNode();
        input.visit(Opcodes.V1_8, Opcodes.ACC_PUBLIC, "com/example/app/WeirdCtor", null, "java/lang/Object", null);
        MethodNode ctor = new MethodNode(Opcodes.ASM9, Opcodes.ACC_PUBLIC, "<init>", "()V", null, null);
        ctor.visitCode();
        ctor.visitInsn(Opcodes.POP);
        ctor.visitVarInsn(Opcodes.ALOAD, 0);
        ctor.visitMethodInsn(Opcodes.INVOKESPECIAL, "java/lang/Object", "<init>", "()V", false);
        ctor.visitInsn(Opcodes.RETURN);
        ctor.visitMaxs(1, 1);
        ctor.visitEnd();
        input.methods.add(ctor);

        assertEquals(
                "Fixture must pass analyzer so ProbeClassVisitor enters constructor transform",
                ProbeMethodAnalyzer.Decision.INSTRUMENT,
                ProbeMethodAnalyzer.analyze(ctor, 12, 8000, true));

        // Prove AdviceAdapter genuinely throws on this constructor shape.
        try {
            ProbeMethodAdapter.findConstructorSuperCallIndex(Opcodes.ASM9, ctor);
            fail("Expected AdviceAdapter to throw RuntimeException on empty-stack pre-super() POP");
        } catch (RuntimeException expected) {
            // Expected: AdviceAdapter's stackFrame underflow.
        }

        // ProbeClassVisitor must catch the RuntimeException and emit the untouched constructor.
        ClassNode output = new ClassNode();
        input.accept(new ProbeClassVisitor(Opcodes.ASM9, output, ProbeClock.PRECISE, 12, 8000, true));
        assertEquals(1, output.methods.size());
        MethodNode outCtor = output.methods.get(0);
        boolean sawSuper = false;
        for (AbstractInsnNode insn = outCtor.instructions.getFirst(); insn != null; insn = insn.getNext()) {
            if (insn instanceof MethodInsnNode m) {
                assertFalse("Fallback constructor must not contain Probe calls", ProbeMethodAdapter.PROBE_OWNER.equals(m.owner));
                if ("java/lang/Object".equals(m.owner) && "<init>".equals(m.name)) {
                    sawSuper = true;
                }
            }
        }
        assertTrue("Fallback constructor must preserve original super() call", sawSuper);
    }

    @Test
    public void probeTransformPreservesOriginalLocalSlotIndicesForMethodsAndConstructors() throws Exception {
        // Downstream bytecode plugins (e.g. Sentry's OkHttp ResponseWithInterceptorChainMethodVisitor)
        // can hardcode fixed local indices such as aload_1. Probing must never renumber original locals.
        ClassWriter cw = new ClassWriter(ClassWriter.COMPUTE_FRAMES);
        cw.visit(Opcodes.V1_8, Opcodes.ACC_PUBLIC, "com/example/app/LocalSlotTarget", null, "java/lang/Object", null);

        // Constructor: this=0, local String at slot 1
        MethodVisitor ctor = cw.visitMethod(Opcodes.ACC_PUBLIC, "<init>", "()V", null, null);
        ctor.visitCode();
        ctor.visitVarInsn(Opcodes.ALOAD, 0);
        ctor.visitMethodInsn(Opcodes.INVOKESPECIAL, "java/lang/Object", "<init>", "()V", false);
        ctor.visitLdcInsn("init");
        ctor.visitVarInsn(Opcodes.ASTORE, 1);
        ctor.visitVarInsn(Opcodes.ALOAD, 1);
        ctor.visitMethodInsn(Opcodes.INVOKEVIRTUAL, "java/lang/String", "length", "()I", false);
        ctor.visitInsn(Opcodes.POP);
        ctor.visitInsn(Opcodes.RETURN);
        ctor.visitMaxs(2, 2);
        ctor.visitEnd();

        // Regular method: this=0, local Object list at slot 1 (same layout as RealCall.getResponseWithInterceptorChain)
        MethodVisitor work = cw.visitMethod(Opcodes.ACC_PUBLIC, "work", "()Ljava/lang/String;", null, null);
        work.visitCode();
        work.visitLdcInsn("value");
        work.visitVarInsn(Opcodes.ASTORE, 1);
        work.visitVarInsn(Opcodes.ALOAD, 1);
        work.visitMethodInsn(Opcodes.INVOKEVIRTUAL, "java/lang/String", "trim", "()Ljava/lang/String;", false);
        work.visitInsn(Opcodes.ARETURN);
        work.visitMaxs(2, 2);
        work.visitEnd();
        cw.visitEnd();

        Map<String, byte[]> verifyMap = Map.of("io/github/risyadul/lionscope/probe/Probe", minimalProbeStub());
        byte[] transformed = BytecodeGoldenHarness.transformAndVerify(
                cw.toByteArray(),
                v -> new ProbeClassVisitor(Opcodes.ASM9, v, ProbeClock.COARSE, 12, 8000, true),
                verifyMap);

        ClassNode out = new ClassNode();
        new org.objectweb.asm.ClassReader(transformed).accept(out, 0);
        for (MethodNode m : out.methods) {
            boolean sawOriginalAstore1 = false;
            boolean sawOriginalAload1 = false;
            int probeStartSlot = -1;
            for (AbstractInsnNode insn = m.instructions.getFirst(); insn != null; insn = insn.getNext()) {
                if (insn instanceof VarInsnNode v) {
                    if (v.getOpcode() == Opcodes.ASTORE && v.var == 1) {
                        sawOriginalAstore1 = true;
                    } else if (v.getOpcode() == Opcodes.ALOAD && v.var == 1) {
                        sawOriginalAload1 = true;
                    } else if (v.getOpcode() == Opcodes.LSTORE) {
                        probeStartSlot = v.var;
                    }
                }
            }
            assertTrue("Method " + m.name + " must preserve ASTORE 1", sawOriginalAstore1);
            assertTrue("Method " + m.name + " must preserve ALOAD 1", sawOriginalAload1);
            assertTrue("Method " + m.name + " must allocate probe startLocal above slot 1, got " + probeStartSlot, probeStartSlot >= 2);
        }
    }

    @Test
    public void probeVisitorSkipsOkHttpRealCallChainMethodOnlyWhenSentryConflictGuardEnabled() throws Exception {
        ClassWriter cw = new ClassWriter(ClassWriter.COMPUTE_FRAMES);
        cw.visit(Opcodes.V1_8, Opcodes.ACC_PUBLIC, "okhttp3/internal/connection/RealCall", null, "java/lang/Object", null);

        MethodVisitor chain = cw.visitMethod(
                Opcodes.ACC_PUBLIC, "getResponseWithInterceptorChain$okhttp", "()Ljava/lang/String;", null, null);
        chain.visitCode();
        chain.visitLdcInsn("resp");
        chain.visitVarInsn(Opcodes.ASTORE, 1);
        chain.visitVarInsn(Opcodes.ALOAD, 1);
        chain.visitMethodInsn(Opcodes.INVOKEVIRTUAL, "java/lang/String", "trim", "()Ljava/lang/String;", false);
        chain.visitInsn(Opcodes.ARETURN);
        chain.visitMaxs(2, 2);
        chain.visitEnd();

        MethodVisitor other = cw.visitMethod(Opcodes.ACC_PUBLIC, "execute", "()Ljava/lang/String;", null, null);
        other.visitCode();
        other.visitLdcInsn("ok");
        other.visitMethodInsn(Opcodes.INVOKEVIRTUAL, "java/lang/String", "trim", "()Ljava/lang/String;", false);
        other.visitInsn(Opcodes.ARETURN);
        other.visitMaxs(1, 1);
        other.visitEnd();
        cw.visitEnd();

        byte[] input = cw.toByteArray();
        Map<String, byte[]> verifyMap = Map.of("io/github/risyadul/lionscope/probe/Probe", minimalProbeStub());

        // With Sentry conflict guard ON: getResponseWithInterceptorChain$okhttp is skipped; execute() stays probed.
        byte[] guarded = BytecodeGoldenHarness.transformAndVerify(
                input,
                v -> new ProbeClassVisitor(
                        Opcodes.ASM9, v, ProbeClock.COARSE, BoundaryIndex.BoundaryMatcher.EMPTY, 12, 8000, true, true),
                verifyMap);
        ClassNode guardedNode = new ClassNode();
        new org.objectweb.asm.ClassReader(guarded).accept(guardedNode, 0);
        for (MethodNode m : guardedNode.methods) {
            boolean hasProbe = false;
            for (AbstractInsnNode insn = m.instructions.getFirst(); insn != null; insn = insn.getNext()) {
                if (insn instanceof MethodInsnNode mi && ProbeMethodAdapter.PROBE_OWNER.equals(mi.owner)) {
                    hasProbe = true;
                    break;
                }
            }
            if ("getResponseWithInterceptorChain$okhttp".equals(m.name)) {
                assertFalse("Sentry guard must skip RealCall.getResponseWithInterceptorChain$okhttp", hasProbe);
            } else {
                assertTrue("Sentry guard must keep other RealCall methods probed", hasProbe);
            }
        }

        // With Sentry conflict guard OFF: both methods are probed.
        byte[] unguarded = BytecodeGoldenHarness.transformAndVerify(
                input,
                v -> new ProbeClassVisitor(
                        Opcodes.ASM9, v, ProbeClock.COARSE, BoundaryIndex.BoundaryMatcher.EMPTY, 12, 8000, true, false),
                verifyMap);
        ClassNode unguardedNode = new ClassNode();
        new org.objectweb.asm.ClassReader(unguarded).accept(unguardedNode, 0);
        for (MethodNode m : unguardedNode.methods) {
            boolean hasProbe = false;
            for (AbstractInsnNode insn = m.instructions.getFirst(); insn != null; insn = insn.getNext()) {
                if (insn instanceof MethodInsnNode mi && ProbeMethodAdapter.PROBE_OWNER.equals(mi.owner)) {
                    hasProbe = true;
                    break;
                }
            }
            assertTrue("Without Sentry guard, " + m.name + " should be probed", hasProbe);
        }

        // Negative owner-class check: another class with the exact same method name MUST still be probed even with
        // the Sentry conflict guard ON (guards only okhttp3/internal/connection/RealCall).
        ClassWriter otherOwnerCw = new ClassWriter(ClassWriter.COMPUTE_FRAMES);
        otherOwnerCw.visit(Opcodes.V1_8, Opcodes.ACC_PUBLIC, "com/example/OtherCall", null, "java/lang/Object", null);
        MethodVisitor sameName = otherOwnerCw.visitMethod(
                Opcodes.ACC_PUBLIC, "getResponseWithInterceptorChain$okhttp", "()Ljava/lang/String;", null, null);
        sameName.visitCode();
        sameName.visitLdcInsn("other");
        sameName.visitVarInsn(Opcodes.ASTORE, 1);
        sameName.visitVarInsn(Opcodes.ALOAD, 1);
        sameName.visitMethodInsn(Opcodes.INVOKEVIRTUAL, "java/lang/String", "trim", "()Ljava/lang/String;", false);
        sameName.visitInsn(Opcodes.ARETURN);
        sameName.visitMaxs(2, 2);
        sameName.visitEnd();
        otherOwnerCw.visitEnd();

        byte[] otherOwnerGuarded = BytecodeGoldenHarness.transformAndVerify(
                otherOwnerCw.toByteArray(),
                v -> new ProbeClassVisitor(
                        Opcodes.ASM9, v, ProbeClock.COARSE, BoundaryIndex.BoundaryMatcher.EMPTY, 12, 8000, true, true),
                verifyMap);
        ClassNode otherOwnerNode = new ClassNode();
        new org.objectweb.asm.ClassReader(otherOwnerGuarded).accept(otherOwnerNode, 0);
        boolean otherOwnerProbed = false;
        for (MethodNode m : otherOwnerNode.methods) {
            if ("getResponseWithInterceptorChain$okhttp".equals(m.name)) {
                for (AbstractInsnNode insn = m.instructions.getFirst(); insn != null; insn = insn.getNext()) {
                    if (insn instanceof MethodInsnNode mi && ProbeMethodAdapter.PROBE_OWNER.equals(mi.owner)) {
                        otherOwnerProbed = true;
                        break;
                    }
                }
            }
        }
        assertTrue(
                "Sentry guard must NOT skip getResponseWithInterceptorChain$okhttp on non-RealCall classes",
                otherOwnerProbed);
    }

    @Test
    public void preFilteredMethodsAndNoneClockReturnDownstreamVisitorDirectly() {
        MethodVisitor sentinel = new MethodVisitor(Opcodes.ASM9) {};
        ClassVisitor downstream = new ClassVisitor(Opcodes.ASM9) {
            @Override
            public MethodVisitor visitMethod(int access, String name, String desc, String sig, String[] ex) {
                return sentinel;
            }
        };

        ProbeClassVisitor activeVisitor = new ProbeClassVisitor(Opcodes.ASM9, downstream, ProbeClock.PRECISE, 12, 8000, true);
        activeVisitor.visit(Opcodes.V1_8, Opcodes.ACC_PUBLIC, "com/example/app/Target", null, "java/lang/Object", null);
        assertSame(sentinel, activeVisitor.visitMethod(Opcodes.ACC_PUBLIC | Opcodes.ACC_ABSTRACT, "a", "()V", null, null));
        assertSame(sentinel, activeVisitor.visitMethod(Opcodes.ACC_PUBLIC | Opcodes.ACC_NATIVE, "n", "()V", null, null));
        assertSame(sentinel, activeVisitor.visitMethod(Opcodes.ACC_PUBLIC | Opcodes.ACC_BRIDGE, "b", "()V", null, null));
        assertSame(
                sentinel,
                activeVisitor.visitMethod(
                        Opcodes.ACC_PUBLIC | Opcodes.ACC_STATIC,
                        "Screen",
                        "(Landroidx/compose/runtime/Composer;I)V",
                        null,
                        null));

        ProbeClassVisitor noneVisitor = new ProbeClassVisitor(Opcodes.ASM9, downstream, ProbeClock.NONE, 12, 8000, true);
        noneVisitor.visit(Opcodes.V1_8, Opcodes.ACC_PUBLIC, "com/example/app/Target", null, "java/lang/Object", null);
        assertSame(sentinel, noneVisitor.visitMethod(Opcodes.ACC_PUBLIC, "work", "()V", null, null));
    }

    @Test
    public void analyzerEnforcesAllAsmFilterAndSafetyRules() {
        // Abstract, native, bridge
        assertEquals(
                ProbeMethodAnalyzer.Decision.SKIP_ABSTRACT_NATIVE_BRIDGE,
                ProbeMethodAnalyzer.preFilter(Opcodes.ACC_PUBLIC | Opcodes.ACC_ABSTRACT, "()V", true));
        assertEquals(
                ProbeMethodAnalyzer.Decision.SKIP_ABSTRACT_NATIVE_BRIDGE,
                ProbeMethodAnalyzer.preFilter(Opcodes.ACC_PUBLIC | Opcodes.ACC_NATIVE, "()V", true));
        assertEquals(
                ProbeMethodAnalyzer.Decision.SKIP_ABSTRACT_NATIVE_BRIDGE,
                ProbeMethodAnalyzer.preFilter(Opcodes.ACC_PUBLIC | Opcodes.ACC_BRIDGE, "()V", true));

        // @Composable (Composer in descriptor)
        assertEquals(
                ProbeMethodAnalyzer.Decision.SKIP_COMPOSABLE,
                ProbeMethodAnalyzer.preFilter(
                        Opcodes.ACC_PUBLIC | Opcodes.ACC_STATIC,
                        "(Ljava/lang/String;Landroidx/compose/runtime/Composer;I)V",
                        true));
        assertEquals(
                ProbeMethodAnalyzer.Decision.INSTRUMENT,
                ProbeMethodAnalyzer.preFilter(
                        Opcodes.ACC_PUBLIC | Opcodes.ACC_STATIC,
                        "(Ljava/lang/String;Landroidx/compose/runtime/Composer;I)V",
                        false));

        // Trivial (no invoke, <= 12 insns)
        MethodNode trivial = new MethodNode(Opcodes.ASM9, Opcodes.ACC_PUBLIC, "getX", "()I", null, null);
        trivial.visitVarInsn(Opcodes.ALOAD, 0);
        trivial.visitFieldInsn(Opcodes.GETFIELD, "pkg/A", "x", "I");
        trivial.visitInsn(Opcodes.IRETURN);
        assertEquals(
                ProbeMethodAnalyzer.Decision.SKIP_TRIVIAL,
                ProbeMethodAnalyzer.analyze(trivial, 12, 8000, true));

        // Short method WITH invoke is instrumented even when <= 12 insns
        MethodNode shortWithInvoke = new MethodNode(Opcodes.ASM9, Opcodes.ACC_PUBLIC, "ping", "()V", null, null);
        shortWithInvoke.visitMethodInsn(Opcodes.INVOKESTATIC, "pkg/A", "helper", "()V", false);
        shortWithInvoke.visitInsn(Opcodes.RETURN);
        assertEquals(
                ProbeMethodAnalyzer.Decision.INSTRUMENT,
                ProbeMethodAnalyzer.analyze(shortWithInvoke, 12, 8000, true));

        // Invoke-free method with > 12 real insns is instrumented
        MethodNode computeLoop = new MethodNode(Opcodes.ASM9, Opcodes.ACC_PUBLIC | Opcodes.ACC_STATIC, "calc", "()I", null, null);
        computeLoop.visitInsn(Opcodes.ICONST_1);
        for (int i = 0; i < 12; i++) {
            computeLoop.visitInsn(Opcodes.ICONST_1);
            computeLoop.visitInsn(Opcodes.IADD);
        }
        computeLoop.visitInsn(Opcodes.IRETURN);
        assertEquals(
                ProbeMethodAnalyzer.Decision.INSTRUMENT,
                ProbeMethodAnalyzer.analyze(computeLoop, 12, 8000, true));

        // Oversized (> 8000 insns)
        MethodNode huge = new MethodNode(Opcodes.ASM9, Opcodes.ACC_PUBLIC | Opcodes.ACC_STATIC, "huge", "()V", null, null);
        for (int i = 0; i < 8001; i++) {
            huge.visitInsn(Opcodes.NOP);
        }
        huge.visitInsn(Opcodes.RETURN);
        assertEquals(
                ProbeMethodAnalyzer.Decision.SKIP_TOO_LARGE,
                ProbeMethodAnalyzer.analyze(huge, 12, 8000, true));

        // Explicit monitor (MONITORENTER)
        MethodNode monitor = new MethodNode(Opcodes.ASM9, Opcodes.ACC_PUBLIC, "locked", "(Ljava/lang/Object;)V", null, null);
        monitor.visitVarInsn(Opcodes.ALOAD, 1);
        monitor.visitInsn(Opcodes.MONITORENTER);
        monitor.visitVarInsn(Opcodes.ALOAD, 1);
        monitor.visitInsn(Opcodes.MONITOREXIT);
        monitor.visitInsn(Opcodes.RETURN);
        assertEquals(
                ProbeMethodAnalyzer.Decision.SKIP_EXPLICIT_MONITOR,
                ProbeMethodAnalyzer.analyze(monitor, 12, 8000, true));

        // ACC_SYNCHRONIZED method (no MONITORENTER) stays eligible
        MethodNode syncMethod = new MethodNode(
                Opcodes.ASM9, Opcodes.ACC_PUBLIC | Opcodes.ACC_SYNCHRONIZED, "syncWork", "()V", null, null);
        syncMethod.visitMethodInsn(Opcodes.INVOKESTATIC, "pkg/A", "helper", "()V", false);
        syncMethod.visitInsn(Opcodes.RETURN);
        assertEquals(
                ProbeMethodAnalyzer.Decision.INSTRUMENT,
                ProbeMethodAnalyzer.analyze(syncMethod, 12, 8000, true));

        // Optimiser shape: argument slot reuse (ISTORE into arg slot 1 of instance method)
        MethodNode argReuse = new MethodNode(Opcodes.ASM9, Opcodes.ACC_PUBLIC, "reuse", "(I)I", null, null);
        argReuse.visitMethodInsn(Opcodes.INVOKESTATIC, "pkg/A", "helper", "()I", false);
        argReuse.visitVarInsn(Opcodes.ISTORE, 1);
        argReuse.visitVarInsn(Opcodes.ILOAD, 1);
        argReuse.visitInsn(Opcodes.IRETURN);
        assertEquals(
                ProbeMethodAnalyzer.Decision.SKIP_OPTIMISER_ARG_SLOT_REUSE,
                ProbeMethodAnalyzer.analyze(argReuse, 12, 8000, true));

        // Optimiser shape: NEW without immediate DUP (stored directly into local)
        MethodNode uninitNew = new MethodNode(Opcodes.ASM9, Opcodes.ACC_PUBLIC | Opcodes.ACC_STATIC, "uninit", "()Ljava/lang/Object;", null, null);
        uninitNew.visitTypeInsn(Opcodes.NEW, "java/lang/Object");
        uninitNew.visitVarInsn(Opcodes.ASTORE, 0);
        uninitNew.visitVarInsn(Opcodes.ALOAD, 0);
        uninitNew.visitMethodInsn(Opcodes.INVOKESPECIAL, "java/lang/Object", "<init>", "()V", false);
        uninitNew.visitVarInsn(Opcodes.ALOAD, 0);
        uninitNew.visitInsn(Opcodes.ARETURN);
        assertEquals(
                ProbeMethodAnalyzer.Decision.SKIP_OPTIMISER_UNINIT_NEW,
                ProbeMethodAnalyzer.analyze(uninitNew, 12, 8000, true));

        // Legacy JSR/RET
        MethodNode jsrMethod = new MethodNode(Opcodes.ASM9, Opcodes.ACC_PUBLIC | Opcodes.ACC_STATIC, "legacy", "()V", null, null);
        Label sub = new Label();
        jsrMethod.visitJumpInsn(Opcodes.JSR, sub);
        jsrMethod.visitInsn(Opcodes.RETURN);
        jsrMethod.visitLabel(sub);
        jsrMethod.visitVarInsn(Opcodes.ASTORE, 0);
        jsrMethod.visitVarInsn(Opcodes.RET, 0);
        assertEquals(
                ProbeMethodAnalyzer.Decision.SKIP_JSR_RET,
                ProbeMethodAnalyzer.analyze(jsrMethod, 12, 8000, true));
    }

    @Test
    public void factoryInjectsPreciseForAppCoarseForLibraryAndReloadsUpdatedLibrariesFile() throws Exception {
        Path libsFile = tmp.newFile("libraries.json").toPath();
        sampleLibraryTable().writeJson(libsFile);

        TestProbeFactory allFactory = newFactory(libsFile.toFile(), MethodScope.ALL, Set.of(), Set.of(), Set.of());
        long readsBefore = ProbeClassVisitorFactory.getLibraryFileReadCountForTesting();
        assertFalse(allFactory.isInstrumentable(classData("io.github.risyadul.lionscope.probe.Probe")));
        assertFalse(allFactory.isInstrumentable(classData("kotlin.Unit")));
        assertTrue(allFactory.isInstrumentable(classData("com.example.app.Worker")));
        assertTrue(allFactory.isInstrumentable(classData("okhttp3.OkHttpClient")));

        TestProbeFactory extendedFactory =
                newFactory(libsFile.toFile(), MethodScope.EXTENDED, Set.of(), Set.of(), Set.of());
        assertTrue(extendedFactory.isInstrumentable(classData("com.example.app.Worker")));
        assertTrue(extendedFactory.isInstrumentable(classData("okhttp3.OkHttpClient")));
        assertFalse(extendedFactory.isInstrumentable(classData("androidx.room.RoomDatabase")));
        assertFalse(extendedFactory.isInstrumentable(classData("com.google.android.material.shape.MaterialShapeDrawable")));
        assertFalse(extendedFactory.isInstrumentable(classData("com.google.protobuf.MessageLite")));
        assertFalse(extendedFactory.isInstrumentable(classData("okio.Buffer")));

        TestProbeFactory boundaryFactory =
                newFactory(libsFile.toFile(), MethodScope.BOUNDARY, Set.of(), Set.of(), Set.of());
        assertTrue(boundaryFactory.isInstrumentable(classData("com.example.app.Worker")));
        assertFalse(boundaryFactory.isInstrumentable(classData("okhttp3.OkHttpClient")));
        assertTrue(boundaryFactory.isInstrumentable(
                classDataWithInterfaces("okhttp3.FakeInit", List.of("androidx.startup.Initializer"))));

        // Verify emitted clock calls for app (i/o) vs external library (ci/co).
        byte[] appBytes = minimalClassWithCall("com/example/app/Worker");
        byte[] libBytes = minimalClassWithCall("okhttp3/FakeClient");
        byte[] probeBytes = minimalProbeStub();
        Map<String, byte[]> verifyMap = Map.of("io/github/risyadul/lionscope/probe/Probe", probeBytes);

        byte[] appTransformed = BytecodeGoldenHarness.transformAndVerify(
                appBytes,
                cv -> allFactory.createClassVisitor(classContext("com.example.app.Worker"), cv),
                verifyMap);
        String appDisasm = BytecodeGoldenHarness.disassembleNormalized(appTransformed);
        assertTrue(appDisasm.contains("INVOKESTATIC io/github/risyadul/lionscope/probe/Probe.i ()J"));
        assertTrue(appDisasm.contains("INVOKESTATIC io/github/risyadul/lionscope/probe/Probe.o (JI)V"));

        byte[] libTransformed = BytecodeGoldenHarness.transformAndVerify(
                libBytes,
                cv -> allFactory.createClassVisitor(classContext("okhttp3.FakeClient"), cv),
                verifyMap);
        String libDisasm = BytecodeGoldenHarness.disassembleNormalized(libTransformed);
        assertTrue(libDisasm.contains("INVOKESTATIC io/github/risyadul/lionscope/probe/Probe.ci ()J"));
        assertTrue(libDisasm.contains("INVOKESTATIC io/github/risyadul/lionscope/probe/Probe.co (JI)V"));

        // Verify allFactory + extendedFactory + boundaryFactory read libraries.json once per factory (not per class).
        long readsAfterThreeFactories = ProbeClassVisitorFactory.getLibraryFileReadCountForTesting();
        assertEquals(
                "Each factory should read libraries.json at most once across many classes",
                3L,
                readsAfterThreeFactories - readsBefore);

        // Verify fresh factory instance reads updated libraries.json even with identical length & mtime.
        long pinnedMtime = libsFile.toFile().lastModified();
        LibraryTable updated = new LibraryTable(
                Map.of("com.squareup.okhttp3:okhttp", new LibraryInfo("com.squareup.okhttp3", "okhttp", "4.12.0")),
                Map.of("com.example.app", "com.squareup.okhttp3:okhttp"));
        updated.writeJson(libsFile);
        libsFile.toFile().setLastModified(pinnedMtime);

        TestProbeFactory freshFactory = newFactory(libsFile.toFile(), MethodScope.ALL, Set.of(), Set.of(), Set.of());
        byte[] appNowLib = BytecodeGoldenHarness.transformAndVerify(
                appBytes,
                cv -> freshFactory.createClassVisitor(classContext("com.example.app.Worker"), cv),
                verifyMap);
        assertTrue(BytecodeGoldenHarness.disassembleNormalized(appNowLib)
                .contains("INVOKESTATIC io/github/risyadul/lionscope/probe/Probe.ci ()J"));
        assertEquals(
                "Fresh factory must re-read libraries.json once to observe updated content",
                readsAfterThreeFactories + 1L,
                ProbeClassVisitorFactory.getLibraryFileReadCountForTesting());
    }

    private static LibraryTable sampleLibraryTable() {
        return new LibraryTable(
                Map.of(
                        "com.squareup.okhttp3:okhttp",
                        new LibraryInfo("com.squareup.okhttp3", "okhttp", "4.12.0"),
                        "androidx.room:room-runtime",
                        new LibraryInfo("androidx.room", "room-runtime", "2.7.2"),
                        "androidx.collection:collection",
                        new LibraryInfo("androidx.collection", "collection", "1.4.0"),
                        "androidx.compose.ui:ui",
                        new LibraryInfo("androidx.compose.ui", "ui", "1.7.0"),
                        "org.jetbrains.kotlinx:kotlinx-serialization-json",
                        new LibraryInfo("org.jetbrains.kotlinx", "kotlinx-serialization-json", "1.8.1"),
                        "com.google.android.material:material",
                        new LibraryInfo("com.google.android.material", "material", "1.12.0"),
                        "com.partner:sdk",
                        new LibraryInfo("com.partner", "sdk", "1.0.0")),
                Map.of(
                        "okhttp3", "com.squareup.okhttp3:okhttp",
                        "androidx.room", "androidx.room:room-runtime",
                        "androidx.collection", "androidx.collection:collection",
                        "androidx.compose.ui", "androidx.compose.ui:ui",
                        "kotlinx.serialization", "org.jetbrains.kotlinx:kotlinx-serialization-json",
                        "com.google.android.material", "com.google.android.material:material",
                        "com.partner.sdk", "com.partner:sdk"));
    }

    private static byte[] minimalClassWithCall(String internalName) {
        ClassWriter cw = new ClassWriter(ClassWriter.COMPUTE_FRAMES);
        cw.visit(Opcodes.V1_8, Opcodes.ACC_PUBLIC, internalName, null, "java/lang/Object", null);
        MethodVisitor mv = cw.visitMethod(Opcodes.ACC_PUBLIC | Opcodes.ACC_STATIC, "run", "()J", null, null);
        mv.visitCode();
        mv.visitMethodInsn(Opcodes.INVOKESTATIC, "java/lang/System", "nanoTime", "()J", false);
        mv.visitInsn(Opcodes.LRETURN);
        mv.visitMaxs(2, 0);
        mv.visitEnd();
        cw.visitEnd();
        return cw.toByteArray();
    }

    private static byte[] minimalProbeStub() {
        ClassWriter cw = new ClassWriter(ClassWriter.COMPUTE_FRAMES);
        cw.visit(Opcodes.V1_8, Opcodes.ACC_PUBLIC | Opcodes.ACC_FINAL, "io/github/risyadul/lionscope/probe/Probe", null, "java/lang/Object", null);
        for (String entry : List.of("i", "ci")) {
            MethodVisitor mv = cw.visitMethod(Opcodes.ACC_PUBLIC | Opcodes.ACC_STATIC, entry, "()J", null, null);
            mv.visitCode();
            mv.visitInsn(Opcodes.LCONST_0);
            mv.visitInsn(Opcodes.LRETURN);
            mv.visitMaxs(2, 0);
            mv.visitEnd();
        }
        for (String exit : List.of("o", "co")) {
            MethodVisitor mv = cw.visitMethod(Opcodes.ACC_PUBLIC | Opcodes.ACC_STATIC, exit, "(JI)V", null, null);
            mv.visitCode();
            mv.visitInsn(Opcodes.RETURN);
            mv.visitMaxs(0, 3);
            mv.visitEnd();
        }
        cw.visitEnd();
        return cw.toByteArray();
    }

    private static TestProbeFactory newFactory(
            File libsFile, MethodScope scope, Set<String> include, Set<String> exclude, Set<String> deep) {
        Project project = ProjectBuilder.builder().build();
        ProbeParameters params = project.getObjects().newInstance(ProbeParameters.class);
        params.getScope().set(scope);
        params.getInclude().set(include);
        params.getExclude().set(exclude);
        params.getDeep().set(deep);
        params.getTrivialMaxInstructions().set(12);
        params.getMaxInstructions().set(8000);
        params.getSkipComposable().set(true);
        params.getLibrariesFile().set(libsFile);

        Property<ProbeParameters> paramsProp = project.getObjects().property(ProbeParameters.class);
        paramsProp.set(params);

        Property<Integer> apiProp = project.getObjects().property(Integer.class);
        apiProp.set(Opcodes.ASM9);
        InstrumentationContext ctx = () -> apiProp;
        return new TestProbeFactory(paramsProp, ctx);
    }

    private static ClassData classData(String dotName) {
        return classDataWithInterfaces(dotName, List.of());
    }

    private static ClassData classDataWithInterfaces(String dotName, List<String> interfaces) {
        return new ClassData() {
            @Override
            public String getClassName() {
                return dotName;
            }

            @Override
            public List<String> getClassAnnotations() {
                return List.of();
            }

            @Override
            public List<String> getInterfaces() {
                return interfaces;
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

    private static final class TestProbeFactory extends ProbeClassVisitorFactory {
        private final Property<ProbeParameters> parameters;
        private final InstrumentationContext instrumentationContext;

        TestProbeFactory(Property<ProbeParameters> parameters, InstrumentationContext instrumentationContext) {
            this.parameters = parameters;
            this.instrumentationContext = instrumentationContext;
        }

        @Override
        public Property<ProbeParameters> getParameters() {
            return parameters;
        }

        @Override
        public InstrumentationContext getInstrumentationContext() {
            return instrumentationContext;
        }
    }
}
