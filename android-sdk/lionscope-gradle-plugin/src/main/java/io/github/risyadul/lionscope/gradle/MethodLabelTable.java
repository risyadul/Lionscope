package io.github.risyadul.lionscope.gradle;

import java.io.BufferedReader;
import java.io.BufferedWriter;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.Collection;
import java.util.Collections;
import java.util.Comparator;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.TreeSet;

/**
 * Deterministic, cache-safe build-time id → label table for probed methods.
 *
 * <p>Stored as a compact UTF-8 TSV file prefixed by {@link #HEADER} ({@code v2}) with interned library
 * ({@code L}), package ({@code P}), and class ({@code C}) tables plus priority-ordered method rows
 * ({@code M\tid\tclassIdx\tmember[\tc]}). Parameter descriptors are omitted whenever a method name is not
 * overloaded among probed methods in its class, and preserved whenever two or more entries share the same
 * {@code owner.methodName}.
 *
 * <p>Rows are written in retention priority order — app methods first, then precise-probed library methods,
 * then coarse-probed library methods — so any downstream cap drops coarse library methods first rather than
 * truncating by 32-bit id order. Legacy {@link #HEADER_V1} files remain readable for backwards compatibility.
 */
public final class MethodLabelTable {

    /** Legacy v1 header line (still accepted by {@link #readTsv(Path)}). */
    public static final String HEADER_V1 = "# lionscope-method-labels v1";

    /** First line written to every compact v2 method-labels TSV file. */
    public static final String HEADER = "# lionscope-method-labels v2";

    /**
     * Relative path of the method-label asset packaged into instrumented debug APKs (DEFLATE-compressed by
     * AGP's {@code compressDebugAssets}; {@code .gz} is avoided because AGP's {@code AssetMerger} strips
     * {@code .gz} extensions and gunzips them).
     */
    public static final String PACKAGED_ASSET_RELATIVE_PATH = "lionscope/method-labels.tsv";

    private static final Comparator<MethodLabelEntry> WRITE_PRIORITY_ORDER =
            Comparator.comparingInt(MethodLabelEntry::getPriority)
                    .thenComparingInt(MethodLabelEntry::getId)
                    .thenComparing(MethodLabelEntry::getLabel)
                    .thenComparing(MethodLabelEntry::getLibrary);

    private final List<MethodLabelEntry> entries;
    private final Map<Integer, List<MethodLabelEntry>> byId;
    private final int collisionCount;

    /**
     * Creates an immutable, deterministically sorted table from the given entries, compacting parameter
     * descriptors on methods whose name is not overloaded among probed methods in their class.
     *
     * @param rawEntries collected method label entries
     */
    public MethodLabelTable(Collection<MethodLabelEntry> rawEntries) {
        // Deduplicate exact (id, label, library) tuples first, preferring precise over coarse if both appear.
        Map<DedupeKey, MethodLabelEntry> deduped = new HashMap<>(Math.max(16, rawEntries.size()));
        for (MethodLabelEntry entry : rawEntries) {
            DedupeKey key = new DedupeKey(entry.getId(), entry.getLabel(), entry.getLibrary());
            MethodLabelEntry existing = deduped.get(key);
            if (existing == null || (existing.isCoarse() && !entry.isCoarse())) {
                deduped.put(key, entry);
            }
        }

        // Count distinct entries per owner.methodName prefix to detect overloads within each class.
        Map<String, Integer> prefixCounts = new HashMap<>(Math.max(16, deduped.size()));
        for (MethodLabelEntry entry : deduped.values()) {
            String prefix = stripDescriptor(entry.getLabel());
            prefixCounts.merge(prefix, 1, Integer::sum);
        }

        TreeSet<MethodLabelEntry> sorted = new TreeSet<>();
        for (MethodLabelEntry entry : deduped.values()) {
            String rawLabel = entry.getLabel();
            String prefix = stripDescriptor(rawLabel);
            String finalLabel = prefixCounts.getOrDefault(prefix, 0) > 1 ? rawLabel : prefix;
            sorted.add(new MethodLabelEntry(entry.getId(), finalLabel, entry.getLibrary(), entry.isCoarse()));
        }

        List<MethodLabelEntry> list = new ArrayList<>(sorted);
        Map<Integer, List<MethodLabelEntry>> index = new LinkedHashMap<>();
        for (MethodLabelEntry entry : list) {
            index.computeIfAbsent(entry.getId(), ignored -> new ArrayList<>()).add(entry);
        }
        int collisions = 0;
        Map<Integer, List<MethodLabelEntry>> frozenIndex = new LinkedHashMap<>(index.size());
        for (Map.Entry<Integer, List<MethodLabelEntry>> e : index.entrySet()) {
            List<MethodLabelEntry> bucket = Collections.unmodifiableList(e.getValue());
            frozenIndex.put(e.getKey(), bucket);
            if (bucket.size() > 1) {
                collisions += bucket.size() - 1;
            }
        }
        this.entries = Collections.unmodifiableList(list);
        this.byId = Collections.unmodifiableMap(frozenIndex);
        this.collisionCount = collisions;
    }

