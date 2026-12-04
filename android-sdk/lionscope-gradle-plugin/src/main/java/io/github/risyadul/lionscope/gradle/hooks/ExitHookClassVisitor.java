package io.github.risyadul.lionscope.gradle.hooks;

import io.github.risyadul.lionscope.gradle.LionscopePackages;
import java.util.Arrays;
import java.util.List;
import org.objectweb.asm.ClassVisitor;
import org.objectweb.asm.MethodVisitor;
import org.objectweb.asm.Opcodes;

/**
 * Reusable {@link ClassVisitor} that applies one or more {@link ExitHookSpec}s to matching concrete methods
 * of a class, while defensively skipping Lionscope's own SDK classes.
 */
public final class ExitHookClassVisitor extends ClassVisitor {

    private final List<ExitHookSpec> specs;
    private String ownerInternalName;
    private boolean ownSdkClass;

    /**
     * Creates a class visitor applying the given exit-hook specifications.
     *
     * @param api ASM API version
     * @param next downstream class visitor
     * @param specs ordered exit hook specifications
     */
    public ExitHookClassVisitor(int api, ClassVisitor next, ExitHookSpec... specs) {
        this(api, next, Arrays.asList(specs));
    }

    /**
     * Creates a class visitor applying the given exit-hook specifications.
     *
     * @param api ASM API version
     * @param next downstream class visitor
     * @param specs ordered exit hook specifications
     */
    public ExitHookClassVisitor(int api, ClassVisitor next, List<ExitHookSpec> specs) {
        super(api, next);
        this.specs = List.copyOf(specs);
    }

    @Override
    public void visit(
            int version,
            int access,
            String name,
            String signature,
            String superName,
            String[] interfaces) {
        this.ownerInternalName = name;
        this.ownSdkClass = LionscopePackages.isOwnSdkInternalName(name);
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
        if ((access & (Opcodes.ACC_ABSTRACT | Opcodes.ACC_NATIVE | Opcodes.ACC_BRIDGE)) != 0) {
            return mv;
        }
        boolean isStatic = (access & Opcodes.ACC_STATIC) != 0;
        MethodVisitor current = mv;
        for (int i = specs.size() - 1; i >= 0; i--) {
            ExitHookSpec spec = specs.get(i);
            if (isStatic && spec.isPassReceiver()) {
                continue;
            }
            if (spec.matchesMethod(name, descriptor)) {
                current = new ExitHookMethodVisitor(
                        api, current, ownerInternalName, access, name, descriptor, spec);
            }
        }
        return current;
    }
}
