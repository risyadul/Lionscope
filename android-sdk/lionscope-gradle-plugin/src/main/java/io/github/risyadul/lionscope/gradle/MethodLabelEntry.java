package io.github.risyadul.lionscope.gradle;

import java.util.Objects;

/**
 * Single row in {@link MethodLabelTable}: a 32-bit method id, its label, its owning library coordinate
 * (empty string for app/unattributed classes), and whether it was probed on the coarse clock.
 */
public final class MethodLabelEntry implements Comparable<MethodLabelEntry> {

    /** Highest retention priority: app / local-module methods (empty library coordinate). */
    public static final int PRIORITY_APP = 0;

    /** Medium retention priority: precise-probed ({@code Probe.o}) external library methods. */
    public static final int PRIORITY_PRECISE_LIBRARY = 1;

    /** Lowest retention priority: coarse-probed ({@code Probe.co}) external library methods. */
    public static final int PRIORITY_COARSE_LIBRARY = 2;

    private final int id;
    private final String label;
    private final String library;
    private final boolean coarse;

    /**
     * Creates a precise method label entry.
     *
     * @param id non-zero 32-bit method id from {@link MethodIdHash#computeId(String, String, String)}
     * @param label method label
     * @param library owning library coordinate ({@code group:artifact}) or empty string
     */
    public MethodLabelEntry(int id, String label, String library) {
        this(id, label, library, false);
    }

    /**
     * Creates a method label entry with probe-clock metadata.
     *
     * @param id non-zero 32-bit method id from {@link MethodIdHash#computeId(String, String, String)}
     * @param label method label
     * @param library owning library coordinate ({@code group:artifact}) or empty string
     * @param coarse {@code true} when probed with {@code Probe.co} (coarse clock), {@code false} for precise
     */
    public MethodLabelEntry(int id, String label, String library, boolean coarse) {
        this.id = id;
        this.label = Objects.requireNonNull(label, "label");
        this.library = library == null ? "" : library;
        this.coarse = coarse;
    }

    /**
     * Non-zero 32-bit method id.
     *
     * @return method id
     */
    public int getId() {
        return id;
    }

    /**
     * Method label ({@code dotOwner.methodName} when not overloaded among probed methods in its class, or
     * {@code dotOwner.methodName+descriptor} when two or more probed entries share {@code dotOwner.methodName}).
     *
     * @return method label
     */
    public String getLabel() {
        return label;
    }

    /**
     * Owning external library coordinate ({@code group:artifact}) or empty string for app/unattributed code.
     *
     * @return library coordinate or empty string
     */
    public String getLibrary() {
        return library;
    }

    /**
     * Whether this method was probed on the coarse clock ({@code Probe.co}).
     *
     * @return {@code true} for coarse-probed methods, {@code false} otherwise
     */
    public boolean isCoarse() {
        return coarse;
    }

    /**
     * Retention priority tier (lower value = kept first, dropped last):
     * {@link #PRIORITY_APP} &lt; {@link #PRIORITY_PRECISE_LIBRARY} &lt; {@link #PRIORITY_COARSE_LIBRARY}.
     *
     * @return priority tier
     */
    public int getPriority() {
        if (library.isEmpty()) {
            return PRIORITY_APP;
        }
        return coarse ? PRIORITY_COARSE_LIBRARY : PRIORITY_PRECISE_LIBRARY;
    }

    @Override
    public int compareTo(MethodLabelEntry other) {
        int c = Integer.compare(this.id, other.id);
        if (c != 0) {
            return c;
        }
        c = this.label.compareTo(other.label);
        if (c != 0) {
            return c;
        }
        c = this.library.compareTo(other.library);
        if (c != 0) {
            return c;
        }
        return Boolean.compare(this.coarse, other.coarse);
    }

    @Override
    public boolean equals(Object obj) {
        if (this == obj) {
            return true;
        }
        if (!(obj instanceof MethodLabelEntry other)) {
            return false;
        }
        return id == other.id
                && coarse == other.coarse
                && label.equals(other.label)
                && library.equals(other.library);
    }

    @Override
    public int hashCode() {
        return Objects.hash(id, label, library, coarse);
    }

    @Override
    public String toString() {
        return id + "\t" + label + "\t" + library + (coarse ? "\tc" : "");
    }
}
