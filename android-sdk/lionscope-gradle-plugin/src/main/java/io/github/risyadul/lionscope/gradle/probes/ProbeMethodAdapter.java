package io.github.risyadul.lionscope.gradle.probes;

import org.objectweb.asm.Label;
import org.objectweb.asm.MethodVisitor;
import org.objectweb.asm.Opcodes;
import org.objectweb.asm.Type;
import org.objectweb.asm.commons.AdviceAdapter;
import org.objectweb.asm.tree.AbstractInsnNode;
import org.objectweb.asm.tree.IincInsnNode;
import org.objectweb.asm.tree.LocalVariableNode;
import org.objectweb.asm.tree.MethodNode;
import org.objectweb.asm.tree.VarInsnNode;

/**
 * Bytecode transformer that injects a Lionscope method probe pair ({@code Probe.i()/o(long, int)} or
 * {@code Probe.ci()/co(long, int)}) per ADR 0005 without renumbering any existing local variable slots.
 *
 * <p>Safety and compatibility invariants:
 * <ul>
 *   <li>Allocates the probe's {@code long start} local strictly above the method's existing locals
 *       ({@link #computeNextLocalSlot(MethodNode)}) instead of using {@code LocalVariablesSorter}. Preserving
 *       all original local slot indices prevents breaking downstream bytecode plugins (such as Sentry's OkHttp
 *       {@code RealCall} visitor in {@code lionscope-first} apply order) that reference known local indices.</li>
 *   <li>Constructors ({@code <init>}) locate the exact {@code super()}/{@code this()} call via a read-only
 *       {@link AdviceAdapter} pass ({@link #findConstructorSuperCallIndex(int, MethodNode)}), start timing
 *       immediately after it, and record normal exits only — no catch-all handler is added because R8-optimised
 *       bytecode can place pre-{@code super()} blocks after {@code super()} where {@code this} is still
 *       uninitialised. Constructors where {@link AdviceAdapter} throws or sees != 1 {@code super()}/{@code this()}
 *       enter stay untouched.</li>
 *   <li>Non-constructor methods append a catch-all handler LAST in {@link MethodVisitor#visitMaxs(int, int)} so
 *       the method's own {@code catch}/{@code finally} handlers retain precedence and {@code Probe.o}/{@code co}
 *       runs once on both normal returns and uncaught exceptions.</li>
 * </ul>
 */
public final class ProbeMethodAdapter {

    /** JVM internal name of {@code io.github.risyadul.lionscope.probe.Probe}. */
    public static final String PROBE_OWNER = "io/github/risyadul/lionscope/probe/Probe";

    /** Entry probe method descriptor ({@code ()J}). */
    public static final String ENTRY_DESCRIPTOR = "()J";

    /** Exit probe method descriptor ({@code (JI)V}). */
    public static final String EXIT_DESCRIPTOR = "(JI)V";

    private ProbeMethodAdapter() {}

    /**
     * Transforms a buffered {@link MethodNode} into {@code next}, preserving every original local variable slot
     * index and falling back to an untouched copy if a constructor has unsupported pre-{@code super()} control flow.
     *
     * @param api ASM API version (e.g. {@code Opcodes.ASM9})
     * @param method buffered candidate method
     * @param next downstream method visitor
     * @param methodId non-zero 32-bit method id from {@code MethodIdHash.computeId}
     * @param clock {@link ProbeClock#PRECISE} or {@link ProbeClock#COARSE}
     */
    public static void transform(int api, MethodNode method, MethodVisitor next, int methodId, ProbeClock clock) {
        if (clock == null || clock == ProbeClock.NONE) {
            throw new IllegalArgumentException("ProbeMethodAdapter requires PRECISE or COARSE clock");
        }
        int startLocal = computeNextLocalSlot(method);
        if ("<init>".equals(method.name)) {
            int superCallIndex;
            try {
                superCallIndex = findConstructorSuperCallIndex(api, method);
            } catch (RuntimeException ignored) {
                // AdviceAdapter lost track on complex pre-super() control flow: leave constructor untouched.
                method.accept(next);
                return;
            }
            if (superCallIndex < 0) {
                // Unentered or multi-super() constructor: leave untouched rather than risking uninitialized locals.
                method.accept(next);
                return;
            }
            method.accept(new ConstructorProbeVisitor(api, next, methodId, clock, startLocal, superCallIndex));
            return;
        }
        method.accept(new RegularMethodProbeVisitor(api, next, methodId, clock, startLocal));
    }

