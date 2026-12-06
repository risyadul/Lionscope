package io.github.risyadul.lionscope.gradle;

import java.util.Objects;

/**
 * Resolved external Maven library coordinate and version recorded in {@link LibraryTable}.
 */
public final class LibraryInfo implements Comparable<LibraryInfo> {

    private final String group;
    private final String artifact;
    private final String version;

    /**
     * Creates a library descriptor.
     *
     * @param group Maven group ID (e.g. {@code com.squareup.okhttp3})
     * @param artifact Maven artifact ID (e.g. {@code okhttp})
     * @param version resolved version string (e.g. {@code 4.12.0})
     */
    public LibraryInfo(String group, String artifact, String version) {
        this.group = Objects.requireNonNull(group, "group");
        this.artifact = Objects.requireNonNull(artifact, "artifact");
        this.version = version == null ? "" : version;
    }

    /**
     * Maven group ID.
     *
     * @return group ID
     */
    public String getGroup() {
        return group;
    }

    /**
     * Maven artifact ID.
     *
     * @return artifact ID
     */
    public String getArtifact() {
        return artifact;
    }

    /**
     * Resolved version string.
     *
     * @return version string (may be empty if unspecified)
     */
    public String getVersion() {
        return version;
    }

    /**
     * Returns {@code group:artifact} without version (the label format used on spans, requests, and databases).
     *
     * @return {@code group:artifact}
     */
    public String coordinate() {
        return group + ":" + artifact;
    }

    /**
     * Returns {@code group:artifact:version} (or {@code group:artifact} if version is empty).
     *
     * @return full coordinate string
     */
    public String coordinateWithVersion() {
        return version.isEmpty() ? coordinate() : coordinate() + ":" + version;
    }

    /**
     * Parses the leading numeric major version component (e.g. {@code 4} from {@code 4.12.0} or
     * {@code 3} from {@code 3.0.0-alpha01}), or returns {@code -1} if unparseable.
     *
     * @return major version integer, or {@code -1}
     */
    public int majorVersion() {
        if (version.isEmpty()) {
            return -1;
        }
        int end = 0;
        while (end < version.length() && Character.isDigit(version.charAt(end))) {
            end++;
        }
        if (end == 0) {
            return -1;
        }
        try {
            return Integer.parseInt(version.substring(0, end));
        } catch (NumberFormatException e) {
            return -1;
        }
    }

    /**
     * Parses the second numeric minor version component immediately following {@code <major>.} (e.g.
     * {@code 7} from {@code 2.7.7} or {@code 10} from {@code 2.10.0-alpha01}), or returns {@code -1} if
     * missing or unparseable.
     *
     * @return minor version integer, or {@code -1}
     */
    public int minorVersion() {
        if (version.isEmpty()) {
            return -1;
        }
        int majorEnd = 0;
        while (majorEnd < version.length() && Character.isDigit(version.charAt(majorEnd))) {
            majorEnd++;
        }
        if (majorEnd == 0 || majorEnd >= version.length() || version.charAt(majorEnd) != '.') {
            return -1;
        }
        int minorStart = majorEnd + 1;
        int minorEnd = minorStart;
        while (minorEnd < version.length() && Character.isDigit(version.charAt(minorEnd))) {
            minorEnd++;
        }
        if (minorEnd == minorStart) {
            return -1;
        }
        try {
            return Integer.parseInt(version.substring(minorStart, minorEnd));
        } catch (NumberFormatException e) {
            return -1;
        }
    }

    @Override
    public int compareTo(LibraryInfo other) {
        int c = this.group.compareTo(other.group);
        if (c != 0) {
            return c;
        }
        c = this.artifact.compareTo(other.artifact);
        if (c != 0) {
            return c;
        }
        return this.version.compareTo(other.version);
    }

    @Override
    public boolean equals(Object obj) {
        if (this == obj) {
            return true;
        }
        if (!(obj instanceof LibraryInfo other)) {
            return false;
        }
        return group.equals(other.group)
                && artifact.equals(other.artifact)
                && version.equals(other.version);
    }

    @Override
    public int hashCode() {
        return Objects.hash(group, artifact, version);
    }

    @Override
    public String toString() {
        return coordinateWithVersion();
    }
}
