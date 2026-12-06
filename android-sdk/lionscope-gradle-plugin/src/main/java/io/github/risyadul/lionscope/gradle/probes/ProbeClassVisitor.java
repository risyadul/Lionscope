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
 * {@code native}, {@code bridge}, {@code @Composable}) and non-probed methods return the downstream
 * {@link MethodVisitor} directly without buffering, preserving ASM's {@code ClassWriter(reader, COMPUTE_FRAMES)}
 * frame copy-through path. Body-level skip rules (explicit monitors, arg-slot stores, uninitialised {@code NEW},
 * trivial / oversized methods, {@code JSR}/{@code RET}) must buffer the {@link MethodNode} under AGP's
 * single-pass {@code AsmClassVisitorFactory}, so ASM recomputes their frames without injecting probes.
 *
 * <p>When a non-empty {@link BoundaryIndex.BoundaryMatcher} is provided, matching non-static, non-private
 * boundary override methods use {@link ProbeClock#PRECISE} ({@code Probe.i()/o()}, 2 ms threshold) while all
 * other methods use {@code defaultClock} ({@link ProbeClock#COARSE} in {@code extended}/{@code all}, or
 * {@link ProbeClock#NONE} in {@code boundary}).
 *
 * <p>Constructors are transformed into a scratch {@link MethodNode} first so that any constructor with
 * pre-{@code super()} branches where {@link org.objectweb.asm.commons.AdviceAdapter} loses track (0 enters,
 * multiple {@code super()} enters, or a stack-simulation exception) stays cleanly uninstrumented.
 */
public final class ProbeClassVisitor extends ClassVisitor {

    private final ProbeClock defaultClock;
    private final BoundaryIndex.BoundaryMatcher boundaryMatcher;
    private final int trivialMaxInstructions;
    private final int maxInstructions;
    private final boolean skipComposable;
    private final boolean skipSentryRealCallConflict;
    private String ownerInternalName = "";
    private boolean ownSdkClass = false;

    /**
     * Creates a method-probe class visitor using a single {@link ProbeClock} for every eligible method.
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
        this(api, next, clock, BoundaryIndex.BoundaryMatcher.EMPTY, trivialMaxInstructions, maxInstructions, skipComposable);
    }

    /**
     * Creates a method-probe class visitor with optional per-method boundary-override promotion to
     * {@link ProbeClock#PRECISE}.
     *
     * @param api ASM API version (e.g. {@code Opcodes.ASM9})
     * @param next downstream class visitor
     * @param defaultClock clock for non-boundary methods ({@link ProbeClock#NONE} for boundary-only classes)
     * @param boundaryMatcher matcher identifying boundary override methods (or {@code null} / empty)
     * @param trivialMaxInstructions maximum real instruction count for invoke-free trivial methods to skip
     * @param maxInstructions maximum real instruction count allowed for probed methods
     * @param skipComposable whether {@code @Composable} methods are skipped
     */
    public ProbeClassVisitor(
            int api,
            ClassVisitor next,
            ProbeClock defaultClock,
            BoundaryIndex.BoundaryMatcher boundaryMatcher,
            int trivialMaxInstructions,
            int maxInstructions,
            boolean skipComposable) {
        this(
                api,
                next,
                defaultClock,
                boundaryMatcher,
                trivialMaxInstructions,
                maxInstructions,
                skipComposable,
                false);
    }

    /**
     * Creates a method-probe class visitor with optional per-method boundary-override promotion and
     * third-party plugin conflict guards.
     *
     * @param api ASM API version (e.g. {@code Opcodes.ASM9})
     * @param next downstream class visitor
     * @param defaultClock clock for non-boundary methods ({@link ProbeClock#NONE} for boundary-only classes)
     * @param boundaryMatcher matcher identifying boundary override methods (or {@code null} / empty)
     * @param trivialMaxInstructions maximum real instruction count for invoke-free trivial methods to skip
     * @param maxInstructions maximum real instruction count allowed for probed methods
     * @param skipComposable whether {@code @Composable} methods are skipped
     * @param skipSentryRealCallConflict when {@code true}, skips probing OkHttp's
     *     {@code RealCall.getResponseWithInterceptorChain*} to avoid a local-slot collision with Sentry's
     *     {@code ResponseWithInterceptorChainMethodVisitor} in {@code lionscope-first} apply order
     */
    public ProbeClassVisitor(
            int api,
            ClassVisitor next,
            ProbeClock defaultClock,
            BoundaryIndex.BoundaryMatcher boundaryMatcher,
            int trivialMaxInstructions,
            int maxInstructions,
            boolean skipComposable,
            boolean skipSentryRealCallConflict) {
        super(api, next);
        this.defaultClock = defaultClock == null ? ProbeClock.NONE : defaultClock;
        this.boundaryMatcher = boundaryMatcher == null ? BoundaryIndex.BoundaryMatcher.EMPTY : boundaryMatcher;
        this.trivialMaxInstructions = Math.max(0, trivialMaxInstructions);
        this.maxInstructions = maxInstructions <= 0 ? ProbeConfig.DEFAULT_MAX_INSTRUCTIONS : maxInstructions;
        this.skipComposable = skipComposable;
        this.skipSentryRealCallConflict = skipSentryRealCallConflict;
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
        if (mv == null || ownSdkClass) {
            return mv;
        }
        if (skipSentryRealCallConflict && isSentryRealCallConflict(ownerInternalName, name)) {
            return mv;
        }
        ProbeClock methodClock = boundaryMatcher.matches(access, name, descriptor)
                ? ProbeClock.PRECISE
                : defaultClock;
        if (methodClock == ProbeClock.NONE) {
            return mv;
        }
        if (ProbeMethodAnalyzer.preFilter(access, descriptor, skipComposable)
                != ProbeMethodAnalyzer.Decision.INSTRUMENT) {
            return mv;
        }
        int methodId = MethodIdHash.computeId(ownerInternalName, name, descriptor);
        return new BufferedProbeMethodNode(api, access, name, descriptor, signature, exceptions, mv, methodId, methodClock);
    }

    private static boolean isSentryRealCallConflict(String ownerInternalName, String methodName) {
        return ("okhttp3/internal/connection/RealCall".equals(ownerInternalName)
                        || "okhttp3/RealCall".equals(ownerInternalName))
                && methodName != null
                && methodName.startsWith("getResponseWithInterceptorChain");
    }

    private final class BufferedProbeMethodNode extends MethodNode {
        private final MethodVisitor next;
        private final int methodId;
        private final ProbeClock methodClock;

        BufferedProbeMethodNode(
                int api,
                int access,
                String name,
                String descriptor,
                String signature,
                String[] exceptions,
                MethodVisitor next,
                int methodId,
                ProbeClock methodClock) {
            super(api, access, name, descriptor, signature, exceptions);
            this.next = next;
            this.methodId = methodId;
            this.methodClock = methodClock;
        }

        @Override
        public void visitEnd() {
            ProbeMethodAnalyzer.Decision decision =
                    ProbeMethodAnalyzer.analyze(this, trivialMaxInstructions, maxInstructions, skipComposable);
            if (decision != ProbeMethodAnalyzer.Decision.INSTRUMENT) {
                accept(next);
                return;
            }
            ProbeMethodAdapter.transform(api, this, next, methodId, methodClock);
        }
    }
}
