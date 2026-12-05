package io.github.risyadul.lionscope.gradle.hooks;

import java.util.Objects;
import java.util.function.Predicate;
import org.objectweb.asm.Opcodes;

/**
 * Immutable call-site rewrite rule replacing a matching {@code INVOKE*} instruction with an
 * {@code INVOKESTATIC} call to a Lionscope hook method.
 *
 * <p>{@code INVOKESPECIAL} (such as {@code super.setContentView(...)} or {@code super.openConnection()}) is
 * explicitly never matched by the standard factories to prevent infinite recursion in subclasses overriding
 * platform APIs.
 */
public final class CallSiteRule {

    private final int targetOpcode;
    private final Predicate<String> ownerMatcher;
    private final String targetName;
    private final String targetDescriptor;
    private final String hookOwner;
    private final String hookName;
    private final String hookDescriptor;

    private CallSiteRule(
            int targetOpcode,
            Predicate<String> ownerMatcher,
            String receiverInternalType,
            String targetName,
            String targetDescriptor,
            String hookOwner,
            String hookName,
            String hookDescriptor) {
        this.targetOpcode = targetOpcode;
        this.ownerMatcher = Objects.requireNonNull(ownerMatcher, "ownerMatcher");
        this.targetName = requireNonEmpty(targetName, "targetName");
        this.targetDescriptor = requireNonEmpty(targetDescriptor, "targetDescriptor");
        this.hookOwner = requireNonEmpty(hookOwner, "hookOwner");
        this.hookName = requireNonEmpty(hookName, "hookName");
        this.hookDescriptor = requireNonEmpty(hookDescriptor, "hookDescriptor");
        validateDescriptor(targetOpcode, receiverInternalType, targetDescriptor, hookDescriptor);
    }

    /**
     * Creates a rule rewriting an exact {@code INVOKEVIRTUAL} call site (e.g.
     * {@code java/net/URL.openConnection()Ljava/net/URLConnection;}) to a static hook accepting the receiver
     * as its first parameter.
     *
     * @param targetOwner exact JVM internal owner name
     * @param targetName target method name
     * @param targetDescriptor target JVM method descriptor
     * @param hookOwner JVM internal owner of the static hook
     * @param hookName static hook method name
     * @param hookDescriptor static hook JVM descriptor (must prepend {@code L<targetOwner>;})
     * @return validated call-site rule
     */
    public static CallSiteRule virtualCall(
            String targetOwner,
            String targetName,
            String targetDescriptor,
            String hookOwner,
            String hookName,
            String hookDescriptor) {
        requireNonEmpty(targetOwner, "targetOwner");
        return new CallSiteRule(
                Opcodes.INVOKEVIRTUAL,
                targetOwner::equals,
                targetOwner,
                targetName,
                targetDescriptor,
                hookOwner,
                hookName,
                hookDescriptor);
    }

    /**
     * Creates a rule rewriting an {@code INVOKEVIRTUAL} call site whose owner matches {@code ownerMatcher}
     * (for example, subclasses of {@code android/app/Activity} invoking {@code setContentView}) to a static
     * hook accepting {@code receiverInternalType} as its first parameter.
     *
     * @param ownerMatcher predicate on the call-site's JVM internal owner name
     * @param receiverInternalType JVM internal receiver type declared by the static hook's first parameter
     * @param targetName target method name
     * @param targetDescriptor target JVM method descriptor
     * @param hookOwner JVM internal owner of the static hook
     * @param hookName static hook method name
     * @param hookDescriptor static hook JVM descriptor (must prepend {@code L<receiverInternalType>;})
     * @return validated call-site rule
     */
    public static CallSiteRule virtualCallMatchingOwner(
            Predicate<String> ownerMatcher,
            String receiverInternalType,
            String targetName,
            String targetDescriptor,
            String hookOwner,
            String hookName,
            String hookDescriptor) {
        requireNonEmpty(receiverInternalType, "receiverInternalType");
        return new CallSiteRule(
                Opcodes.INVOKEVIRTUAL,
                ownerMatcher,
                receiverInternalType,
                targetName,
                targetDescriptor,
                hookOwner,
                hookName,
                hookDescriptor);
    }