    /**
     * Returns an empty method label table.
     *
     * @return empty table
     */
    public static MethodLabelTable empty() {
        return new MethodLabelTable(Collections.emptyList());
    }

    /**
     * Returns all entries in deterministic {@code (id, label)} order.
     *
     * @return unmodifiable list of entries
     */
    public List<MethodLabelEntry> getEntries() {
        return entries;
    }

    /**
     * Returns all entries sharing the given 32-bit method id (usually 0 or 1; more on a hash collision).
     *
     * @param id 32-bit method id
     * @return unmodifiable list of matching entries
     */
    public List<MethodLabelEntry> lookup(int id) {
        return byId.getOrDefault(id, Collections.emptyList());
    }

    /**
     * Returns the number of extra entries sharing a 32-bit method id with another distinct method.
     *
     * @return collision count
     */
    public int getCollisionCount() {
        return collisionCount;
    }

    /**
     * Writes this table in deterministic compact v2 TSV format to {@code target}.
     *
     * @param target output path
     * @throws IOException if writing fails
     */
    public void writeTsv(Path target) throws IOException {
        Path parent = target.getParent();
        if (parent != null) {
            Files.createDirectories(parent);
        }
        try (BufferedWriter writer = Files.newBufferedWriter(target, StandardCharsets.UTF_8)) {
            writeV2TsvLines(writer);
        }
    }

    private void writeV2TsvLines(BufferedWriter writer) throws IOException {
        writer.write(HEADER);
        writer.write('\n');
        if (entries.isEmpty()) {
            return;
        }

        TreeSet<String> sortedLibs = new TreeSet<>();
        TreeSet<String> sortedPackages = new TreeSet<>();
        TreeSet<ClassKey> sortedClasses = new TreeSet<>();

        List<MethodLabelEntry> ordered = new ArrayList<>(entries);
        ordered.sort(WRITE_PRIORITY_ORDER);

        List<SplitLabel> splits = new ArrayList<>(ordered.size());
        for (MethodLabelEntry entry : ordered) {
            String lib = sanitizeField(entry.getLibrary());
            if (!lib.isEmpty()) {
                sortedLibs.add(lib);
            }
            SplitLabel split = splitLabel(sanitizeField(entry.getLabel()));
            if (!split.pkg.isEmpty()) {
                sortedPackages.add(split.pkg);
            }
            sortedClasses.add(new ClassKey(split.pkg, split.simpleClass, lib));
            splits.add(split);
        }

        Map<String, Integer> libIndex = new HashMap<>(sortedLibs.size() * 2 + 1);
        int nextLibIdx = 1;
        for (String lib : sortedLibs) {
            libIndex.put(lib, nextLibIdx++);
            writer.write("L\t");
            writer.write(lib);
            writer.write('\n');
        }

        Map<String, Integer> pkgIndex = new HashMap<>(sortedPackages.size() * 2 + 1);
        int nextPkgIdx = 1;
        for (String pkg : sortedPackages) {
            pkgIndex.put(pkg, nextPkgIdx++);
            writer.write("P\t");
            writer.write(pkg);
            writer.write('\n');
        }

        Map<ClassKey, Integer> classIndex = new HashMap<>(sortedClasses.size() * 2 + 1);
        int nextClassIdx = 0;
        for (ClassKey cls : sortedClasses) {
            classIndex.put(cls, nextClassIdx++);
            int pIdx = cls.pkg.isEmpty() ? 0 : pkgIndex.get(cls.pkg);
            int lIdx = cls.library.isEmpty() ? 0 : libIndex.get(cls.library);
            writer.write("C\t");
            writer.write(Integer.toString(pIdx));
            writer.write('\t');
            writer.write(cls.simpleClass);
            writer.write('\t');
            writer.write(Integer.toString(lIdx));
            writer.write('\n');
        }

        for (int i = 0; i < ordered.size(); i++) {
            MethodLabelEntry entry = ordered.get(i);
            SplitLabel split = splits.get(i);
            String lib = sanitizeField(entry.getLibrary());
            int cIdx = classIndex.get(new ClassKey(split.pkg, split.simpleClass, lib));
            writer.write("M\t");
            writer.write(Integer.toString(entry.getId()));
            writer.write('\t');
            writer.write(Integer.toString(cIdx));
            writer.write('\t');
            writer.write(split.member);
            if (entry.isCoarse()) {
                writer.write("\tc");
            }
            writer.write('\n');
        }
    }

