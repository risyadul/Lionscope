package io.github.risyadul.lionscope.gradle;

import io.github.risyadul.lionscope.gradle.hooks.NavControllerConstructorHook;
import java.io.File;
import java.io.IOException;
import java.io.InputStream;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.Collection;
import java.util.Enumeration;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.TreeMap;
import java.util.stream.Stream;
import java.util.zip.ZipEntry;
import java.util.zip.ZipFile;
import org.objectweb.asm.ClassReader;
import org.objectweb.asm.ClassVisitor;
import org.objectweb.asm.MethodVisitor;
import org.objectweb.asm.Opcodes;

/**
 * Pure, cache-safe analyzer that builds an {@link InstrumentationReport} from post-transform class artifacts
 * ({@code ScopedArtifact.CLASSES}) and the resolved {@link LibraryTable}.
 */
public final class InstrumentationReportAnalyzer {

    /** Feature switch snapshot used to explain libraries skipped because their hook was disabled. */
    public static final class HookSwitches {
        private final boolean networkOkhttp;
        private final boolean networkHttpUrlConnection;
        private final boolean storageAutoRegister;
        private final boolean navigationAutoTrack;
        private final boolean semanticSqlite;
        private final boolean semanticInflate;
        private final boolean semanticImages;

        /**
         * Creates a hook switch snapshot for build-report analysis.
         *
         * @param networkOkhttp whether OkHttp capture is enabled
         * @param networkHttpUrlConnection whether HttpURLConnection capture is enabled
         * @param storageAutoRegister whether Room auto-registration is enabled
         * @param navigationAutoTrack whether Navigation auto-tracking is enabled
         * @param semanticSqlite whether SupportSQLite semantic hooks are enabled
         * @param semanticInflate whether layout inflation semantic hooks are enabled
         * @param semanticImages whether image loading semantic hooks are enabled
         */
        public HookSwitches(
                boolean networkOkhttp,
                boolean networkHttpUrlConnection,
                boolean storageAutoRegister,
                boolean navigationAutoTrack,
                boolean semanticSqlite,
                boolean semanticInflate,
                boolean semanticImages) {
            this.networkOkhttp = networkOkhttp;
            this.networkHttpUrlConnection = networkHttpUrlConnection;
            this.storageAutoRegister = storageAutoRegister;
            this.navigationAutoTrack = navigationAutoTrack;
            this.semanticSqlite = semanticSqlite;
            this.semanticInflate = semanticInflate;
            this.semanticImages = semanticImages;
        }

        /** @return snapshot with every hook switch enabled */
        public static HookSwitches allEnabled() {
            return new HookSwitches(true, true, true, true, true, true, true);
        }
    }

    private InstrumentationReportAnalyzer() {}

    /**
     * Scans all post-transform class JARs and directories and evaluates the library table to produce a
     * complete, deterministic {@link InstrumentationReport}.
     *
     * @param variantName Android variant name
     * @param pluginVersion Lionscope plugin version
     * @param jars class JARs from {@code ScopedArtifact.CLASSES}
     * @param directories class directories from {@code ScopedArtifact.CLASSES}
     * @param libraryTable resolved {@link LibraryTable}
     * @param switches active DSL hook switches
     * @return immutable instrumentation report
     * @throws IOException if any class container cannot be read
     */
    public static InstrumentationReport analyze(
            String variantName,
            String pluginVersion,
            Collection<File> jars,
            Collection<File> directories,
            LibraryTable libraryTable,
            HookSwitches switches)
            throws IOException {
        LibraryTable effectiveLibs = libraryTable == null ? LibraryTable.empty() : libraryTable;
        HookSwitches effectiveSwitches = switches == null ? HookSwitches.allEnabled() : switches;

        ScanAccumulator acc = new ScanAccumulator();
        for (File jar : jars) {
            if (jar != null && jar.isFile()) {
                scanJar(jar, acc);
            }
        }
        for (File dir : directories) {
            if (dir != null && dir.isDirectory()) {
                scanDirectory(dir.toPath(), acc);
            }
        }

        List<InstrumentationReport.UnhookedLibrary> unhooked =
                findUnhookedLibraries(effectiveLibs, effectiveSwitches);

        return new InstrumentationReport(
                variantName,
                pluginVersion,
                acc.scannedClassCount,
                acc.hookedClassCount,
                effectiveLibs.getLibrariesByCoordinate().size(),
                acc.hookCounts,
                acc.toMissedCallSites(),
                unhooked);
    }

