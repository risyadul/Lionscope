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
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.TreeSet;

/**
 * Deterministic, cache-safe build-time id → label table for probed methods.
 *
 * <p>Stored as a sorted UTF-8 TSV file ({@code id\tlabel\tlibrary}) prefixed by {@link #HEADER}. Duplicate
 * {@code (id, label)} pairs are deduplicated; distinct labels that hash to the same 32-bit id are both
 * retained in deterministic sorted order and counted via {@link #getCollisionCount()}.
 */
public final class MethodLabelTable {

    /** First line written to every method-labels TSV file. */
    public static final String HEADER = "# lionscope-method-labels v1";

    /**
     * Relative path of the method-label asset packaged into instrumented debug APKs (DEFLATE-compressed by
     * AGP's {@code compressDebugAssets}; {@code .gz} is avoided because AGP's {@code AssetMerger} strips
     * {@code .gz} extensions and gunzips them).
     */
    public static final String PACKAGED_ASSET_RELATIVE_PATH = "lionscope/method-labels.tsv";

    private final List<MethodLabelEntry> entries;
    private final Map<Integer, List<MethodLabelEntry>> byId;
    private final int collisionCount;

    /**
     * Creates an immutable, deterministically sorted table from the given entries.
     *
     * @param rawEntries collected method label entries
     */
    public MethodLabelTable(Collection<MethodLabelEntry> rawEntries) {
        TreeSet<MethodLabelEntry> sorted = new TreeSet<>(rawEntries);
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
     * Writes this table in deterministic TSV format to {@code target}.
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
            writeTsvLines(writer);
        }
    }

    private void writeTsvLines(BufferedWriter writer) throws IOException {
        writer.write(HEADER);
        writer.write('\n');
        for (MethodLabelEntry entry : entries) {
            writer.write(Integer.toString(entry.getId()));
            writer.write('\t');
            writer.write(sanitizeField(entry.getLabel()));
            writer.write('\t');
            writer.write(sanitizeField(entry.getLibrary()));
            writer.write('\n');
        }
    }

    /**
     * Reads a {@link MethodLabelTable} from a TSV file written by {@link #writeTsv(Path)}.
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
        List<MethodLabelEntry> parsed = new ArrayList<>();
        String line;
        int lineNumber = 0;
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
            int id;
            try {
                id = Integer.parseInt(line.substring(0, firstTab));
            } catch (NumberFormatException e) {
                throw new IOException("Invalid method id at line " + lineNumber + ": " + line, e);
            }
            String label = secondTab < 0
                    ? line.substring(firstTab + 1)
                    : line.substring(firstTab + 1, secondTab);
            String library = secondTab < 0 ? "" : line.substring(secondTab + 1);
            parsed.add(new MethodLabelEntry(id, label, library));
        }
        return new MethodLabelTable(parsed);
    }

    private static String sanitizeField(String value) {
        if (value == null || value.isEmpty()) {
            return "";
        }
        return value.replace('\t', ' ').replace('\n', ' ').replace('\r', ' ');
    }
}
