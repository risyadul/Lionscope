package io.github.risyadul.lionscope.gradle;

import io.github.risyadul.lionscope.gradle.probes.ProbeMethodAdapter;
import java.io.File;
import java.io.IOException;
import java.io.InputStream;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.Collection;
import java.util.Enumeration;
import java.util.List;
import java.util.stream.Stream;
import java.util.zip.ZipEntry;
import java.util.zip.ZipFile;
import org.objectweb.asm.ClassReader;
import org.objectweb.asm.ClassVisitor;
import org.objectweb.asm.MethodVisitor;
import org.objectweb.asm.Opcodes;

/**
 * Pure, cache-safe classpath/classes scanner that builds a complete {@link MethodLabelTable} directly from
 * compiled class JARs and directories without relying on ASM transform visitor side effects.
 */
public final class MethodLabelCollector {

    private MethodLabelCollector() {}

    /**
     * Scans all {@code .class} files in the given JARs and class directories and produces a sorted
     * {@link MethodLabelTable}.
     *
     * @param jars class JAR files (e.g. from {@code ScopedArtifact.CLASSES})
     * @param directories class output directories (e.g. from {@code ScopedArtifact.CLASSES})
     * @param libraryTable resolved package → library table for attributing each class
     * @param filter class and method filter (Lionscope's own SDK classes are always excluded)
     * @return deterministic, complete method label table
     * @throws IOException if any class container cannot be read
     */
    public static MethodLabelTable collect(
            Collection<File> jars,
            Collection<File> directories,
            LibraryTable libraryTable,
            MethodLabelFilter filter)
            throws IOException {
        LibraryTable effectiveLibs = libraryTable == null ? LibraryTable.empty() : libraryTable;
        MethodLabelFilter effectiveFilter = filter == null ? MethodLabelFilter.ALL_CONCRETE : filter;
        List<MethodLabelEntry> entries = new ArrayList<>();

        for (File jar : jars) {
            if (jar != null && jar.isFile()) {
                scanJar(jar, effectiveLibs, effectiveFilter, false, entries);
            }
        }
        for (File dir : directories) {
            if (dir != null && dir.isDirectory()) {
                scanDirectory(dir.toPath(), effectiveLibs, effectiveFilter, false, entries);
            }
        }
        return new MethodLabelTable(entries);
    }

    /**
     * Scans post-transform {@code .class} files in the given JARs and class directories and produces a
     * deterministic {@link MethodLabelTable} containing every method that actually received a Lionscope
     * method probe exit call ({@code Probe.o(long, int)} or {@code Probe.co(long, int)}).
     *
     * <p>Scanning the post-transform class artifacts guarantees an exact 1:1 table with what was probed even
     * when ASM transforms come from Gradle's build cache.
     *
     * @param jars post-transform class JAR files (from {@code ScopedArtifact.CLASSES})
     * @param directories post-transform class directories (from {@code ScopedArtifact.CLASSES})
     * @param libraryTable resolved package → library table for attributing each class
     * @return deterministic method label table for all probed methods
     * @throws IOException if any class container cannot be read
     */
    public static MethodLabelTable collectProbed(
            Collection<File> jars, Collection<File> directories, LibraryTable libraryTable)
            throws IOException {
        LibraryTable effectiveLibs = libraryTable == null ? LibraryTable.empty() : libraryTable;
        List<MethodLabelEntry> entries = new ArrayList<>();

        for (File jar : jars) {
            if (jar != null && jar.isFile()) {
                scanJar(jar, effectiveLibs, MethodLabelFilter.ALL_CONCRETE, true, entries);
            }
        }
        for (File dir : directories) {
            if (dir != null && dir.isDirectory()) {
                scanDirectory(dir.toPath(), effectiveLibs, MethodLabelFilter.ALL_CONCRETE, true, entries);
            }
        }
        return new MethodLabelTable(entries);
    }

    private static void scanJar(
            File jarFile,
            LibraryTable libraryTable,
            MethodLabelFilter filter,
            boolean probedOnly,
            List<MethodLabelEntry> out)
            throws IOException {
        try (ZipFile zip = new ZipFile(jarFile)) {
            Enumeration<? extends ZipEntry> entries = zip.entries();
            while (entries.hasMoreElements()) {
                ZipEntry entry = entries.nextElement();
                if (entry.isDirectory() || !isScannableClassEntry(entry.getName())) {
                    continue;
                }
                String internalName = stripClassSuffix(entry.getName());
                if (LionscopePackages.isOwnSdkInternalName(internalName)
                        || !filter.shouldIncludeClass(internalName)) {
                    continue;
                }
                try (InputStream in = zip.getInputStream(entry)) {
                    scanClassBytes(in.readAllBytes(), libraryTable, filter, probedOnly, out);
                }
            }
        }
    }