    static List<InstrumentationReport.UnhookedLibrary> findUnhookedLibraries(
            LibraryTable table, HookSwitches switches) {
        List<InstrumentationReport.UnhookedLibrary> out = new ArrayList<>();
        for (LibraryInfo lib : table.getLibrariesByCoordinate().values()) {
            String coord = lib.coordinate();
            String group = lib.getGroup();
            String artifact = lib.getArtifact();

            // OkHttp below 4.x or with an unparseable version is not hooked; OkHttp 4+/5+ disabled by DSL is reported too.
            if (matchesBaseArtifact(group, artifact, "com.squareup.okhttp3", "okhttp")) {
                int major = lib.majorVersion();
                if (major < 0) {
                    out.add(new InstrumentationReport.UnhookedLibrary(
                            coord,
                            lib.getVersion(),
                            "OkHttp version '"
                                    + lib.getVersion()
                                    + "' could not be parsed (OkHttp 4.x or newer is required)"));
                } else if (major < 4) {
                    out.add(new InstrumentationReport.UnhookedLibrary(
                            coord,
                            lib.getVersion(),
                            "OkHttp 3.x is not hooked (OkHttp 4.x or newer is required)"));
                } else if (!switches.networkOkhttp) {
                    out.add(new InstrumentationReport.UnhookedLibrary(
                            coord, lib.getVersion(), "Disabled by lionscope.network.okhttp = false"));
                }
                continue;
            }

            // Room 3 (androidx.room3) is out of v1 (owner decision, ADR 0005).
            if ("androidx.room3".equals(group)) {
                out.add(new InstrumentationReport.UnhookedLibrary(
                        coord, lib.getVersion(), "Room 3 (androidx.room3) is not hooked in v1"));
                continue;
            }
            if (matchesBaseArtifact(group, artifact, "androidx.room", "room-runtime")
                    && !switches.storageAutoRegister) {
                out.add(new InstrumentationReport.UnhookedLibrary(
                        coord, lib.getVersion(), "Disabled by lionscope.storage.autoRegister = false"));
                continue;
            }

            // Navigation 3 and Voyager are not tracked in v1.
            if ("androidx.navigation3".equals(group)) {
                out.add(new InstrumentationReport.UnhookedLibrary(
                        coord, lib.getVersion(), "Navigation 3 (androidx.navigation3) is not tracked in v1"));
                continue;
            }
            if ("cafe.adriel.voyager".equals(group)) {
                out.add(new InstrumentationReport.UnhookedLibrary(
                        coord, lib.getVersion(), "Voyager navigation is not tracked in v1"));
                continue;
            }
            if (matchesBaseArtifact(
                    group,
                    artifact,
                    NavControllerConstructorHook.NAVIGATION_GROUP,
                    NavControllerConstructorHook.NAVIGATION_BASE_ARTIFACT)) {
                int major = lib.majorVersion();
                int minor = lib.minorVersion();
                if (major < 0
                        || (major == NavControllerConstructorHook.SUPPORTED_NAVIGATION_MAJOR && minor < 0)) {
                    out.add(new InstrumentationReport.UnhookedLibrary(
                            coord,
                            lib.getVersion(),
                            "Navigation version '"
                                    + lib.getVersion()
                                    + "' could not be parsed (Navigation 2.7+ is required)"));
                } else if (!NavControllerConstructorHook.isSupportedVersion(lib)) {
                    out.add(new InstrumentationReport.UnhookedLibrary(
                            coord,
                            lib.getVersion(),
                            "Navigation "
                                    + lib.getVersion()
                                    + " is not hooked (Navigation 2.7+ is required)"));
                } else if (!switches.navigationAutoTrack) {
                    out.add(new InstrumentationReport.UnhookedLibrary(
                            coord, lib.getVersion(), "Disabled by lionscope.navigation.autoTrack = false"));
                }
                continue;
            }

            // Network transports not captured in v1 (ADR 0005).
            if ("io.ktor".equals(group) && artifact.startsWith("ktor-client-cio")) {
                out.add(new InstrumentationReport.UnhookedLibrary(
                        coord, lib.getVersion(), "Ktor CIO engine is not captured"));
                continue;
            }
            if (("org.chromium.net".equals(group) && artifact.startsWith("cronet"))
                    || "com.google.android.gms:play-services-cronet".equals(coord)) {
                out.add(new InstrumentationReport.UnhookedLibrary(
                        coord, lib.getVersion(), "Cronet is not captured"));
                continue;
            }

            // Semantic hooks explicitly disabled via DSL.
            if (matchesBaseArtifact(group, artifact, "androidx.sqlite", "sqlite-framework")
                    && !switches.semanticSqlite) {
                out.add(new InstrumentationReport.UnhookedLibrary(
                        coord, lib.getVersion(), "Disabled by lionscope.semantic.sqlite = false"));
                continue;
            }
            if ((matchesBaseArtifact(group, artifact, "com.github.bumptech.glide", "glide")
                            || matchesBaseArtifact(group, artifact, "io.coil-kt", "coil")
                            || matchesBaseArtifact(group, artifact, "io.coil-kt", "coil-base")
                            || matchesBaseArtifact(group, artifact, "io.coil-kt.coil3", "coil")
                            || matchesBaseArtifact(group, artifact, "io.coil-kt.coil3", "coil-core"))
                    && !switches.semanticImages) {
                out.add(new InstrumentationReport.UnhookedLibrary(
                        coord, lib.getVersion(), "Disabled by lionscope.semantic.images = false"));
            }
        }
        return out;
    }