    /**
     * Computes the first free local variable slot strictly above all parameter slots, instruction local accesses,
     * declared {@code maxLocals}, and {@code LocalVariableTable} entries in {@code method}.
     *
     * @param method buffered method node
     * @return safe local slot index for storing the {@code long} probe start timestamp (occupies {@code slot} and {@code slot + 1})
     */
    public static int computeNextLocalSlot(MethodNode method) {
        int argSlots = Type.getArgumentsAndReturnSizes(method.desc) >> 2;
        if ((method.access & Opcodes.ACC_STATIC) != 0) {
            argSlots -= 1;
        }
        int next = Math.max(Math.max(0, argSlots), method.maxLocals);
        for (AbstractInsnNode insn = method.instructions.getFirst(); insn != null; insn = insn.getNext()) {
            if (insn instanceof VarInsnNode varInsn) {
                int width = isWideVarOpcode(varInsn.getOpcode()) ? 2 : 1;
                next = Math.max(next, varInsn.var + width);
            } else if (insn instanceof IincInsnNode iinc) {
                next = Math.max(next, iinc.var + 1);
            }
        }
        if (method.localVariables != null) {
            for (LocalVariableNode lv : method.localVariables) {
                int width = ("J".equals(lv.desc) || "D".equals(lv.desc)) ? 2 : 1;
                next = Math.max(next, lv.index + width);
            }
        }
        return next;
    }

    /**
     * Runs a read-only {@link AdviceAdapter} simulation over a constructor {@link MethodNode} to locate the exact
     * 0-based {@code visitMethodInsn} index of its {@code super()}/{@code this()} call.
     *
     * @param api ASM API version
     * @param ctor constructor method node
     * @return 0-based method-instruction index of the unique {@code super()}/{@code this()} call, or {@code -1}
     *     if {@code onMethodEnter()} fired 0 times or more than once
     * @throws RuntimeException if {@link AdviceAdapter} loses track of the pre-{@code super()} operand stack
     */
    public static int findConstructorSuperCallIndex(int api, MethodNode ctor) {
        ConstructorSuperLocator locator =
                new ConstructorSuperLocator(api, ctor.access, ctor.name, ctor.desc);
        ctor.accept(locator);
        return locator.enterCount == 1 ? locator.superCallIndex : -1;
    }

    private static boolean isWideVarOpcode(int opcode) {
        return opcode == Opcodes.LLOAD
                || opcode == Opcodes.DLOAD
                || opcode == Opcodes.LSTORE
                || opcode == Opcodes.DSTORE;
    }

    private static boolean isReturnOpcode(int opcode) {
        return opcode == Opcodes.IRETURN
                || opcode == Opcodes.LRETURN
                || opcode == Opcodes.FRETURN
                || opcode == Opcodes.DRETURN
                || opcode == Opcodes.ARETURN
                || opcode == Opcodes.RETURN;
    }

    private static void emitEntry(MethodVisitor mv, ProbeClock clock, int startLocal) {
        mv.visitMethodInsn(Opcodes.INVOKESTATIC, PROBE_OWNER, clock.entryMethodName(), ENTRY_DESCRIPTOR, false);
        mv.visitVarInsn(Opcodes.LSTORE, startLocal);
    }

    private static void emitExit(MethodVisitor mv, ProbeClock clock, int startLocal, int methodId) {
        mv.visitVarInsn(Opcodes.LLOAD, startLocal);
        pushInt(mv, methodId);
        mv.visitMethodInsn(Opcodes.INVOKESTATIC, PROBE_OWNER, clock.exitMethodName(), EXIT_DESCRIPTOR, false);
    }

