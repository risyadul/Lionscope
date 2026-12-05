package io.github.risyadul.lionscope.gradle;

import java.util.Objects;

/**
 * Single row in {@link MethodLabelTable}: a 32-bit method id, its canonical label, and its owning library
 * coordinate (empty string for app/unattributed classes).
 */
public final class MethodLabelEntry implements Comparable<MethodLabelEntry> {

    private final int id;
    private final String label;
    private final String library;

    /**
     * Creates a method label entry.
     *
     * @param id non-zero 32-bit method id from {@link MethodIdHash#computeId(String, String, String)}
     * @param label canonical method label from {@link MethodIdHash#formatLabel(String, String, String)}
     * @param library owning library coordinate ({@code group:artifact}) or empty string
     */
    public MethodLabelEntry(int id, String label, String library) {
        this.id = id;
        this.label = Objects.requireNonNull(label, "label");
        this.library = library == null ? "" : library;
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
     * Canonical {@code dotOwner.methodName+descriptor} label.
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
        return this.library.compareTo(other.library);
    }

    @Override
    public boolean equals(Object obj) {
        if (this == obj) {
            return true;
        }
        if (!(obj instanceof MethodLabelEntry other)) {
            return false;
        }
        return id == other.id && label.equals(other.label) && library.equals(other.library);
    }

    @Override
    public int hashCode() {
        return Objects.hash(id, label, library);
    }

    @Override
    public String toString() {
        return id + "\t" + label + "\t" + library;
    }
}