    private static boolean matchesBaseArtifact(
            String group, String artifact, String expectedGroup, String expectedBaseArtifact) {
        if (!expectedGroup.equals(group)) {
            return false;
        }
        return expectedBaseArtifact.equals(artifact)
                || (expectedBaseArtifact + "-android").equals(artifact)
                || (expectedBaseArtifact + "-jvm").equals(artifact);
    }

    private static void scanJar(File jarFile, ScanAccumulator acc) throws IOException {
        try (ZipFile zip = new ZipFile(jarFile)) {
            Enumeration<? extends ZipEntry> entries = zip.entries();
            while (entries.hasMoreElements()) {
                ZipEntry entry = entries.nextElement();
                if (entry.isDirectory() || !isScannableClassEntry(entry.getName())) {
                    continue;
                }
                String internalName = entry.getName().substring(0, entry.getName().length() - ".class".length());
                if (LionscopePackages.isOwnSdkInternalName(internalName)) {
                    continue;
                }
                try (InputStream in = zip.getInputStream(entry)) {
                    scanClassBytes(in.readAllBytes(), acc);
                }
            }
        }
    }

    private static void scanDirectory(Path dir, ScanAccumulator acc) throws IOException {
        List<Path> files;
        try (Stream<Path> walk = Files.walk(dir)) {
            files = walk.filter(Files::isRegularFile)
                    .filter(p -> isScannableClassEntry(dir.relativize(p).toString().replace('\\', '/')))
                    .sorted()
                    .toList();
        }
        for (Path file : files) {
            String rel = dir.relativize(file).toString().replace('\\', '/');
            String internalName = rel.substring(0, rel.length() - ".class".length());
            if (LionscopePackages.isOwnSdkInternalName(internalName)) {
                continue;
            }
            scanClassBytes(Files.readAllBytes(file), acc);
        }
    }

