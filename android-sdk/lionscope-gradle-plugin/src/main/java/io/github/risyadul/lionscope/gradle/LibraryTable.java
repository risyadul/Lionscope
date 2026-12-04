package io.github.risyadul.lionscope.gradle;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.TreeMap;

/**
 * Deterministic mapping from Java package prefixes to resolved external Maven libraries, plus the full
 * inventory of resolved external libraries (with versions) on a variant's runtime classpath.
 *
 * <p>Used both at build time (version-gated hooks, method label attribution, build report) and to generate
 * {@code io.github.risyadul.lionscope.internal.LionscopeLibraries} for zero-I/O runtime attribution in the
 * debug SDK.
 */
public final class LibraryTable {

    /** Generated runtime class simple name. */
    public static final String GENERATED_CLASS_SIMPLE_NAME = "LionscopeLibraries";

    /** Generated runtime class fully qualified name. */
    public static final String GENERATED_CLASS_NAME =
            LionscopePackages.INTERNAL_PACKAGE + "." + GENERATED_CLASS_SIMPLE_NAME;

    /** Maximum entries per generated helper method to stay well under the JVM 64 KiB bytecode limit. */
    private static final int GENERATED_CHUNK_SIZE = 250;

    private final Map<String, LibraryInfo> librariesByCoordinate;
    private final Map<String, String> packageToCoordinate;

    /**
     * Creates an immutable library table.
     *
     * @param librariesByCoordinate map of {@code group:artifact} to {@link LibraryInfo}
     * @param packageToCoordinate map of compressed package prefix to {@code group:artifact}
     */
    public LibraryTable(
            Map<String, LibraryInfo> librariesByCoordinate,
            Map<String, String> packageToCoordinate) {
        this.librariesByCoordinate =
                Collections.unmodifiableMap(new TreeMap<>(Objects.requireNonNull(librariesByCoordinate)));
        this.packageToCoordinate =
                Collections.unmodifiableMap(new TreeMap<>(Objects.requireNonNull(packageToCoordinate)));
    }

    /**
     * Returns an empty library table.
     *
     * @return empty table
     */
    public static LibraryTable empty() {
        return new LibraryTable(Collections.emptyMap(), Collections.emptyMap());
    }

    /**
     * Returns all resolved external libraries keyed by {@code group:artifact} in sorted order.
     *
     * @return immutable sorted map of coordinate to library metadata
     */
    public Map<String, LibraryInfo> getLibrariesByCoordinate() {
        return librariesByCoordinate;
    }

    /**
     * Returns the compressed package prefix → {@code group:artifact} table in sorted order.
     *
     * @return immutable sorted map of package prefix to coordinate
     */
    public Map<String, String> getPackageToCoordinate() {
        return packageToCoordinate;
    }

    /**
     * Looks up a resolved library by {@code group:artifact} coordinate.
     *
     * @param coordinate {@code group:artifact}
     * @return library info, or {@code null} if not present
     */
    public LibraryInfo findLibrary(String coordinate) {
        return librariesByCoordinate.get(coordinate);
    }

    /**
     * Looks up a resolved library matching {@code group} and either {@code baseArtifact},
     * {@code baseArtifact + "-android"}, or {@code baseArtifact + "-jvm"} (handling Kotlin Multiplatform
     * Android/JVM variant coordinates such as {@code androidx.room:room-runtime-android} or
     * {@code com.squareup.okhttp3:okhttp-jvm}).
     *
     * @param group Maven group ID
     * @param baseArtifact base Maven artifact ID without {@code -android}/{@code -jvm} suffix
     * @return matching library info, or {@code null} if absent
     */
    public LibraryInfo findLibraryByBaseArtifact(String group, String baseArtifact) {
        LibraryInfo exact = librariesByCoordinate.get(group + ":" + baseArtifact);
        if (exact != null) {
            return exact;
        }
        LibraryInfo android = librariesByCoordinate.get(group + ":" + baseArtifact + "-android");
        if (android != null) {
            return android;
        }
        return librariesByCoordinate.get(group + ":" + baseArtifact + "-jvm");
    }

    /**
     * Returns all resolved libraries whose Maven group matches {@code group}.
     *
     * @param group exact Maven group ID (e.g. {@code androidx.room3})
     * @return sorted list of matching libraries
     */
    public List<LibraryInfo> findByGroup(String group) {
        List<LibraryInfo> out = new ArrayList<>();
        for (LibraryInfo info : librariesByCoordinate.values()) {
            if (group.equals(info.getGroup())) {
                out.add(info);
            }
        }
        return out;
    }

