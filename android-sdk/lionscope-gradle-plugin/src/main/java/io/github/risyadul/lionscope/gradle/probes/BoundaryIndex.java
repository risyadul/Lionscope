package io.github.risyadul.lionscope.gradle.probes;

import com.android.build.api.instrumentation.ClassData;
import java.io.File;
import java.io.IOException;
import java.io.InputStream;
import java.io.UncheckedIOException;
import java.util.ArrayList;
import java.util.Collection;
import java.util.Collections;
import java.util.Comparator;
import java.util.Enumeration;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.zip.ZipEntry;
import java.util.zip.ZipFile;
import org.objectweb.asm.ClassReader;
import org.objectweb.asm.ClassVisitor;
import org.objectweb.asm.MethodVisitor;
import org.objectweb.asm.Opcodes;

/**
 * Index of overridable boundary methods declared by platform ({@code android.*}), {@code androidx.startup.Initializer},
 * and JDK task ({@code Runnable}, {@code Callable}, {@code Thread}, {@code TimerTask}) supertypes (ADR 0005).
 *
 * <p>Used for two purposes:
 * <ul>
 *   <li>Under {@code methods.scope = boundary}: probes only matching non-static, non-private methods of
 *       non-skipped library classes on the precise {@code System.nanoTime()} clock ({@link ProbeClock#PRECISE}).</li>
 *   <li>Under {@code methods.scope = extended} and {@code all}: upgrades matching boundary methods of
 *       non-skipped library classes (such as third-party {@code ContentProvider.onCreate},
 *       {@code androidx.startup.Initializer.create}, and {@code ActivityLifecycleCallbacks}) to
 *       {@link ProbeClock#PRECISE} (2 ms threshold) while keeping all other library methods on
 *       {@link ProbeClock#COARSE} (16 ms threshold).</li>
 * </ul>
 */
public final class BoundaryIndex {

    /** Built-in AndroidX Startup initializer interface (not present in {@code android.jar}). */
    public static final String ANDROIDX_STARTUP_INITIALIZER = "androidx.startup.Initializer";

    /** JDK {@code Callable} interface name (dot-separated). */
    public static final String JAVA_CALLABLE = "java.util.concurrent.Callable";

    private static final String INITIALIZER_CREATE_PARAM = "(Landroid/content/Context;)";

    private static final Set<String> JDK_BOUNDARY_INTERNAL_NAMES = Set.of(
            "java/lang/Runnable",
            "java/util/concurrent/Callable",
            "java/lang/Thread",
            "java/util/TimerTask");

    private static final Set<String> INITIALIZER_METHODS = Set.of(
            "create(Landroid/content/Context;)Ljava/lang/Object;",
            "dependencies()Ljava/util/List;");

    private static final int NON_OVERRIDABLE_FLAGS =
            Opcodes.ACC_STATIC | Opcodes.ACC_FINAL | Opcodes.ACC_PRIVATE | Opcodes.ACC_SYNTHETIC;

    private static final int MAX_CACHE_ENTRIES = 8;
    private static final ConcurrentHashMap<String, BoundaryIndex> CACHE = new ConcurrentHashMap<>();

    /** Per-class matcher deciding whether a concrete method overrides a known boundary method. */
    public static final class BoundaryMatcher {
        /** Empty matcher that matches no methods. */
        public static final BoundaryMatcher EMPTY =
                new BoundaryMatcher(Collections.emptySet(), false, false);

        private final Set<String> exactSignatures;
        private final boolean implementsInitializer;
        private final boolean implementsCallable;

        BoundaryMatcher(
                Set<String> exactSignatures, boolean implementsInitializer, boolean implementsCallable) {
            this.exactSignatures = exactSignatures;
            this.implementsInitializer = implementsInitializer;
            this.implementsCallable = implementsCallable;
        }

        /** @return {@code true} when the class inherits no boundary supertypes or methods */
        public boolean isEmpty() {
            return exactSignatures.isEmpty() && !implementsInitializer && !implementsCallable;
        }