    /**
     * Reads a {@link MethodLabelTable} from a v2 or legacy v1 TSV file written by {@link #writeTsv(Path)}.
     *
     * @param source input TSV path
     * @return parsed table
     * @throws IOException if reading or parsing fails
     */
    public static MethodLabelTable readTsv(Path source) throws IOException {
        try (BufferedReader reader = Files.newBufferedReader(source, StandardCharsets.UTF_8)) {
            return readTsv(reader);
        }
    }

    private static MethodLabelTable readTsv(BufferedReader reader) throws IOException {
        String header = null;
        String line;
        int lineNumber = 0;
        while ((line = reader.readLine()) != null) {
            lineNumber++;
            if (line.isEmpty()) {
                continue;
            }
            header = line;
            break;
        }
        if (header == null) {
            throw new IOException("Empty method-labels TSV file");
        }
        if (HEADER.equals(header)) {
            return readV2Tsv(reader, lineNumber);
        }
        if (HEADER_V1.equals(header)) {
            return readV1Tsv(reader, lineNumber);
        }
        throw new IOException("Unexpected method-labels header at line " + lineNumber + ": " + header);
    }

    private static MethodLabelTable readV1Tsv(BufferedReader reader, int startLineNumber) throws IOException {
        List<MethodLabelEntry> parsed = new ArrayList<>();
        String line;
        int lineNumber = startLineNumber;
        while ((line = reader.readLine()) != null) {
            lineNumber++;
            if (line.isEmpty() || line.startsWith("#")) {
                continue;
            }
            int firstTab = line.indexOf('\t');
            if (firstTab <= 0) {
                throw new IOException("Malformed method label row at line " + lineNumber + ": " + line);
            }
            int secondTab = line.indexOf('\t', firstTab + 1);
            int id = parseIntStrict(line.substring(0, firstTab), lineNumber, line);
            String label = secondTab < 0
                    ? line.substring(firstTab + 1)
                    : line.substring(firstTab + 1, secondTab);
            String library = secondTab < 0 ? "" : line.substring(secondTab + 1);
            parsed.add(new MethodLabelEntry(id, label, library));
        }
        return new MethodLabelTable(parsed);
    }

