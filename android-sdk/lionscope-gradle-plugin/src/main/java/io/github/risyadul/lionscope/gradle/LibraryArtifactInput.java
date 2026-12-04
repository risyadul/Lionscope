package io.github.risyadul.lionscope.gradle;

import java.io.File;
import java.io.Serializable;
import java.util.Collections;
import java.util.List;
import java.util.Objects;
import org.gradle.api.tasks.Classpath;
import org.gradle.api.tasks.Input;
import org.gradle.api.tasks.InputFiles;

/**
 * Configuration-cache and build-cache relocatable representation of one resolved external library artifact
 * for {@link LionscopeLibrariesTask}.
 *
 * <p>Uses {@link Classpath} normalization on the artifact file so build-cache keys depend on class content
 * rather than absolute paths or ZIP timestamps.
 */
public final class LibraryArtifactInput implements Serializable, Comparable<LibraryArtifactInput> {

    private static final long serialVersionUID = 1L;

    /** Maven group ID. */
    private final String group;
    /** Maven artifact ID. */
    private final String artifact;
    /** Resolved version string. */
    private final String version;
    /** Resolved classes JAR or directory. */
    private final List<File> files;

    /**
     * Creates a library artifact input entry.
     *
     * @param group Maven group ID
     * @param artifact Maven artifact ID
     * @param version Maven version
     * @param file resolved classes JAR or directory
     */
    public LibraryArtifactInput(String group, String artifact, String version, File file) {
        this.group = Objects.requireNonNull(group, "group");
        this.artifact = Objects.requireNonNull(artifact, "artifact");
        this.version = version == null ? "" : version;
        this.files = Collections.singletonList(Objects.requireNonNull(file, "file"));
    }

    /**
     * Maven group ID.
     *
     * @return group ID
     */
    @Input
    public String getGroup() {
        return group;
    }

    /**
     * Maven artifact ID.
     *
     * @return artifact ID
     */
    @Input
    public String getArtifact() {
        return artifact;
    }

    /**
     * Resolved version string.
     *
     * @return version string
     */
    @Input
    public String getVersion() {
        return version;
    }

    /**
     * Resolved artifact classes file (JAR or directory) with classpath normalization for build-cache hits.
     *
     * @return single-element list containing the artifact file
     */
    @InputFiles
    @Classpath
    public List<File> getFiles() {
        return files;
    }

    @Override
    public int compareTo(LibraryArtifactInput other) {
        int c = this.group.compareTo(other.group);
        if (c != 0) {
            return c;
        }
        c = this.artifact.compareTo(other.artifact);
        if (c != 0) {
            return c;
        }
        c = this.version.compareTo(other.version);
        if (c != 0) {
            return c;
        }
        String thisName = this.files.isEmpty() ? "" : this.files.get(0).getName();
        String otherName = other.files.isEmpty() ? "" : other.files.get(0).getName();
        return thisName.compareTo(otherName);
    }
}