    /**
     * Looks up the owning library for a fully qualified class name (dot or internal slash notation) using
     * longest package prefix matching.
     *
     * @param className fully qualified class name (e.g. {@code okhttp3.OkHttpClient} or
     *     {@code okhttp3/OkHttpClient})
     * @return owning {@link LibraryInfo}, or {@code null} if app-owned or unknown
     */
    public LibraryInfo lookupClass(String className) {
        if (className == null || className.isEmpty()) {
            return null;
        }
        String normalized = className.indexOf('/') >= 0 ? className.replace('/', '.') : className;
        int lastDot = normalized.lastIndexOf('.');
        if (lastDot <= 0) {
            return null;
        }
        return lookupPackage(normalized.substring(0, lastDot));
    }

    /**
     * Looks up the owning library for a dot-separated Java package name using longest prefix matching.
     *
     * @param packageName dot-separated package name (e.g. {@code okhttp3.internal.http})
     * @return owning {@link LibraryInfo}, or {@code null} if unattributed
     */
    public LibraryInfo lookupPackage(String packageName) {
        if (packageName == null || packageName.isEmpty()) {
            return null;
        }
        String candidate = packageName;
        while (true) {
            String coord = packageToCoordinate.get(candidate);
            if (coord != null) {
                return librariesByCoordinate.get(coord);
            }
            int lastDot = candidate.lastIndexOf('.');
            if (lastDot <= 0) {
                return null;
            }
            candidate = candidate.substring(0, lastDot);
        }
    }