    private static void pushInt(MethodVisitor mv, int value) {
        if (value >= -1 && value <= 5) {
            mv.visitInsn(Opcodes.ICONST_0 + value);
        } else if (value >= Byte.MIN_VALUE && value <= Byte.MAX_VALUE) {
            mv.visitIntInsn(Opcodes.BIPUSH, value);
        } else if (value >= Short.MIN_VALUE && value <= Short.MAX_VALUE) {
            mv.visitIntInsn(Opcodes.SIPUSH, value);
        } else {
            mv.visitLdcInsn(value);
        }
    }

    private static final class RegularMethodProbeVisitor extends MethodVisitor {
        private final int methodId;
        private final ProbeClock clock;
        private final int startLocal;
        private final Label tryStart = new Label();
        private final Label catchHandler = new Label();
        private boolean entered = false;

        RegularMethodProbeVisitor(
                int api, MethodVisitor next, int methodId, ProbeClock clock, int startLocal) {
            super(api, next);
            this.methodId = methodId;
            this.clock = clock;
            this.startLocal = startLocal;
        }

        @Override
        public void visitCode() {
            super.visitCode();
            emitEntry(mv, clock, startLocal);
            mv.visitLabel(tryStart);
            entered = true;
        }

        @Override
        public void visitInsn(int opcode) {
            if (entered && isReturnOpcode(opcode)) {
                emitExit(mv, clock, startLocal, methodId);
            }
            super.visitInsn(opcode);
        }

        @Override
        public void visitMaxs(int maxStack, int maxLocals) {
            if (entered) {
                mv.visitLabel(catchHandler);
                emitExit(mv, clock, startLocal, methodId);
                mv.visitInsn(Opcodes.ATHROW);
                // Appended after the method's own exception handlers so they keep precedence.
                mv.visitTryCatchBlock(tryStart, catchHandler, catchHandler, null);
            }
            int adjustedStack = entered ? maxStack + 3 : maxStack;
            int adjustedLocals = entered ? Math.max(maxLocals, startLocal + 2) : maxLocals;
            super.visitMaxs(adjustedStack, adjustedLocals);
        }
    }

    private static final class ConstructorProbeVisitor extends MethodVisitor {
        private final int methodId;
        private final ProbeClock clock;
        private final int startLocal;
        private final int superCallIndex;
        private int methodInsnIndex = 0;
        private boolean entered = false;

        ConstructorProbeVisitor(
                int api,
                MethodVisitor next,
                int methodId,
                ProbeClock clock,
                int startLocal,
                int superCallIndex) {
            super(api, next);
            this.methodId = methodId;
            this.clock = clock;
            this.startLocal = startLocal;
            this.superCallIndex = superCallIndex;
        }

        @Override
        public void visitMethodInsn(
                int opcode, String owner, String name, String descriptor, boolean isInterface) {
            int current = methodInsnIndex++;
            super.visitMethodInsn(opcode, owner, name, descriptor, isInterface);
            if (current == superCallIndex) {
                emitEntry(mv, clock, startLocal);
                entered = true;
            }
        }

        @Override
        public void visitInsn(int opcode) {
            if (entered && isReturnOpcode(opcode)) {
                emitExit(mv, clock, startLocal, methodId);
            }
            super.visitInsn(opcode);
        }

        @Override
        public void visitMaxs(int maxStack, int maxLocals) {
            int adjustedStack = entered ? maxStack + 3 : maxStack;
            int adjustedLocals = entered ? Math.max(maxLocals, startLocal + 2) : maxLocals;
            super.visitMaxs(adjustedStack, adjustedLocals);
        }
    }

    private static final class ConstructorSuperLocator extends AdviceAdapter {
        private int methodInsnIndex = -1;
        int superCallIndex = -1;
        int enterCount = 0;

        ConstructorSuperLocator(int api, int access, String name, String descriptor) {
            super(api, null, access, name, descriptor);
        }

        @Override
        public void visitMethodInsn(
                int opcode, String owner, String name, String descriptor, boolean isInterface) {
            methodInsnIndex++;
            super.visitMethodInsn(opcode, owner, name, descriptor, isInterface);
        }

        @Override
        protected void onMethodEnter() {
            enterCount++;
            superCallIndex = methodInsnIndex;
        }
    }
}