    /**
     * Creates a rule rewriting an exact {@code INVOKEINTERFACE} call site to a static hook accepting the
     * receiver interface as its first parameter.
     *
     * @param targetOwner exact JVM internal interface name
     * @param targetName target method name
     * @param targetDescriptor target JVM method descriptor
     * @param hookOwner JVM internal owner of the static hook
     * @param hookName static hook method name
     * @param hookDescriptor static hook JVM descriptor (must prepend {@code L<targetOwner>;})
     * @return validated call-site rule
     */
    public static CallSiteRule interfaceCall(
            String targetOwner,
            String targetName,
            String targetDescriptor,
            String hookOwner,
            String hookName,
            String hookDescriptor) {
        requireNonEmpty(targetOwner, "targetOwner");
        return new CallSiteRule(
                Opcodes.INVOKEINTERFACE,
                targetOwner::equals,
                targetOwner,
                targetName,
                targetDescriptor,
                hookOwner,
                hookName,
                hookDescriptor);
    }

    /**
     * Creates a rule rewriting an exact {@code INVOKESTATIC} call site to a static hook with the same
     * descriptor.
     *
     * @param targetOwner exact JVM internal owner name
     * @param targetName target method name
     * @param targetDescriptor target JVM method descriptor
     * @param hookOwner JVM internal owner of the static hook
     * @param hookName static hook method name
     * @param hookDescriptor static hook JVM descriptor (must equal {@code targetDescriptor})
     * @return validated call-site rule
     */
    public static CallSiteRule staticCall(
            String targetOwner,
            String targetName,
            String targetDescriptor,
            String hookOwner,
            String hookName,
            String hookDescriptor) {
        requireNonEmpty(targetOwner, "targetOwner");
        return new CallSiteRule(
                Opcodes.INVOKESTATIC,
                targetOwner::equals,
                null,
                targetName,
                targetDescriptor,
                hookOwner,
                hookName,
                hookDescriptor);
    }

    /**
     * Returns {@code true} if the given JVM invoke instruction matches this rule.
     *
     * @param opcode JVM invoke opcode
     * @param owner JVM internal owner name
     * @param name method name
     * @param descriptor JVM method descriptor
     * @return {@code true} if this call site should be rewritten
     */
    public boolean matches(int opcode, String owner, String name, String descriptor) {
        return opcode == targetOpcode
                && targetName.equals(name)
                && targetDescriptor.equals(descriptor)
                && ownerMatcher.test(owner);
    }

    /** @return matched JVM invoke opcode */
    public int getTargetOpcode() {
        return targetOpcode;
    }

    /** @return target method name */
    public String getTargetName() {
        return targetName;
    }

    /** @return target JVM method descriptor */
    public String getTargetDescriptor() {
        return targetDescriptor;
    }

    /** @return JVM internal owner of the replacement static hook */
    public String getHookOwner() {
        return hookOwner;
    }

    /** @return replacement static hook method name */
    public String getHookName() {
        return hookName;
    }

    /** @return replacement static hook JVM method descriptor */
    public String getHookDescriptor() {
        return hookDescriptor;
    }

    private static void validateDescriptor(
            int opcode, String receiverInternalType, String targetDesc, String hookDesc) {
        if (!targetDesc.startsWith("(")) {
            throw new IllegalArgumentException("Invalid target method descriptor: " + targetDesc);
        }
        if (opcode == Opcodes.INVOKESTATIC) {
            if (!targetDesc.equals(hookDesc)) {
                throw new IllegalArgumentException(
                        "INVOKESTATIC call-site hook descriptor must equal target descriptor "
                                + targetDesc
                                + ", got: "
                                + hookDesc);
            }
            return;
        }
        String expected = "(L" + receiverInternalType + ";" + targetDesc.substring(1);
        if (!expected.equals(hookDesc)) {
            throw new IllegalArgumentException(
                    "Call-site hook descriptor must be " + expected + ", got: " + hookDesc);
        }
    }

    private static String requireNonEmpty(String value, String name) {
        if (value == null || value.isEmpty()) {
            throw new IllegalArgumentException(name + " must not be null or empty");
        }
        return value;
    }
}
