package io.github.risyadul.lionscope.gradle.probes;

import io.github.risyadul.lionscope.gradle.LionscopePackages;
import io.github.risyadul.lionscope.gradle.MethodIdHash;
import org.objectweb.asm.ClassVisitor;
import org.objectweb.asm.MethodVisitor;
import org.objectweb.asm.tree.MethodNode;

/**
 * ASM {@link ClassVisitor} that buffers each candidate method, applies {@link ProbeMethodAnalyzer}'s ADR 0005
 * safety and size rules, and delegates eligible methods through {@link ProbeMethodAdapter}.
 *
 * <p>Methods skipped by {@link ProbeMethodAnalyzer#preFilter(int, String, boolean)} ({@code abstract},
 * {@code native}, {@code bridge}, {@code @Composable}) and non-probed classes return the downstream
 * {@link MethodVisitor} directly without buffering, preserving ASM's {@code ClassWriter(reader, COMPUTE_FRAMES)}
 * frame copy-through path. Body-level skip rules (explicit monitors, arg-slot stores, uninitialised {@code NEW},
 * trivial / oversized methods, {@code JSR}/{@code RET}) must buffer the {@link MethodNode} under AGP's
 * single-pass {@code AsmClassVisitorFactory}, so ASM recomputes their frames without injecting probes.
 *
 * <p>Constructors are transformed into a scratch {@link MethodNode} first so that any constructor with
 * pre-{@code super()} branches where {@link org.objectweb.asm.commons.AdviceAdapter} loses track (0 enters,
 * multiple {@code super()} enters, or a stack-simulation exception) stays cleanly uninstrumented.
 */
public final class ProbeClassVisitor extends ClassVisitor {

    private final ProbeClock clock;
    private final int trivialMaxInstructions;
    private final int maxInstructions;
    private final boolean skipComposable;
    private String ownerInternalName = "";
    private boolean ownSdkClass = false;

    /**
     * Creates a method-probe class visitor.
     *
     * @param api ASM API version (e.g. {@code Opcodes.ASM9})
     * @param next downstream class visitor
     * @param clock {@link ProbeClock#PRECISE}, {@link ProbeClock#COARSE}, or {@link ProbeClock#NONE}
     * @param trivialMaxInstructions maximum real instruction count for invoke-free trivial methods to skip
     * @param maxInstructions maximum real instruction count allowed for probed methods
     * @param skipComposable whether {@code @Composable} methods are skipped
     */
    public ProbeClassVisitor(
            int api,
            ClassVisitor next,
            ProbeClock clock,
            int trivialMaxInstructions,
            int maxInstructions,
            boolean skipComposable) {
        super(api, next);
        this.clock = clock == null ? ProbeClock.NONE : clock;
        this.trivialMaxInstructions = Math.max(0, trivialMaxInstructions);
        this.maxInstructions = maxInstructions <= 0 ? ProbeConfig.DEFAULT_MAX_INSTRUCTIONS : maxInstructions;
        this.skipComposable = skipComposable;
    }

    @Override
    public void visit(
            int version,
            int access,
            String name,
            String signature,
            String superName,
            String[] interfaces) {
        this.ownerInternalName = name == null ? "" : name;
        this.ownSdkClass = LionscopePackages.isOwnSdkInternalName(this.ownerInternalName);
        super.visit(version, access, name, signature, superName, interfaces);
    }

    @Override
    public MethodVisitor visitMethod(
            int access,
            String name,
            String descriptor,
            String signature,
            String[] exceptions) {
        MethodVisitor mv = super.visitMethod(access, name, descriptor, signature, exceptions);
        if (mv == null || clock == ProbeClock.NONE || ownSdkClass) {
            return mv;
        }
        if (ProbeMethodAnalyzer.preFilter(access, descriptor, skipComposable)
                != ProbeMethodAnalyzer.Decision.INSTRUMENT) {
            return mv;
        }
        int methodId = MethodIdHash.computeId(ownerInternalName, name, descriptor);
        return new BufferedProbeMethodNode(api, access, name, descriptor, signature, exceptions, mv, methodId);
    }

    private final class BufferedProbeMethodNode extends MethodNode {
        private final MethodVisitor next;
        private final int methodId;

        BufferedProbeMethodNode(
                int api,
                int access,
                String name,
                String descriptor,
                String signature,
                String[] exceptions,
                MethodVisitor next,
                int methodId) {
            super(api, access, name, descriptor, signature, exceptions);
            this.next = next;
            this.methodId = methodId;
        }

        @Override
        public void visitEnd() {
            ProbeMethodAnalyzer.Decision decision =
                    ProbeMethodAnalyzer.analyze(this, trivialMaxInstructions, maxInstructions, skipComposable);
            if (decision != ProbeMethodAnalyzer.Decision.INSTRUMENT) {
                accept(next);
                return;
            }
            if ("<init>".equals(name)) {
                transformConstructorSafely();
                return;
            }
            accept(new ProbeMethodAdapter(api, next, access, name, desc, methodId, clock));
        }

        private void transformConstructorSafely() {
            String[] exceptionArray = exceptions == null ? null : exceptions.toArray(new String[0]);
            MethodNode scratch = new MethodNode(api, access, name, desc, signature, exceptionArray);
            ProbeMethodAdapter adapter = new ProbeMethodAdapter(api, scratch, access, name, desc, methodId, clock);
            try {
                accept(adapter);
            } catch (RuntimeException ignored) {
                // AdviceAdapter lost track on complex pre-super() control flow: leave constructor untouched.
                accept(next);
                return;
            }
            if (adapter.getEnterCount() != 1) {
                // Unentered or multi-super() constructor: leave untouched rather than risking uninitialized locals.
                accept(next);
                return;
            }
            scratch.accept(next);
        }
    }
}
