package io.github.risyadul.lionscope.gradle;

import java.util.Locale;

/**
 * Method-probe scope configured under {@code lionscope { methods { scope ... } }}.
 */
public enum MethodScope {
    /** Default debug scope: probes app and third-party libraries while skipping AndroidX, protobuf, okio, and core runtimes. */
    EXTENDED,
    /** Lighter scope: probes app packages and library platform/entry-point boundary methods only. */
    BOUNDARY,
    /** Broadest scope: drops the extended skips (keeps only Lionscope and hot language runtime skips). */
    ALL;

    /**
     * Parses a scope name case-insensitively ({@code extended}, {@code boundary}, or {@code all}).
     *
     * @param value scope name
     * @return matching {@link MethodScope}
     */
    public static MethodScope parse(String value) {
        if (value == null || value.isBlank()) {
            throw new IllegalArgumentException(
                    "Invalid Lionscope method scope '" + value + "': expected one of extended, boundary, all.");
        }
        try {
            return MethodScope.valueOf(value.trim().toUpperCase(Locale.ROOT));
        } catch (IllegalArgumentException e) {
            throw new IllegalArgumentException(
                    "Invalid Lionscope method scope '" + value + "': expected one of extended, boundary, all.", e);
        }
    }
}