    static void scanClassBytes(byte[] classBytes, ScanAccumulator acc) {
        ClassReader reader = new ClassReader(classBytes);
        reader.accept(
                new ClassVisitor(Opcodes.ASM9) {
                    private String owner = "";
                    private boolean ownSdk = false;
                    private boolean classHasHook = false;

                    @Override
                    public void visit(
                            int version,
                            int access,
                            String name,
                            String signature,
                            String superName,
                            String[] interfaces) {
                        this.owner = name;
                        this.ownSdk = LionscopePackages.isOwnSdkInternalName(name);
                        if (!ownSdk) {
                            acc.scannedClassCount++;
                        }
                    }

                    @Override
                    public MethodVisitor visitMethod(
                            int access,
                            String methodName,
                            String descriptor,
                            String signature,
                            String[] exceptions) {
                        if (ownSdk) {
                            return null;
                        }
                        return new MethodVisitor(Opcodes.ASM9) {
                            @Override
                            public void visitMethodInsn(
                                    int opcode,
                                    String targetOwner,
                                    String targetName,
                                    String targetDesc,
                                    boolean isInterface) {
                                if (targetOwner.startsWith(LionscopePackages.HOOKS_INTERNAL_PREFIX)) {
                                    classHasHook = true;
                                    String hookSimple =
                                            targetOwner.substring(LionscopePackages.HOOKS_INTERNAL_PREFIX.length())
                                                    + "."
                                                    + targetName;
                                    acc.hookCounts.merge(hookSimple, 1, Integer::sum);
                                    return;
                                }
                                KnownApmWrappers.WrapperSpec apm =
                                        KnownApmWrappers.match(owner, targetOwner, targetName);
                                if (apm != null) {
                                    acc.recordMissedCallSite(owner, methodName, apm);
                                }
                            }
                        };
                    }

                    @Override
                    public void visitEnd() {
                        if (!ownSdk && classHasHook) {
                            acc.hookedClassCount++;
                        }
                    }
                },
                ClassReader.SKIP_DEBUG | ClassReader.SKIP_FRAMES);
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

    static final class ScanAccumulator {
        int scannedClassCount = 0;
        int hookedClassCount = 0;
        final Map<String, Integer> hookCounts = new TreeMap<>();
        final Map<String, MissedBuilder> missed = new LinkedHashMap<>();

        void recordMissedCallSite(String owner, String methodName, KnownApmWrappers.WrapperSpec spec) {
            String callerDot = owner.replace('/', '.');
            String target = spec.displayTarget();
            String key = callerDot + "#" + methodName + "->" + target;
            MissedBuilder builder = missed.computeIfAbsent(
                    key,
                    ignored -> new MissedBuilder(
                            callerDot, methodName, spec.getToolName(), spec.getApiCategory(), target));
            builder.count++;
        }

        List<InstrumentationReport.MissedCallSite> toMissedCallSites() {
            List<InstrumentationReport.MissedCallSite> out = new ArrayList<>(missed.size());
            for (MissedBuilder b : missed.values()) {
                out.add(new InstrumentationReport.MissedCallSite(
                        b.callerClass, b.callerMethod, b.toolName, b.apiCategory, b.wrapperTarget, b.count));
            }
            return out;
        }
    }

    private static final class MissedBuilder {
        final String callerClass;
        final String callerMethod;
        final String toolName;
        final String apiCategory;
        final String wrapperTarget;
        int count = 0;

        MissedBuilder(
                String callerClass,
                String callerMethod,
                String toolName,
                String apiCategory,
                String wrapperTarget) {
            this.callerClass = callerClass;
            this.callerMethod = callerMethod;
            this.toolName = toolName;
            this.apiCategory = apiCategory;
            this.wrapperTarget = wrapperTarget;
        }
    }
}
