package io.github.risyadul.lionscope.gradle.hooks;

import java.util.List;
import org.objectweb.asm.MethodVisitor;
import org.objectweb.asm.Opcodes;

/**
 * Reusable ASM {@link MethodVisitor} that rewrites call sites matching any {@link CallSiteRule} into an
 * {@code INVOKESTATIC} call to the configured Lionscope hook method.
 */
public final class CallSiteMethodVisitor extends MethodVisitor {

    private final List<CallSiteRule> rules;

    /**
     * Creates a call-site rewriting method visitor.
     *
     * @param api ASM API version
     * @param next downstream method visitor
     * @param rules ordered call-site rewrite rules (first match wins)
     */
    public CallSiteMethodVisitor(int api, MethodVisitor next, List<CallSiteRule> rules) {
        super(api, next);
        this.rules = List.copyOf(rules);
    }

    @Override
    public void visitMethodInsn(
            int opcode, String owner, String name, String descriptor, boolean isInterface) {
        for (CallSiteRule rule : rules) {
            if (rule.matches(opcode, owner, name, descriptor)) {
                super.visitMethodInsn(
                        Opcodes.INVOKESTATIC,
                        rule.getHookOwner(),
                        rule.getHookName(),
                        rule.getHookDescriptor(),
                        false);
                return;
            }
        }
        super.visitMethodInsn(opcode, owner, name, descriptor, isInterface);
    }
}