    /**
     * Generates the Java source for {@code io.github.risyadul.lionscope.internal.LionscopeLibraries}.
     *
     * <p>The generated class touches no Android {@code Context}, performs no I/O, chunks its table
     * population so large classpaths never exceed the JVM 64 KiB method limit, and provides O(package depth)
     * longest-prefix lookup for both library coordinate and version.
     *
     * @return Java source code
     */
    public String generateJavaSource() {
        List<Map.Entry<String, String>> entries = new ArrayList<>(packageToCoordinate.entrySet());
        List<LibraryInfo> libraries = new ArrayList<>(librariesByCoordinate.values());

        StringBuilder sb = new StringBuilder();
        sb.append("// Generated by Lionscope Gradle plugin (lionscopeLibraries); do not edit.\n");
        sb.append("package ").append(LionscopePackages.INTERNAL_PACKAGE).append(";\n\n");
        sb.append("import java.util.Collections;\n");
        sb.append("import java.util.HashMap;\n");
        sb.append("import java.util.Map;\n\n");
        sb.append("/**\n");
        sb.append(" * Build-time package prefix to library coordinate and version table for runtime attribution.\n");
        sb.append(" */\n");
        sb.append("public final class ").append(GENERATED_CLASS_SIMPLE_NAME).append(" {\n\n");
        sb.append("    /** Number of compressed package prefixes in this table. */\n");
        sb.append("    public static final int PACKAGE_COUNT = ").append(entries.size()).append(";\n\n");
        sb.append("    /** Number of resolved external libraries in this table. */\n");
        sb.append("    public static final int LIBRARY_COUNT = ").append(libraries.size()).append(";\n\n");
        sb.append("    private static final Map<String, String> PACKAGE_TO_LIBRARY;\n");
        sb.append("    private static final Map<String, String> LIBRARY_TO_VERSION;\n\n");
        sb.append("    static {\n");
        sb.append("        HashMap<String, String> pkgMap = new HashMap<String, String>(")
                .append(Math.max(16, (int) (entries.size() / 0.75f) + 1))
                .append(");\n");
        int pkgChunks = chunkCount(entries.size());
        for (int c = 0; c < pkgChunks; c++) {
            sb.append("        initPackages").append(c).append("(pkgMap);\n");
        }
        sb.append("        PACKAGE_TO_LIBRARY = Collections.unmodifiableMap(pkgMap);\n\n");

        sb.append("        HashMap<String, String> verMap = new HashMap<String, String>(")
                .append(Math.max(16, (int) (libraries.size() / 0.75f) + 1))
                .append(");\n");
        int libChunks = chunkCount(libraries.size());
        for (int c = 0; c < libChunks; c++) {
            sb.append("        initVersions").append(c).append("(verMap);\n");
        }
        sb.append("        LIBRARY_TO_VERSION = Collections.unmodifiableMap(verMap);\n");
        sb.append("    }\n\n");

        sb.append("    private ").append(GENERATED_CLASS_SIMPLE_NAME).append("() {}\n\n");

        for (int c = 0; c < pkgChunks; c++) {
            int start = c * GENERATED_CHUNK_SIZE;
            int end = Math.min(entries.size(), start + GENERATED_CHUNK_SIZE);
            sb.append("    private static void initPackages").append(c).append("(Map<String, String> map) {\n");
            for (int i = start; i < end; i++) {
                Map.Entry<String, String> entry = entries.get(i);
                sb.append("        map.put(\"")
                        .append(escapeJava(entry.getKey()))
                        .append("\", \"")
                        .append(escapeJava(entry.getValue()))
                        .append("\");\n");
            }
            sb.append("    }\n\n");
        }

        for (int c = 0; c < libChunks; c++) {
            int start = c * GENERATED_CHUNK_SIZE;
            int end = Math.min(libraries.size(), start + GENERATED_CHUNK_SIZE);
            sb.append("    private static void initVersions").append(c).append("(Map<String, String> map) {\n");
            for (int i = start; i < end; i++) {
                LibraryInfo info = libraries.get(i);
                sb.append("        map.put(\"")
                        .append(escapeJava(info.coordinate()))
                        .append("\", \"")
                        .append(escapeJava(info.getVersion()))
                        .append("\");\n");
            }
            sb.append("    }\n\n");
        }

        sb.append("    /**\n");
        sb.append("     * Returns the {@code group:artifact} owning {@code className} (dot or slash notation), or\n");
        sb.append("     * {@code null} if the class does not belong to a known external library.\n");
        sb.append("     */\n");
        sb.append("    public static String libraryForClass(String className) {\n");
        sb.append("        if (className == null || className.isEmpty()) {\n");
        sb.append("            return null;\n");
        sb.append("        }\n");
        sb.append("        String normalized = className.indexOf('/') >= 0 ? className.replace('/', '.') : className;\n");
        sb.append("        int lastDot = normalized.lastIndexOf('.');\n");
        sb.append("        if (lastDot <= 0) {\n");
        sb.append("            return null;\n");
        sb.append("        }\n");
        sb.append("        return libraryForPackage(normalized.substring(0, lastDot));\n");
        sb.append("    }\n\n");

        sb.append("    /**\n");
        sb.append("     * Returns the {@code group:artifact} owning {@code packageName} using longest-prefix lookup,\n");
        sb.append("     * or {@code null} if unknown.\n");
        sb.append("     */\n");
        sb.append("    public static String libraryForPackage(String packageName) {\n");
        sb.append("        if (packageName == null || packageName.isEmpty()) {\n");
        sb.append("            return null;\n");
        sb.append("        }\n");
        sb.append("        String candidate = packageName;\n");
        sb.append("        while (true) {\n");
        sb.append("            String coord = PACKAGE_TO_LIBRARY.get(candidate);\n");
        sb.append("            if (coord != null) {\n");
        sb.append("                return coord;\n");
        sb.append("            }\n");
        sb.append("            int lastDot = candidate.lastIndexOf('.');\n");
        sb.append("            if (lastDot <= 0) {\n");
        sb.append("                return null;\n");
        sb.append("            }\n");
        sb.append("            candidate = candidate.substring(0, lastDot);\n");
        sb.append("        }\n");
        sb.append("    }\n\n");

        sb.append("    /**\n");
        sb.append("     * Returns the resolved version for the library owning {@code className}, or {@code null}.\n");
        sb.append("     */\n");
        sb.append("    public static String versionForClass(String className) {\n");
        sb.append("        String coord = libraryForClass(className);\n");
        sb.append("        return coord == null ? null : LIBRARY_TO_VERSION.get(coord);\n");
        sb.append("    }\n\n");

        sb.append("    /**\n");
        sb.append("     * Returns the resolved version for a {@code group:artifact} coordinate, or {@code null}.\n");
        sb.append("     */\n");
        sb.append("    public static String versionForCoordinate(String coordinate) {\n");
        sb.append("        return coordinate == null ? null : LIBRARY_TO_VERSION.get(coordinate);\n");
        sb.append("    }\n\n");

        sb.append("    /** Returns the unmodifiable compressed package prefix to coordinate map. */\n");
        sb.append("    public static Map<String, String> packages() {\n");
        sb.append("        return PACKAGE_TO_LIBRARY;\n");
        sb.append("    }\n\n");

        sb.append("    /** Returns the unmodifiable coordinate to version map. */\n");
        sb.append("    public static Map<String, String> versions() {\n");
        sb.append("        return LIBRARY_TO_VERSION;\n");
        sb.append("    }\n");
        sb.append("}\n");
        return sb.toString();
    }

    /**
     * Serializes this table to deterministic JSON at {@code target}.
     *
     * @param target output JSON path
     * @throws IOException if writing fails
     */
    public void writeJson(Path target) throws IOException {
        Path parent = target.getParent();
        if (parent != null) {
            Files.createDirectories(parent);
        }
        Files.writeString(target, toJson(), StandardCharsets.UTF_8);
    }

