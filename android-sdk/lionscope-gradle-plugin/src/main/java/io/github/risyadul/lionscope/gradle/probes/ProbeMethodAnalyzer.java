package io.github.risyadul.lionscope.gradle.probes;

import org.objectweb.asm.Opcodes;
import org.objectweb.asm.Type;
import org.objectweb.asm.tree.AbstractInsnNode;
import org.objectweb.asm.tree.InvokeDynamicInsnNode;
import org.objectweb.asm.tree.MethodInsnNode;
import org.objectweb.asm.tree.MethodNode;
import org.objectweb.asm.tree.TypeInsnNode;
import org.objectweb.asm.tree.VarInsnNode;

/**
 * Pure bytecode eligibility analyzer implementing ADR 0005's ASM safety and filtering rules for method probes.
 */
public final class ProbeMethodAnalyzer {

    /** Descriptor fragment present on every Compose-compiler-transformed {@code @Composable} function. */
    public static final String COMPOSER_DESCRIPTOR = "Landroidx/compose/runtime/Composer;";

    /** Outcome of analyzing a method before probe injection. */
    public enum Decision {
        /** Method is eligible for probe injection. */
        INSTRUMENT,
        /** Method is abstract, native, or a bridge method. */
        SKIP_ABSTRACT_NATIVE_BRIDGE,
        /** Method is a {@code @Composable} function (covered by the composition tracer). */
        SKIP_COMPOSABLE,
        /** Method has no invokes and at most {@code trivialMaxInstructions} bytecode instructions. */
        SKIP_TRIVIAL,
        /** Method exceeds {@code maxInstructions} (guards against JVM/DEX 64 KiB limits). */
        SKIP_TOO_LARGE,
        /** Method contains explicit monitor instructions ({@code MONITORENTER}/{@code MONITOREXIT}). */
        SKIP_EXPLICIT_MONITOR,
        /** Method stores into an argument slot or {@code this} (optimiser-only shape that breaks D8 frames). */
        SKIP_OPTIMISER_ARG_SLOT_REUSE,
        /** Method allocates {@code NEW} without an immediate {@code DUP}, or stores an uninitialised {@code NEW}. */
        SKIP_OPTIMISER_UNINIT_NEW,
        /** Method contains legacy {@code JSR}/{@code RET} subroutines incompatible with ASM frame recomputation. */
        SKIP_JSR_RET
    }

    private ProbeMethodAnalyzer() {}

    /**
     * Fast pre-filter run in {@code ClassVisitor.visitMethod} before buffering instructions into a
     * {@link MethodNode}.
     *
     * @param access JVM method access flags
     * @param descriptor JVM method descriptor
     * @param skipComposable whether to skip {@code @Composable} functions
     * @return {@link Decision#INSTRUMENT} to buffer and analyze the body, or a skip reason
     */
    public static Decision preFilter(int access, String descriptor, boolean skipComposable) {
        if ((access & (Opcodes.ACC_ABSTRACT | Opcodes.ACC_NATIVE | Opcodes.ACC_BRIDGE)) != 0) {
            return Decision.SKIP_ABSTRACT_NATIVE_BRIDGE;
        }
        if (skipComposable && descriptor != null && descriptor.contains(COMPOSER_DESCRIPTOR)) {
            return Decision.SKIP_COMPOSABLE;
        }
        return Decision.INSTRUMENT;
    }

    /**
     * Analyzes a buffered {@link MethodNode} against all ADR 0005 safety and filtering rules.
     *
     * @param node buffered method node
     * @param trivialMaxInstructions maximum real instruction count for invoke-free trivial methods to skip
     * @param maxInstructions maximum real instruction count allowed for probed methods
     * @param skipComposable whether to skip {@code @Composable} functions
     * @return analysis decision
     */
    public static Decision analyze(
            MethodNode node, int trivialMaxInstructions, int maxInstructions, boolean skipComposable) {
        Decision pre = preFilter(node.access, node.desc, skipComposable);
        if (pre != Decision.INSTRUMENT) {
            return pre;
        }
        int argSlots = (Type.getArgumentsAndReturnSizes(node.desc) >> 2)
                - ((node.access & Opcodes.ACC_STATIC) != 0 ? 1 : 0);

        int realInsns = 0;
        boolean hasInvoke = false;
        boolean hasMonitor = false;
        boolean hasArgSlotStore = false;
        boolean hasUninitNew = false;
        boolean hasJsrRet = false;

        for (AbstractInsnNode insn = node.instructions.getFirst(); insn != null; insn = insn.getNext()) {
            int opcode = insn.getOpcode();
            if (opcode >= 0) {
                realInsns++;
            }
            if (opcode == Opcodes.MONITORENTER || opcode == Opcodes.MONITOREXIT) {
                hasMonitor = true;
            }
            if (opcode == Opcodes.JSR || opcode == Opcodes.RET) {
                hasJsrRet = true;
            }
            if (insn instanceof MethodInsnNode || insn instanceof InvokeDynamicInsnNode) {
                hasInvoke = true;
            }
            if (insn instanceof VarInsnNode varInsn
                    && opcode >= Opcodes.ISTORE
                    && opcode <= Opcodes.ASTORE
                    && varInsn.var < argSlots) {
                hasArgSlotStore = true;
            }
            if (insn instanceof TypeInsnNode && opcode == Opcodes.NEW) {
                AbstractInsnNode nextReal = nextRealInsn(insn);
                if (nextReal == null || nextReal.getOpcode() != Opcodes.DUP) {
                    hasUninitNew = true;
                } else {
                    AbstractInsnNode afterDup = nextRealInsn(nextReal);
                    if (afterDup instanceof VarInsnNode && afterDup.getOpcode() == Opcodes.ASTORE) {
                        hasUninitNew = true;
                    }
                }
            }
        }

        if (hasJsrRet) {
            return Decision.SKIP_JSR_RET;
        }
        if (hasMonitor) {
            return Decision.SKIP_EXPLICIT_MONITOR;
        }
        if (hasArgSlotStore) {
            return Decision.SKIP_OPTIMISER_ARG_SLOT_REUSE;
        }
        if (hasUninitNew) {
            return Decision.SKIP_OPTIMISER_UNINIT_NEW;
        }
        if (!hasInvoke && realInsns <= trivialMaxInstructions) {
            return Decision.SKIP_TRIVIAL;
        }
        if (realInsns > maxInstructions) {
            return Decision.SKIP_TOO_LARGE;
        }
        return Decision.INSTRUMENT;
    }

    private static AbstractInsnNode nextRealInsn(AbstractInsnNode insn) {
        AbstractInsnNode cur = insn.getNext();
        while (cur != null && cur.getOpcode() < 0) {
            cur = cur.getNext();
        }
        return cur;
    }
}
