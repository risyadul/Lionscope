package io.github.risyadul.lionscope.gradle.probes;

import org.objectweb.asm.Label;
import org.objectweb.asm.MethodVisitor;
import org.objectweb.asm.Opcodes;
import org.objectweb.asm.Type;
import org.objectweb.asm.commons.AdviceAdapter;

/**
 * ASM {@link AdviceAdapter} that injects a Lionscope method probe pair ({@code Probe.i()/o(long, int)} or
 * {@code Probe.ci()/co(long, int)}) per ADR 0005.
 *
 * <p>Safety invariants:
 * <ul>
 *   <li>Writes injected probe instructions directly to {@code mv} so {@link AdviceAdapter}'s constructor stack
 *       simulation never sees injected bytecode.</li>
 *   <li>Constructors ({@code <init>}) start timing after {@code super()}/{@code this()} and record normal
 *       exits only — no catch-all handler is added to constructors because R8-optimised bytecode can place
 *       pre-{@code super()} blocks after the {@code super()} call where {@code this} is still uninitialised.</li>
 *   <li>Non-constructor methods append a catch-all handler LAST in {@link #visitMaxs(int, int)} so the
 *       method's own {@code catch}/{@code finally} handlers retain precedence and {@code Probe.o}/{@code co}
 *       runs once on both normal returns and uncaught exceptions.</li>
 * </ul>
 */
public final class ProbeMethodAdapter extends AdviceAdapter {

    /** JVM internal name of {@code io.github.risyadul.lionscope.probe.Probe}. */
    public static final String PROBE_OWNER = "io/github/risyadul/lionscope/probe/Probe";

    /** Entry probe method descriptor ({@code ()J}). */
    public static final String ENTRY_DESCRIPTOR = "()J";

    /** Exit probe method descriptor ({@code (JI)V}). */
    public static final String EXIT_DESCRIPTOR = "(JI)V";

    private final String methodName;
    private final int methodId;
    private final ProbeClock clock;
    private final Label tryStart = new Label();
    private final Label catchHandler = new Label();
    private int startLocal = -1;
    private int enterCount = 0;

    /**
     * Creates a method-probe adapter.
     *
     * @param api ASM API version (e.g. {@code Opcodes.ASM9})
     * @param next downstream method visitor
     * @param access JVM method access flags
     * @param name JVM method name
     * @param descriptor JVM method descriptor
     * @param methodId non-zero 32-bit method id from {@code MethodIdHash.computeId}
     * @param clock {@link ProbeClock#PRECISE} or {@link ProbeClock#COARSE}
     */
    public ProbeMethodAdapter(
            int api,
            MethodVisitor next,
            int access,
            String name,
            String descriptor,
            int methodId,
            ProbeClock clock) {
        super(api, next, access, name, descriptor);
        if (clock == null || clock == ProbeClock.NONE) {
            throw new IllegalArgumentException("ProbeMethodAdapter requires PRECISE or COARSE clock");
        }
        this.methodName = name;
        this.methodId = methodId;
        this.clock = clock;
    }

    /**
     * Number of times {@link #onMethodEnter()} fired (must be exactly {@code 1} for constructors to guard
     * against unentered or multi-{@code super()} constructor shapes).
     *
     * @return entry count
     */
    public int getEnterCount() {
        return enterCount;
    }

    @Override
    protected void onMethodEnter() {
        enterCount++;
        mv.visitMethodInsn(INVOKESTATIC, PROBE_OWNER, clock.entryMethodName(), ENTRY_DESCRIPTOR, false);
        startLocal = newLocal(Type.LONG_TYPE);
        mv.visitVarInsn(LSTORE, startLocal);
        mv.visitLabel(tryStart);
    }

    @Override
    protected void onMethodExit(int opcode) {
        if (opcode != ATHROW && startLocal >= 0) {
            emitExit();
        }
    }

    @Override
    public void visitMaxs(int maxStack, int maxLocals) {
        if (startLocal >= 0 && !"<init>".equals(methodName)) {
            mv.visitLabel(catchHandler);
            emitExit();
            mv.visitInsn(ATHROW);
            // Appended after the method's own exception handlers so they keep precedence.
            mv.visitTryCatchBlock(tryStart, catchHandler, catchHandler, null);
        }
        int adjustedStack = startLocal >= 0 ? maxStack + 3 : maxStack;
        int adjustedLocals = startLocal >= 0 ? Math.max(maxLocals, startLocal + 2) : maxLocals;
        super.visitMaxs(adjustedStack, adjustedLocals);
    }

    private void emitExit() {
        mv.visitVarInsn(LLOAD, startLocal);
        pushInt(mv, methodId);
        mv.visitMethodInsn(INVOKESTATIC, PROBE_OWNER, clock.exitMethodName(), EXIT_DESCRIPTOR, false);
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
}