    /**
     * Serializes this table to deterministic JSON.
     *
     * @return JSON string
     */
    public String toJson() {
        StringBuilder sb = new StringBuilder();
        sb.append("{\n");
        sb.append("  \"schemaVersion\": 1,\n");
        sb.append("  \"libraries\": [\n");
        int i = 0;
        int totalLibs = librariesByCoordinate.size();
        for (LibraryInfo info : librariesByCoordinate.values()) {
            sb.append("    {\"group\": \"")
                    .append(escapeJson(info.getGroup()))
                    .append("\", \"artifact\": \"")
                    .append(escapeJson(info.getArtifact()))
                    .append("\", \"version\": \"")
                    .append(escapeJson(info.getVersion()))
                    .append("\"}");
            if (++i < totalLibs) {
                sb.append(',');
            }
            sb.append('\n');
        }
        sb.append("  ],\n");
        sb.append("  \"packages\": {\n");
        int j = 0;
        int totalPkgs = packageToCoordinate.size();
        for (Map.Entry<String, String> entry : packageToCoordinate.entrySet()) {
            sb.append("    \"")
                    .append(escapeJson(entry.getKey()))
                    .append("\": \"")
                    .append(escapeJson(entry.getValue()))
                    .append("\"");
            if (++j < totalPkgs) {
                sb.append(',');
            }
            sb.append('\n');
        }
        sb.append("  }\n");
        sb.append("}\n");
        return sb.toString();
    }

    /**
     * Reads a {@link LibraryTable} previously written by {@link #writeJson(Path)}.
     *
     * @param source JSON path
     * @return parsed library table
     * @throws IOException if reading or parsing fails
     */
    public static LibraryTable readJson(Path source) throws IOException {
        return fromJson(Files.readString(source, StandardCharsets.UTF_8));
    }

    /**
     * Parses a {@link LibraryTable} from JSON produced by {@link #toJson()}.
     *
     * @param json JSON string
     * @return parsed library table
     * @throws IOException if the JSON structure is invalid
     */
    public static LibraryTable fromJson(String json) throws IOException {
        JsonCursor cursor = new JsonCursor(json);
        Map<String, Object> root = cursor.parseObject();
        cursor.expectEnd();

        Map<String, LibraryInfo> libs = new LinkedHashMap<>();
        Object rawLibs = root.get("libraries");
        if (rawLibs instanceof List<?> list) {
            for (Object item : list) {
                if (!(item instanceof Map<?, ?> map)) {
                    throw new IOException("Expected object entry in libraries array");
                }
                String group = asString(map.get("group"), "group");
                String artifact = asString(map.get("artifact"), "artifact");
                String version = map.get("version") == null ? "" : asString(map.get("version"), "version");
                LibraryInfo info = new LibraryInfo(group, artifact, version);
                libs.put(info.coordinate(), info);
            }
        }

        Map<String, String> pkgs = new LinkedHashMap<>();
        Object rawPkgs = root.get("packages");
        if (rawPkgs instanceof Map<?, ?> map) {
            for (Map.Entry<?, ?> entry : map.entrySet()) {
                String prefix = asString(entry.getKey(), "package prefix");
                String coord = asString(entry.getValue(), "package coordinate");
                pkgs.put(prefix, coord);
            }
        }
        return new LibraryTable(libs, pkgs);
    }

    private static int chunkCount(int size) {
        return size == 0 ? 0 : (size + GENERATED_CHUNK_SIZE - 1) / GENERATED_CHUNK_SIZE;
    }

    private static String asString(Object value, String field) throws IOException {
        if (value instanceof String s) {
            return s;
        }
        throw new IOException("Expected string for " + field + ", found: " + value);
    }

    static String escapeJava(String input) {
        return escapeStringLiteral(input);
    }

    static String escapeJson(String input) {
        return escapeStringLiteral(input);
    }

    private static String escapeStringLiteral(String input) {
        StringBuilder sb = new StringBuilder(input.length());
        for (int i = 0; i < input.length(); i++) {
            char ch = input.charAt(i);
            switch (ch) {
                case '\\' -> sb.append("\\\\");
                case '"' -> sb.append("\\\"");
                case '\n' -> sb.append("\\n");
                case '\r' -> sb.append("\\r");
                case '\t' -> sb.append("\\t");
                case '\b' -> sb.append("\\b");
                case '\f' -> sb.append("\\f");
                default -> {
                    if (ch < 0x20) {
                        sb.append(String.format("\\u%04x", (int) ch));
                    } else {
                        sb.append(ch);
                    }
                }
            }
        }
        return sb.toString();
    }

