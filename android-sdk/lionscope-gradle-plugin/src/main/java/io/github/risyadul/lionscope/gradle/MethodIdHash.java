package io.github.risyadul.lionscope.gradle;

import java.util.Objects;

/**
 * Deterministic 32-bit method identifier and label formatting shared between the build-time id → label table
 * and the method probe pass (ADR 0005).
 */
public final class MethodIdHash {

    private MethodIdHash() {}

    /**
     * Computes the non-zero 32-bit method id for {@code internalOwner.methodName+methodDescriptor}.
     *
     * <p>Zero is reserved as the empty-slot sentinel in the SDK recorder's open-addressing table, so a raw
     * hash of {@code 0} is mapped to {@code 1}.
     *
     * @param internalOwner JVM internal class name (e.g. {@code com/example/app/HomeViewModel})
     * @param methodName JVM method name (e.g. {@code load} or {@code <init>})
     * @param methodDescriptor JVM method descriptor (e.g. {@code ()V})
     * @return non-zero 32-bit method id
     */
    public static int computeId(String internalOwner, String methodName, String methodDescriptor) {
        Objects.requireNonNull(internalOwner, "internalOwner");
        Objects.requireNonNull(methodName, "methodName");
        Objects.requireNonNull(methodDescriptor, "methodDescriptor");
        int hash = (internalOwner + "." + methodName + methodDescriptor).hashCode();
        return hash == 0 ? 1 : hash;
    }

    /**
     * Formats the human-readable method label stored in the id → label table.
     *
     * @param internalOwner JVM internal class name (e.g. {@code com/example/app/HomeViewModel})
     * @param methodName JVM method name
     * @param methodDescriptor JVM method descriptor
     * @return dot-separated label {@code owner.name+descriptor}
     */
    public static String formatLabel(String internalOwner, String methodName, String methodDescriptor) {
        Objects.requireNonNull(internalOwner, "internalOwner");
        Objects.requireNonNull(methodName, "methodName");
        Objects.requireNonNull(methodDescriptor, "methodDescriptor");
        return internalOwner.replace('/', '.') + "." + methodName + methodDescriptor;
    }
}
