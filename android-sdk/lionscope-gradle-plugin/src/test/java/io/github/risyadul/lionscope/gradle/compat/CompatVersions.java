package io.github.risyadul.lionscope.gradle.compat;

import java.io.IOException;
import java.io.InputStream;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Properties;

/**
 * Loads pinned third-party plugin and SDK versions from {@code android-sdk/gradle/compat-versions.properties}
 * so TestKit and {@code :sample} compatibility builds stay in sync.
 */
public final class CompatVersions {

    private static final String VERSIONS_PROP = "lionscope.compatVersionsFile";

    private final Properties props;

    private CompatVersions(Properties props) {
        this.props = props;
    }

    public static CompatVersions load() {
        Path path = resolveFile();
        Properties p = new Properties();
        try (InputStream in = Files.newInputStream(path)) {
            p.load(in);
        } catch (IOException e) {
            throw new IllegalStateException("Failed to load compat versions from " + path, e);
        }
        return new CompatVersions(p);
    }

    private static Path resolveFile() {
        String configured = System.getProperty(VERSIONS_PROP, "");
        if (!configured.isEmpty()) {
            return Path.of(configured);
        }
        Path candidate = Path.of("../gradle/compat-versions.properties");
        if (Files.isRegularFile(candidate)) {
            return candidate;
        }
        candidate = Path.of("gradle/compat-versions.properties");
        if (Files.isRegularFile(candidate)) {
            return candidate;
        }
        throw new IllegalStateException(
                "Could not locate gradle/compat-versions.properties; set -D" + VERSIONS_PROP);
    }

    public String get(String key) {
        String value = props.getProperty(key);
        if (value == null || value.trim().isEmpty()) {
            throw new IllegalStateException("Missing property '" + key + "' in compat-versions.properties");
        }
        return value.trim();
    }

    public String agp() {
        return get("agp");
    }

    public String gradle() {
        return get("gradle");
    }

    public String kotlin() {
        return get("kotlin");
    }

    public String kotlinStdlibApp() {
        return get("kotlinStdlibApp");
    }

    public String ksp() {
        return get("ksp");
    }

    public String appcompat() {
        return get("appcompat");
    }

    public String fragment() {
        return get("fragment");
    }

    public String okhttp() {
        return get("okhttp");
    }

    public String sqlite() {
        return get("sqlite");
    }

    public String googleServices() {
        return get("googleServices");
    }

    public String firebasePerfPlugin() {
        return get("firebasePerfPlugin");
    }

    public String firebaseBom() {
        return get("firebaseBom");
    }

    public String sentryPlugin() {
        return get("sentryPlugin");
    }

    public String sentrySdk() {
        return get("sentrySdk");
    }

    public String hilt() {
        return get("hilt");
    }

    public String kotlinxSerializationJson() {
        return get("kotlinxSerializationJson");
    }

    public String jacocoTool() {
        return get("jacocoTool");
    }

    public String newRelic() {
        return get("newRelic");
    }
}