        /**
         * Returns {@code true} if the given class method is a non-static, non-private concrete override of a
         * boundary method (including covariant-return overrides of generic {@code Initializer<T>.create(Context)}
         * and {@code Callable<V>.call()}, whose erased {@code Object}-returning counterparts are {@code ACC_BRIDGE}
         * methods skipped by the probe pass).
         *
         * @param access JVM method access flags
         * @param name JVM method name
         * @param descriptor JVM method descriptor
         * @return {@code true} if this method is a boundary method
         */
        public boolean matches(int access, String name, String descriptor) {
            if (isEmpty() || name == null || descriptor == null) {
                return false;
            }
            if ((access & (Opcodes.ACC_STATIC | Opcodes.ACC_PRIVATE)) != 0) {
                return false;
            }
            if (name.startsWith("<")) {
                return false;
            }
            if (exactSignatures.contains(name + descriptor)) {
                return true;
            }
            if (implementsInitializer
                    && "create".equals(name)
                    && isCovariantReferenceReturn(descriptor, INITIALIZER_CREATE_PARAM)) {
                return true;
            }
            return implementsCallable
                    && "call".equals(name)
                    && isCovariantReferenceReturn(descriptor, "()");
        }

        private static boolean isCovariantReferenceReturn(String descriptor, String expectedParamPrefix) {
            if (!descriptor.startsWith(expectedParamPrefix)
                    || descriptor.length() <= expectedParamPrefix.length()) {
                return false;
            }
            char returnType = descriptor.charAt(expectedParamPrefix.length());
            return returnType == 'L' || returnType == '[';
        }
    }

    private final Map<String, Set<String>> methodsByType;

    private BoundaryIndex(Map<String, Set<String>> methodsByType) {
        Map<String, Set<String>> copy = new HashMap<>(methodsByType.size() + 1);
        for (Map.Entry<String, Set<String>> entry : methodsByType.entrySet()) {
            copy.put(entry.getKey(), Collections.unmodifiableSet(new HashSet<>(entry.getValue())));
        }
        // Always include androidx.startup.Initializer even though it lives outside android.jar.
        copy.put(ANDROIDX_STARTUP_INITIALIZER, INITIALIZER_METHODS);
        this.methodsByType = Collections.unmodifiableMap(copy);
    }

    /**
     * Builds (or returns a cached) {@link BoundaryIndex} by scanning the provided boot-classpath JARs
     * (typically {@code android.jar} from {@code androidComponents.sdkComponents.bootClasspath}).
     *
     * @param bootJars boot-classpath JAR files
     * @return immutable boundary index
     */
    public static BoundaryIndex forBootClasspath(Collection<File> bootJars) {
        List<File> existing = new ArrayList<>();
        if (bootJars != null) {
            for (File jar : bootJars) {
                if (jar != null && jar.isFile()) {
                    existing.add(jar);
                }
            }
        }
        if (existing.isEmpty()) {
            return empty();
        }
        existing.sort(Comparator.comparing(File::getAbsolutePath));
        StringBuilder keyBuilder = new StringBuilder();
        for (File jar : existing) {
            keyBuilder
                    .append(jar.getAbsolutePath())
                    .append('|')
                    .append(jar.length())
                    .append('|')
                    .append(jar.lastModified())
                    .append(';');
        }
        String cacheKey = keyBuilder.toString();
        BoundaryIndex cached = CACHE.get(cacheKey);
        if (cached != null) {
            return cached;
        }
        BoundaryIndex built = scanJars(existing);
        if (CACHE.size() >= MAX_CACHE_ENTRIES) {
            CACHE.clear();
        }
        CACHE.put(cacheKey, built);
        return built;
    }

    /**
     * Returns an index containing only the built-in {@code androidx.startup.Initializer} boundary type
     * (used when no boot-classpath JARs are available).
     *
     * @return minimal boundary index
     */
    public static BoundaryIndex empty() {
        return new BoundaryIndex(Collections.emptyMap());
    }

    /**
     * Creates a boundary index from explicit type-to-method mappings (for deterministic JVM unit tests).
     *
     * @param methodsByDotType dot-separated supertype name -> set of {@code name + descriptor} strings
     * @return immutable boundary index
     */
    public static BoundaryIndex of(Map<String, Set<String>> methodsByDotType) {
        return new BoundaryIndex(methodsByDotType == null ? Collections.emptyMap() : methodsByDotType);
    }

    /**
     * Returns the overridable methods indexed for the given dot-separated type name, or an empty set if absent.
     *
     * @param dotTypeName dot-separated type name (e.g. {@code android.content.ContentProvider})
     * @return unmodifiable set of {@code name + descriptor} signatures
     */
    public Set<String> methodsForType(String dotTypeName) {
        return methodsByType.getOrDefault(dotTypeName, Collections.emptySet());
    }