    private static void scanDirectory(
            Path dir,
            LibraryTable libraryTable,
            MethodLabelFilter filter,
            boolean probedOnly,
            List<MethodLabelEntry> out)
            throws IOException {
        List<Path> classFiles;
        try (Stream<Path> walk = Files.walk(dir)) {
            classFiles = walk.filter(Files::isRegularFile)
                    .filter(p -> isScannableClassEntry(dir.relativize(p).toString().replace('\\', '/')))
                    .sorted()
                    .toList();
        }
        for (Path classFile : classFiles) {
            String rel = dir.relativize(classFile).toString().replace('\\', '/');
            String internalName = stripClassSuffix(rel);
            if (LionscopePackages.isOwnSdkInternalName(internalName)
                    || !filter.shouldIncludeClass(internalName)) {
                continue;
            }
            scanClassBytes(Files.readAllBytes(classFile), libraryTable, filter, probedOnly, out);
        }
    }

    static void scanClassBytes(
            byte[] classBytes,
            LibraryTable libraryTable,
            MethodLabelFilter filter,
            List<MethodLabelEntry> out) {
        scanClassBytes(classBytes, libraryTable, filter, false, out);
    }

    static void scanClassBytes(
            byte[] classBytes,
            LibraryTable libraryTable,
            MethodLabelFilter filter,
            boolean probedOnly,
            List<MethodLabelEntry> out) {
        ClassReader reader = new ClassReader(classBytes);
        int parseFlags = probedOnly
                ? (ClassReader.SKIP_DEBUG | ClassReader.SKIP_FRAMES)
                : (ClassReader.SKIP_CODE | ClassReader.SKIP_DEBUG | ClassReader.SKIP_FRAMES);
        reader.accept(
                new ClassVisitor(Opcodes.ASM9) {
                    private String owner = "";
                    private String library = "";
                    private boolean includeClass = false;

                    @Override
                    public void visit(
                            int version,
                            int access,
                            String name,
                            String signature,
                            String superName,
                            String[] interfaces) {
                        this.owner = name;
                        this.includeClass = !LionscopePackages.isOwnSdkInternalName(name)
                                && filter.shouldIncludeClass(name);
                        if (this.includeClass) {
                            LibraryInfo info = libraryTable.lookupClass(name);
                            this.library = info == null ? "" : info.coordinate();
                        }
                    }

                    @Override
                    public MethodVisitor visitMethod(
                            int access,
                            String name,
                            String descriptor,
                            String signature,
                            String[] exceptions) {
                        if (!includeClass) {
                            return null;
                        }
                        if ((access & (Opcodes.ACC_ABSTRACT | Opcodes.ACC_NATIVE | Opcodes.ACC_BRIDGE)) != 0) {
                            return null;
                        }
                        if (!filter.shouldIncludeMethod(owner, access, name, descriptor)) {
                            return null;
                        }
                        if (!probedOnly) {
                            int id = MethodIdHash.computeId(owner, name, descriptor);
                            String label = MethodIdHash.formatLabel(owner, name, descriptor);
                            out.add(new MethodLabelEntry(id, label, library));
                            return null;
                        }
                        final String methodOwner = owner;
                        final String methodLibrary = library;
                        return new MethodVisitor(Opcodes.ASM9) {
                            private boolean sawPreciseExit = false;
                            private boolean sawCoarseExit = false;

                            @Override
                            public void visitMethodInsn(
                                    int opcode,
                                    String targetOwner,
                                    String targetName,
                                    String targetDescriptor,
                                    boolean isInterface) {
                                if (opcode == Opcodes.INVOKESTATIC
                                        && ProbeMethodAdapter.PROBE_OWNER.equals(targetOwner)
                                        && ProbeMethodAdapter.EXIT_DESCRIPTOR.equals(targetDescriptor)) {
                                    if ("o".equals(targetName)) {
                                        sawPreciseExit = true;
                                    } else if ("co".equals(targetName)) {
                                        sawCoarseExit = true;
                                    }
                                }
                            }

                            @Override
                            public void visitEnd() {
                                if (sawPreciseExit || sawCoarseExit) {
                                    int id = MethodIdHash.computeId(methodOwner, name, descriptor);
                                    String label = MethodIdHash.formatLabel(methodOwner, name, descriptor);
                                    boolean coarse = !sawPreciseExit && sawCoarseExit;
                                    out.add(new MethodLabelEntry(id, label, methodLibrary, coarse));
                                }
                            }
                        };
                    }
                },
                parseFlags);
    }

    private static boolean isScannableClassEntry(String entryName) {
        if (!entryName.endsWith(".class") || entryName.startsWith("META-INF/")) {
            return false;
        }
        String fileName = entryName;
        int slash = entryName.lastIndexOf('/');
        if (slash >= 0) {
            fileName = entryName.substring(slash + 1);
        }
        return !"module-info.class".equals(fileName) && !"package-info.class".equals(fileName);
    }

    private static String stripClassSuffix(String entryName) {
        return entryName.substring(0, entryName.length() - ".class".length());
    }
}
