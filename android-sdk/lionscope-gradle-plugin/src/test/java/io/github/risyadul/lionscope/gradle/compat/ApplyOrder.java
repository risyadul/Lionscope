package io.github.risyadul.lionscope.gradle.compat;

/**
 * Plugin application order relative to {@code io.github.risyadul.lionscope}.
 */
public enum ApplyOrder {
    /** Apply {@code io.github.risyadul.lionscope} before the third-party bytecode plugin(s). */
    LIONSCOPE_FIRST("lionscope-first"),
    /** Apply the third-party bytecode plugin(s) before {@code io.github.risyadul.lionscope}. */
    OTHER_FIRST("other-first");

    private final String id;

    ApplyOrder(String id) {
        this.id = id;
    }

    public String id() {
        return id;
    }
}