    /**
     * Builds a {@link BoundaryMatcher} for the given AGP {@link ClassData} by intersecting its transitive
     * superclasses and interfaces with this index.
     *
     * @param classData AGP class metadata
     * @return matcher for the class (never {@code null}; {@link BoundaryMatcher#EMPTY} when none match)
     */
    public BoundaryMatcher matcherFor(ClassData classData) {
        if (classData == null) {
            return BoundaryMatcher.EMPTY;
        }
        return matcherForSupertypes(classData.getSuperClasses(), classData.getInterfaces());
    }

    /**
     * Builds a {@link BoundaryMatcher} from dot-separated superclass and interface lists.
     *
     * @param superClasses transitive superclass names (dot-separated)
     * @param interfaces transitive interface names (dot-separated)
     * @return matcher (never {@code null})
     */
    public BoundaryMatcher matcherForSupertypes(
            Collection<String> superClasses, Collection<String> interfaces) {
        Set<String> merged = null;
        boolean hasInitializer = false;
        boolean hasCallable = false;

        if (superClasses != null) {
            for (String superType : superClasses) {
                if (ANDROIDX_STARTUP_INITIALIZER.equals(superType)) {
                    hasInitializer = true;
                }
                if (JAVA_CALLABLE.equals(superType)) {
                    hasCallable = true;
                }
                Set<String> methods = methodsByType.get(superType);
                if (methods != null && !methods.isEmpty()) {
                    if (merged == null) {
                        merged = new HashSet<>();
                    }
                    merged.addAll(methods);
                }
            }
        }
        if (interfaces != null) {
            for (String iface : interfaces) {
                if (ANDROIDX_STARTUP_INITIALIZER.equals(iface)) {
                    hasInitializer = true;
                }
                if (JAVA_CALLABLE.equals(iface)) {
                    hasCallable = true;
                }
                Set<String> methods = methodsByType.get(iface);
                if (methods != null && !methods.isEmpty()) {
                    if (merged == null) {
                        merged = new HashSet<>();
                    }
                    merged.addAll(methods);
                }
            }
        }
        if (merged == null && !hasInitializer && !hasCallable) {
            return BoundaryMatcher.EMPTY;
        }
        return new BoundaryMatcher(
                merged == null ? Collections.emptySet() : Collections.unmodifiableSet(merged),
                hasInitializer,
                hasCallable);
    }

    private static BoundaryIndex scanJars(List<File> jars) {
        Map<String, Set<String>> out = new HashMap<>(2048);
        for (File jar : jars) {
            try (ZipFile zip = new ZipFile(jar)) {
                Enumeration<? extends ZipEntry> entries = zip.entries();
                while (entries.hasMoreElements()) {
                    ZipEntry entry = entries.nextElement();
                    String name = entry.getName();
                    if (entry.isDirectory() || !name.endsWith(".class")) {
                        continue;
                    }
                    String internal = name.substring(0, name.length() - ".class".length());
                    if (!internal.startsWith("android/") && !JDK_BOUNDARY_INTERNAL_NAMES.contains(internal)) {
                        continue;
                    }
                    Set<String> methods = new HashSet<>();
                    try (InputStream in = zip.getInputStream(entry)) {
                        ClassReader reader = new ClassReader(in.readAllBytes());
                        reader.accept(
                                new ClassVisitor(Opcodes.ASM9) {
                                    @Override
                                    public MethodVisitor visitMethod(
                                            int access,
                                            String methodName,
                                            String descriptor,
                                            String signature,
                                            String[] exceptions) {
                                        if ((access & NON_OVERRIDABLE_FLAGS) == 0 && !methodName.startsWith("<")) {
                                            methods.add(methodName + descriptor);
                                        }
                                        return null;
                                    }
                                },
                                ClassReader.SKIP_CODE | ClassReader.SKIP_DEBUG | ClassReader.SKIP_FRAMES);
                    }
                    if (!methods.isEmpty()) {
                        out.computeIfAbsent(internal.replace('/', '.'), ignored -> new HashSet<>())
                                .addAll(methods);
                    }
                }
            } catch (IOException e) {
                throw new UncheckedIOException("Failed to scan boot classpath jar for boundary methods: " + jar, e);
            }
        }
        return new BoundaryIndex(out);
    }
}
