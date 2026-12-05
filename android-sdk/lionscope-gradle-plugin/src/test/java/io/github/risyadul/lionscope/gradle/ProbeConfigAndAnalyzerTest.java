package io.github.risyadul.lionscope.gradle;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertSame;
import static org.junit.Assert.assertTrue;
import static org.junit.Assert.fail;

import com.android.build.api.instrumentation.ClassContext;
import com.android.build.api.instrumentation.ClassData;
import com.android.build.api.instrumentation.InstrumentationContext;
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

/**
 * Unit tests for {@link ProbeConfig}, {@link ProbeMethodAnalyzer}, and {@link ProbeClassVisitorFactory}.
 */
public class ProbeConfigAndAnalyzerTest {

    @Rule
    public TemporaryFolder tmp = new TemporaryFolder();

    @Test
    public void extendedAndBoundaryScopesAreNoOpsInIssue83() {
        LibraryTable libs = sampleLibraryTable();
        ProbeConfig extended = new ProbeConfig(
                MethodScope.EXTENDED, Set.of(), Set.of(), Set.of(), 12, 8000, true, libs);
        ProbeConfig boundary = new ProbeConfig(
                MethodScope.BOUNDARY, Set.of(), Set.of(), Set.of(), 12, 8000, true, libs);

        assertFalse(extended.isProbePassActive());
        assertFalse(boundary.isProbePassActive());
        assertEquals(ProbeClock.NONE, extended.resolveClock("com.example.app.MainActivity"));
        assertEquals(ProbeClock.NONE, extended.resolveClock("okhttp3.OkHttpClient"));
        assertEquals(ProbeClock.NONE, boundary.resolveClock("com.example.app.MainActivity"));
        assertEquals(ProbeClock.NONE, boundary.resolveClock("okhttp3.OkHttpClient"));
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

        assertTrue(config.isProbePassActive());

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
            ctor.accept(new ProbeMethodAdapter(
                    Opcodes.ASM9,
                    new MethodNode(Opcodes.ASM9, ctor.access, ctor.name, ctor.desc, null, null),
                    ctor.access,
                    ctor.name,
                    ctor.desc,
                    12345,
                    ProbeClock.PRECISE));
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
        assertFalse(extendedFactory.isInstrumentable(classData("com.example.app.Worker")));
        assertFalse(extendedFactory.isInstrumentable(classData("okhttp3.OkHttpClient")));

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

        // Verify allFactory + extendedFactory read libraries.json once per factory (not per class).
        long readsAfterTwoFactories = ProbeClassVisitorFactory.getLibraryFileReadCountForTesting();
        assertEquals(
                "Each factory should read libraries.json at most once across many classes",
                2L,
                readsAfterTwoFactories - readsBefore);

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
                readsAfterTwoFactories + 1L,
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
                        "com.partner:sdk",
                        new LibraryInfo("com.partner", "sdk", "1.0.0")),
                Map.of(
                        "okhttp3", "com.squareup.okhttp3:okhttp",
                        "androidx.room", "androidx.room:room-runtime",
                        "androidx.collection", "androidx.collection:collection",
                        "androidx.compose.ui", "androidx.compose.ui:ui",
                        "kotlinx.serialization", "org.jetbrains.kotlinx:kotlinx-serialization-json",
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
                return List.of();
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