    /** Minimal strict JSON parser avoiding external runtime dependencies in the Gradle plugin. */
    private static final class JsonCursor {
        private final String input;
        private int pos;

        JsonCursor(String input) {
            this.input = input;
        }

        Map<String, Object> parseObject() throws IOException {
            skipWhitespace();
            expect('{');
            Map<String, Object> map = new LinkedHashMap<>();
            skipWhitespace();
            if (peek() == '}') {
                pos++;
                return map;
            }
            while (true) {
                skipWhitespace();
                String key = parseString();
                skipWhitespace();
                expect(':');
                Object value = parseValue();
                map.put(key, value);
                skipWhitespace();
                char next = peek();
                if (next == ',') {
                    pos++;
                } else if (next == '}') {
                    pos++;
                    return map;
                } else {
                    throw error("Expected ',' or '}' in JSON object");
                }
            }
        }

        List<Object> parseArray() throws IOException {
            skipWhitespace();
            expect('[');
            List<Object> list = new ArrayList<>();
            skipWhitespace();
            if (peek() == ']') {
                pos++;
                return list;
            }
            while (true) {
                list.add(parseValue());
                skipWhitespace();
                char next = peek();
                if (next == ',') {
                    pos++;
                } else if (next == ']') {
                    pos++;
                    return list;
                } else {
                    throw error("Expected ',' or ']' in JSON array");
                }
            }
        }

        Object parseValue() throws IOException {
            skipWhitespace();
            char ch = peek();
            if (ch == '{') {
                return parseObject();
            }
            if (ch == '[') {
                return parseArray();
            }
            if (ch == '"') {
                return parseString();
            }
            if (ch == 't' && input.startsWith("true", pos)) {
                pos += 4;
                return Boolean.TRUE;
            }
            if (ch == 'f' && input.startsWith("false", pos)) {
                pos += 5;
                return Boolean.FALSE;
            }
            if (ch == 'n' && input.startsWith("null", pos)) {
                pos += 4;
                return null;
            }
            if (ch == '-' || Character.isDigit(ch)) {
                int start = pos;
                if (ch == '-') {
                    pos++;
                }
                while (pos < input.length() && Character.isDigit(input.charAt(pos))) {
                    pos++;
                }
                if (pos < input.length() && input.charAt(pos) == '.') {
                    pos++;
                    while (pos < input.length() && Character.isDigit(input.charAt(pos))) {
                        pos++;
                    }
                    return Double.parseDouble(input.substring(start, pos));
                }
                return Long.parseLong(input.substring(start, pos));
            }
            throw error("Unexpected token in JSON");
        }

        String parseString() throws IOException {
            skipWhitespace();
            expect('"');
            StringBuilder sb = new StringBuilder();
            while (pos < input.length()) {
                char ch = input.charAt(pos++);
                if (ch == '"') {
                    return sb.toString();
                }
                if (ch == '\\') {
                    if (pos >= input.length()) {
                        throw error("Unterminated escape sequence");
                    }
                    char esc = input.charAt(pos++);
                    switch (esc) {
                        case '"', '\\', '/' -> sb.append(esc);
                        case 'b' -> sb.append('\b');
                        case 'f' -> sb.append('\f');
                        case 'n' -> sb.append('\n');
                        case 'r' -> sb.append('\r');
                        case 't' -> sb.append('\t');
                        case 'u' -> {
                            if (pos + 4 > input.length()) {
                                throw error("Incomplete unicode escape");
                            }
                            sb.append((char) Integer.parseInt(input.substring(pos, pos + 4), 16));
                            pos += 4;
                        }
                        default -> throw error("Invalid escape sequence \\" + esc);
                    }
                } else {
                    sb.append(ch);
                }
            }
            throw error("Unterminated JSON string");
        }

        void expectEnd() throws IOException {
            skipWhitespace();
            if (pos != input.length()) {
                throw error("Trailing content after JSON root");
            }
        }

        private void skipWhitespace() {
            while (pos < input.length() && Character.isWhitespace(input.charAt(pos))) {
                pos++;
            }
        }

        private char peek() throws IOException {
            if (pos >= input.length()) {
                throw error("Unexpected end of JSON");
            }
            return input.charAt(pos);
        }

        private void expect(char expected) throws IOException {
            char actual = peek();
            if (actual != expected) {
                throw error("Expected '" + expected + "' but found '" + actual + "'");
            }
            pos++;
        }

        private IOException error(String message) {
            return new IOException(message + " at offset " + pos);
        }
    }
}