    private static MethodLabelTable readV2Tsv(BufferedReader reader, int startLineNumber) throws IOException {
        List<String> libs = new ArrayList<>();
        libs.add(""); // index 0 = app / unattributed
        List<String> pkgs = new ArrayList<>();
        pkgs.add(""); // index 0 = default package
        List<ClassRecord> classes = new ArrayList<>();
        List<MethodLabelEntry> parsed = new ArrayList<>();

        String line;
        int lineNumber = startLineNumber;
        while ((line = reader.readLine()) != null) {
            lineNumber++;
            if (line.isEmpty() || line.charAt(0) == '#') {
                continue;
            }
            if (line.length() < 2 || line.charAt(1) != '\t') {
                throw new IOException("Malformed v2 record at line " + lineNumber + ": " + line);
            }
            char tag = line.charAt(0);
            switch (tag) {
                case 'L' -> libs.add(line.substring(2));
                case 'P' -> pkgs.add(line.substring(2));
                case 'C' -> {
                    int tab2 = line.indexOf('\t', 2);
                    if (tab2 < 0) {
                        throw new IOException("Malformed C record at line " + lineNumber + ": " + line);
                    }
                    int tab3 = line.indexOf('\t', tab2 + 1);
                    if (tab3 < 0) {
                        throw new IOException("Malformed C record at line " + lineNumber + ": " + line);
                    }
                    int pkgIdx = parseIntStrict(line.substring(2, tab2), lineNumber, line);
                    if (pkgIdx < 0 || pkgIdx >= pkgs.size()) {
                        throw new IOException("Invalid package index " + pkgIdx + " at line " + lineNumber);
                    }
                    String simpleClass = line.substring(tab2 + 1, tab3);
                    int libIdx = parseIntStrict(line.substring(tab3 + 1), lineNumber, line);
                    if (libIdx < 0 || libIdx >= libs.size()) {
                        throw new IOException("Invalid library index " + libIdx + " at line " + lineNumber);
                    }
                    String pkg = pkgs.get(pkgIdx);
                    String owner = pkg.isEmpty() ? simpleClass : (simpleClass.isEmpty() ? pkg : pkg + "." + simpleClass);
                    classes.add(new ClassRecord(owner, libs.get(libIdx)));
                }
                case 'M' -> {
                    int tab2 = line.indexOf('\t', 2);
                    if (tab2 < 0) {
                        throw new IOException("Malformed M record at line " + lineNumber + ": " + line);
                    }
                    int tab3 = line.indexOf('\t', tab2 + 1);
                    if (tab3 < 0) {
                        throw new IOException("Malformed M record at line " + lineNumber + ": " + line);
                    }
                    int id = parseIntStrict(line.substring(2, tab2), lineNumber, line);
                    int classIdx = parseIntStrict(line.substring(tab2 + 1, tab3), lineNumber, line);
                    if (classIdx < 0 || classIdx >= classes.size()) {
                        throw new IOException("Invalid class index " + classIdx + " at line " + lineNumber);
                    }
                    int tab4 = line.indexOf('\t', tab3 + 1);
                    String member = tab4 < 0 ? line.substring(tab3 + 1) : line.substring(tab3 + 1, tab4);
                    if (member.isEmpty()) {
                        throw new IOException("Empty member name at line " + lineNumber);
                    }
                    boolean coarse = false;
                    if (tab4 >= 0) {
                        String flag = line.substring(tab4 + 1);
                        if ("c".equals(flag)) {
                            coarse = true;
                        } else if (!flag.isEmpty() && !"p".equals(flag)) {
                            throw new IOException("Unknown M flag '" + flag + "' at line " + lineNumber);
                        }
                    }
                    ClassRecord cls = classes.get(classIdx);
                    String fullLabel = cls.owner.isEmpty() ? member : (cls.owner + "." + member);
                    parsed.add(new MethodLabelEntry(id, fullLabel, cls.library, coarse));
                }
                default -> throw new IOException("Unknown v2 record tag '" + tag + "' at line " + lineNumber);
            }
        }
        return new MethodLabelTable(parsed);
    }

    private static int parseIntStrict(String raw, int lineNumber, String line) throws IOException {
        try {
            return Integer.parseInt(raw);
        } catch (NumberFormatException e) {
            throw new IOException("Invalid integer at line " + lineNumber + ": " + line, e);
        }
    }

    private static String stripDescriptor(String label) {
        int paren = label.indexOf('(');
        return paren > 0 ? label.substring(0, paren) : label;
    }

    private static SplitLabel splitLabel(String label) {
        int paren = label.indexOf('(');
        String beforeParen = paren >= 0 ? label.substring(0, paren) : label;
        int methodDot = beforeParen.lastIndexOf('.');
        if (methodDot < 0) {
            return new SplitLabel("", "", label);
        }
        String owner = beforeParen.substring(0, methodDot);
        String member = label.substring(methodDot + 1);
        int pkgDot = owner.lastIndexOf('.');
        if (pkgDot < 0) {
            return new SplitLabel("", owner, member);
        }
        return new SplitLabel(owner.substring(0, pkgDot), owner.substring(pkgDot + 1), member);
    }

    private static String sanitizeField(String value) {
        if (value == null || value.isEmpty()) {
            return "";
        }
        return value.replace('\t', ' ').replace('\n', ' ').replace('\r', ' ');
    }

    private record DedupeKey(int id, String label, String library) {}

    private record SplitLabel(String pkg, String simpleClass, String member) {}

    private record ClassRecord(String owner, String library) {}

    private record ClassKey(String pkg, String simpleClass, String library) implements Comparable<ClassKey> {
        @Override
        public int compareTo(ClassKey other) {
            int c = this.pkg.compareTo(other.pkg);
            if (c != 0) {
                return c;
            }
            c = this.simpleClass.compareTo(other.simpleClass);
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
            if (!(obj instanceof ClassKey other)) {
                return false;
            }
            return Objects.equals(pkg, other.pkg)
                    && Objects.equals(simpleClass, other.simpleClass)
                    && Objects.equals(library, other.library);
        }
    }
}
