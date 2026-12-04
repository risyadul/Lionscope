package io.github.risyadul.lionscope.gradle;

import org.objectweb.asm.Opcodes;

/**
 * Filter determining which classes and methods are included in the build-time {@link MethodLabelTable}.
 *
 * <p>Provides the extension seam for method probe rules (scope, skip lists, {@code @Composable} filtering,
 * and trivial/size rules in later issues) while keeping label collection completely decoupled from ASM
 * transform visitor side effects.
 */
public interface MethodLabelFilter {

    /**
     * Default filter that accepts every non-Lionscope class and every concrete (non-abstract, non-native,
     * non-bridge) method.
     */
    MethodLabelFilter ALL_CONCRETE = new MethodLabelFilter() {
        @Override
        public boolean shouldIncludeClass(String internalName) {
            return !LionscopePackages.isOwnSdkInternalName(internalName);
        }

        @Override
        public boolean shouldIncludeMethod(
                String internalName, int access, String methodName, String descriptor) {
            return (access & (Opcodes.ACC_ABSTRACT | Opcodes.ACC_NATIVE | Opcodes.ACC_BRIDGE)) == 0;
        }
    };

    /**
     * Returns {@code true} if the class with the given JVM internal name should be scanned.
     *
     * @param internalName JVM internal class name (e.g. {@code com/example/Foo})
     * @return {@code true} to inspect the class's methods
     */
    boolean shouldIncludeClass(String internalName);

    /**
     * Returns {@code true} if the method should be included in the id → label table.
     *
     * @param internalName JVM internal owner name
     * @param access JVM method access flags
     * @param methodName JVM method name
     * @param descriptor JVM method descriptor
     * @return {@code true} to include the method
     */
    boolean shouldIncludeMethod(String internalName, int access, String methodName, String descriptor);
}
