package io.github.risyadul.lionscope.gradle.hooks;

import org.objectweb.asm.MethodVisitor;
import org.objectweb.asm.Opcodes;
import org.objectweb.asm.Type;
import org.objectweb.asm.commons.AdviceAdapter;

/**
 * Reusable ASM {@link AdviceAdapter} helper that injects a static exit hook before every normal return of a
 * method or constructor according to an {@link ExitHookSpec}.
 *
 * <p>Key safety invariants (ADR 0005):
 * <ul>
 *   <li>Normal returns only: {@code ATHROW} never invokes the exit hook (throwing constructors and failing
 *       builders remain untouched).</li>
 *   <li>Delegating constructors ({@code this(...)}) skip {@code <init>} exit hooks so a constructed instance
 *       is reported once by the constructor that invokes {@code super(...)}.</li>
 *   <li>Injected instructions are written directly to {@code mv} rather than {@code super} so
 *       {@link AdviceAdapter}'s constructor stack simulation is never perturbed.</li>
 *   <li>Both 1-slot ({@code int}, {@code float}, references) and 2-slot ({@code long}, {@code double})
 *       return values are handled without invalid stack manipulations.</li>
 * </ul>
 */
public final class ExitHookMethodVisitor extends AdviceAdapter {

    private final String ownerInternalName;
    private final ExitHookSpec spec;
    private final Type returnType;
    private final boolean isConstructor;
    private boolean constructorEntered;
    private boolean delegatesToThis;

    /**
     * Creates an exit-hook method visitor.
     *
     * @param api ASM API version (e.g. {@code Opcodes.ASM9})
     * @param next downstream method visitor
     * @param ownerInternalName JVM internal name of the class declaring the method
     * @param access JVM method access flags
     * @param name JVM method name
     * @param descriptor JVM method descriptor
     * @param spec exit hook specification
     */
    public ExitHookMethodVisitor(
            int api,
            MethodVisitor next,
            String ownerInternalName,
            int access,
            String name,
            String descriptor,
            ExitHookSpec spec) {
        super(api, next, access, name, descriptor);
        this.ownerInternalName = ownerInternalName;
        this.spec = spec;
        this.returnType = Type.getReturnType(descriptor);
        this.isConstructor = "<init>".equals(name);
        boolean isStaticMethod = (access & Opcodes.ACC_STATIC) != 0;
        if (spec.isPassReceiver() && isStaticMethod) {
            throw new IllegalArgumentException(
                    "ExitHookSpec with passReceiver=true cannot be applied to static method "
                            + name
                            + descriptor);
        }
    }

    @Override
    protected void onMethodEnter() {
        if (isConstructor) {
            constructorEntered = true;
        }
    }

    @Override
    public void visitMethodInsn(
            int opcodeAndSource, String owner, String name, String descriptor, boolean isInterface) {
        boolean enteredBefore = constructorEntered;
        super.visitMethodInsn(opcodeAndSource, owner, name, descriptor, isInterface);
        if (isConstructor
                && !enteredBefore
                && constructorEntered
                && (opcodeAndSource & 0xFF) == INVOKESPECIAL
                && "<init>".equals(name)
                && ownerInternalName != null
                && ownerInternalName.equals(owner)) {
            delegatesToThis = true;
        }
    }

    @Override
    protected void onMethodExit(int opcode) {
        if (opcode == ATHROW || delegatesToThis) {
            return;
        }
        switch (spec.getMode()) {
            case VOID_EXIT -> emitVoidExit(opcode);
            case TRANSFORM_RETURN -> emitTransformReturn(opcode);
            case OBSERVE_RETURN -> emitObserveReturn(opcode);
        }
    }

    private void emitVoidExit(int opcode) {
        if (opcode != RETURN) {
            return;
        }
        if (spec.isPassReceiver()) {
            mv.visitVarInsn(ALOAD, 0);
        }
        invokeHook();
    }

    private void emitTransformReturn(int opcode) {
        if (!isValueReturnOpcode(opcode)) {
            return;
        }
        if (!spec.isPassReceiver()) {
            invokeHook();
            return;
        }
        if (returnType.getSize() == 1) {
            // Stack: [ret] -> [ret, this] -> [this, ret] -> [transformedRet]
            mv.visitVarInsn(ALOAD, 0);
            mv.visitInsn(SWAP);
            invokeHook();
        } else {
            // 2-slot return value (long/double): park in a fresh local slot.
            int tmp = newLocal(returnType);
            mv.visitVarInsn(returnType.getOpcode(ISTORE), tmp);
            mv.visitVarInsn(ALOAD, 0);
            mv.visitVarInsn(returnType.getOpcode(ILOAD), tmp);
            invokeHook();
        }
    }

    private void emitObserveReturn(int opcode) {
        if (!isValueReturnOpcode(opcode)) {
            return;
        }
        if (!spec.isPassReceiver()) {
            mv.visitInsn(returnType.getSize() == 2 ? DUP2 : DUP);
            invokeHook();
            return;
        }
        if (returnType.getSize() == 1) {
            // Stack: [ret] -> [ret, ret] -> [ret, ret, this] -> [ret, this, ret] -> [ret]
            mv.visitInsn(DUP);
            mv.visitVarInsn(ALOAD, 0);
            mv.visitInsn(SWAP);
            invokeHook();
        } else {
            // 2-slot return value (long/double): park in a fresh local slot, invoke, then reload.
            int tmp = newLocal(returnType);
            mv.visitVarInsn(returnType.getOpcode(ISTORE), tmp);
            mv.visitVarInsn(ALOAD, 0);
            mv.visitVarInsn(returnType.getOpcode(ILOAD), tmp);
            invokeHook();
            mv.visitVarInsn(returnType.getOpcode(ILOAD), tmp);
        }
    }

    private void invokeHook() {
        mv.visitMethodInsn(
                INVOKESTATIC,
                spec.getHookOwner(),
                spec.getHookMethodName(),
                spec.getHookMethodDescriptor(),
                false);
    }

    private static boolean isValueReturnOpcode(int opcode) {
        return opcode == IRETURN
                || opcode == LRETURN
                || opcode == FRETURN
                || opcode == DRETURN
                || opcode == ARETURN;
    }
}
