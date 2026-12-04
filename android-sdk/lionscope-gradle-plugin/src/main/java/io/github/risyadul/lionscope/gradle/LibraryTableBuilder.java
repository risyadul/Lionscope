package io.github.risyadul.lionscope.gradle;

import java.io.File;
import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Collection;
import java.util.Enumeration;
import java.util.HashMap;
import java.util.Map;
import java.util.TreeMap;
import java.util.stream.Stream;
import java.util.zip.ZipEntry;
import java.util.zip.ZipFile;

/**
 * Builds a deterministic, prefix-compressed {@link LibraryTable} by scanning the {@code .class} entries of
 * resolved external classpath artifacts (JARs or class directories).
 *
 * <p>Split packages (two libraries declaring classes in the exact same package) are resolved deterministically
 * by highest class count in that package, breaking ties lexicographically by {@code group:artifact}.
 * Ancestor prefix compression omits any package {@code p} whose nearest ancestor package in the map belongs
 * to the same library, keeping the generated table compact while preserving exact attribution for every
 * package.
 */
final class LibraryTableBuilder {

    private LibraryTableBuilder() {}

    /**
     * Builds a {@link LibraryTable} from resolved external artifacts.
     *
     * @param artifacts resolved external library artifacts
     * @return immutable, deterministic library table
     * @throws IOException if an artifact cannot be read
     */
    static LibraryTable build(Collection<LibraryArtifactInput> artifacts) throws IOException {
        Map<String, LibraryInfo> librariesByCoord = new TreeMap<>();
        // package -> (coordinate -> classCount)
        Map<String, Map<String, Integer>> packageCounts = new HashMap<>();

        for (LibraryArtifactInput artifact : artifacts) {
            if (LionscopeGradlePlugin.SDK_GROUP.equals(artifact.getGroup())) {
                // Exclude Lionscope's own SDK artifacts from third-party library attribution.
                continue;
            }
            LibraryInfo info = new LibraryInfo(artifact.getGroup(), artifact.getArtifact(), artifact.getVersion());
            String coord = info.coordinate();
            librariesByCoord.putIfAbsent(coord, info);

            for (File file : artifact.getFiles()) {
                if (file == null || !file.exists()) {
                    continue;
                }
                if (file.isDirectory()) {
                    scanDirectory(file.toPath(), coord, packageCounts);
                } else if (file.isFile()) {
                    scanJar(file, coord, packageCounts);
                }
            }
        }

        // Resolve winning library per exact package deterministically.
        Map<String, String> exactPackageOwner = new TreeMap<>();
        for (Map.Entry<String, Map<String, Integer>> entry : packageCounts.entrySet()) {
            String pkg = entry.getKey();
            String winner = null;
            int bestCount = -1;
            for (Map.Entry<String, Integer> candidate : entry.getValue().entrySet()) {
                String coord = candidate.getKey();
                int count = candidate.getValue();
                if (count > bestCount || (count == bestCount && (winner == null || coord.compareTo(winner) < 0))) {
                    winner = coord;
                    bestCount = count;
                }
            }
            if (winner != null) {
                exactPackageOwner.put(pkg, winner);
            }
        }

        // Exact ancestor prefix compression: omit package p iff its nearest ancestor in exactPackageOwner
        // has the same owning library.
        Map<String, String> compressed = new TreeMap<>();
        for (Map.Entry<String, String> entry : exactPackageOwner.entrySet()) {
            String pkg = entry.getKey();
            String owner = entry.getValue();
            String ancestorOwner = findNearestAncestorOwner(pkg, exactPackageOwner);
            if (!owner.equals(ancestorOwner)) {
                compressed.put(pkg, owner);
            }
        }

        return new LibraryTable(librariesByCoord, compressed);
    }

    private static String findNearestAncestorOwner(String pkg, Map<String, String> exactOwners) {
        String candidate = pkg;
        while (true) {
            int lastDot = candidate.lastIndexOf('.');
            if (lastDot <= 0) {
                return null;
            }
            candidate = candidate.substring(0, lastDot);
            String owner = exactOwners.get(candidate);
            if (owner != null) {
                return owner;
            }
        }
    }

    private static void scanJar(File jarFile, String coord, Map<String, Map<String, Integer>> packageCounts)
            throws IOException {
        try (ZipFile zip = new ZipFile(jarFile)) {
            Enumeration<? extends ZipEntry> entries = zip.entries();
            while (entries.hasMoreElements()) {
                ZipEntry entry = entries.nextElement();
                if (!entry.isDirectory()) {
                    recordClassEntry(entry.getName(), coord, packageCounts);
                }
            }
        }
    }

    private static void scanDirectory(Path dir, String coord, Map<String, Map<String, Integer>> packageCounts)
            throws IOException {
        try (Stream<Path> walk = Files.walk(dir)) {
            walk.filter(Files::isRegularFile).forEach(path -> {
                String rel = dir.relativize(path).toString().replace('\\', '/');
                recordClassEntry(rel, coord, packageCounts);
            });
        }
    }

    private static void recordClassEntry(
            String entryName, String coord, Map<String, Map<String, Integer>> packageCounts) {
        if (!entryName.endsWith(".class")) {
            return;
        }
        if (entryName.startsWith("META-INF/")) {
            return;
        }
        int lastSlash = entryName.lastIndexOf('/');
        if (lastSlash <= 0) {
            // Default package or module-info.class.
            return;
        }
        String simpleFile = entryName.substring(lastSlash + 1);
        if ("module-info.class".equals(simpleFile) || "package-info.class".equals(simpleFile)) {
            return;
        }
        String pkg = entryName.substring(0, lastSlash).replace('/', '.');
        if (LionscopePackages.isOwnSdkPackagePrefix(pkg)) {
            return;
        }
        packageCounts
                .computeIfAbsent(pkg, ignored -> new HashMap<>())
                .merge(coord, 1, Integer::sum);
    }
}
