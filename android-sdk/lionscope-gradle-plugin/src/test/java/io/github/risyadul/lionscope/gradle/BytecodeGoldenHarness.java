package io.github.risyadul.lionscope.gradle;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertTrue;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.PrintWriter;
import java.io.StringWriter;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.function.Function;
import java.util.stream.Stream;
import javax.tools.JavaCompiler;
import javax.tools.ToolProvider;
import org.objectweb.asm.ClassReader;
import org.objectweb.asm.ClassVisitor;
import org.objectweb.asm.ClassWriter;
import org.objectweb.asm.Opcodes;
import org.objectweb.asm.util.CheckClassAdapter;
import org.objectweb.asm.util.Textifier;
import org.objectweb.asm.util.TraceClassVisitor;

/**
 * Reusable golden-bytecode test harness for Lionscope ASM visitors (exit hooks, call-site hooks, and later
 * method probes).
 *
 * <p>Provides:
 * <ul>
 *   <li>In-memory {@code javac --release 8} compilation of fixture Java sources.</li>
 *   <li>ASM transformation with {@link ClassWriter#COMPUTE_FRAMES} (matching AGP's frame recomputation).</li>
 *   <li>Strict JVM bytecode and stack-map verification via {@link CheckClassAdapter#verify}.</li>
 *   <li>Deterministic, normalized {@link Textifier} disassembly (stripped of debug line numbers and local
 *       variable debug tables so snapshots remain stable across JDK patch versions).</li>
 *   <li>Golden resource comparison under {@code src/test/resources/golden/} (with
 *       {@code -Dlionscope.updateGoldens=true} to regenerate intentionally updated snapshots).</li>
 *   <li>Isolated in-memory {@link ClassLoader} loading to assert transformed runtime behaviour.</li>
 * </ul>
 */
public final class BytecodeGoldenHarness {

    private static final boolean UPDATE_GOLDENS = Boolean.getBoolean("lionscope.updateGoldens");

    private BytecodeGoldenHarness() {}

    /**
     * Compiles the given Java sources (keyed by relative path such as {@code fixture/Demo.java}) with
     * {@code --release 8} and returns compiled {@code .class} bytes keyed by JVM internal class name
     * (e.g. {@code fixture/Demo}).
     *
     * @param sources map of relative Java source path to Java source text
     * @return map of JVM internal class name to compiled bytecode
     * @throws IOException if compilation fails
     */
    public static Map<String, byte[]> compileJava8(Map<String, String> sources) throws IOException {
        Path tempRoot = Files.createTempDirectory("lionscope-golden-javac-");
        try {
            Path srcDir = tempRoot.resolve("src");
            Path outDir = tempRoot.resolve("classes");
            Files.createDirectories(srcDir);
            Files.createDirectories(outDir);

            List<String> javaFiles = new ArrayList<>();
            for (Map.Entry<String, String> entry : sources.entrySet()) {
                Path file = srcDir.resolve(entry.getKey());
                Files.createDirectories(file.getParent());
                Files.writeString(file, entry.getValue(), StandardCharsets.UTF_8);
                javaFiles.add(file.toString());
            }

            JavaCompiler compiler = ToolProvider.getSystemJavaCompiler();
            List<String> args = new ArrayList<>();
            args.add("--release");
            args.add("8");
            args.add("-g:none");
            args.add("-d");
            args.add(outDir.toString());
            args.addAll(javaFiles);

            ByteArrayOutputStream err = new ByteArrayOutputStream();
            int rc = compiler.run(null, null, err, args.toArray(new String[0]));
            if (rc != 0) {
                throw new IOException("javac --release 8 failed:\n" + err.toString(StandardCharsets.UTF_8));
            }

            Map<String, byte[]> compiled = new LinkedHashMap<>();
            try (Stream<Path> walk = Files.walk(outDir)) {
                List<Path> classFiles = walk.filter(Files::isRegularFile)
                        .filter(p -> p.toString().endsWith(".class"))
                        .sorted()
                        .toList();
                for (Path classFile : classFiles) {
                    String rel = outDir.relativize(classFile).toString().replace('\\', '/');
                    String internalName = rel.substring(0, rel.length() - ".class".length());
                    compiled.put(internalName, Files.readAllBytes(classFile));
                }
            }
            return compiled;
        } finally {
            deleteRecursively(tempRoot);
        }
    }

    /**
     * Transforms class bytes through an ASM {@link ClassVisitor} factory with
     * {@link ClassWriter#COMPUTE_FRAMES} and verifies the resulting bytecode with
     * {@link CheckClassAdapter#verify(ClassReader, ClassLoader, boolean, PrintWriter)}.
     *
     * @param originalBytes original class bytecode
     * @param visitorFactory wraps a downstream {@link ClassVisitor}
     * @param verificationClasses additional compiled classes required for supertype resolution during
     *     frame computation and verification
     * @return verified transformed class bytes
     */
    public static byte[] transformAndVerify(
            byte[] originalBytes,
            Function<ClassVisitor, ClassVisitor> visitorFactory,
            Map<String, byte[]> verificationClasses) {
        ClassLoader cl = new ByteMapClassLoader(verificationClasses);
        ClassReader reader = new ClassReader(originalBytes);
        ClassWriter writer = new ClassWriter(ClassWriter.COMPUTE_FRAMES) {
            @Override
            protected ClassLoader getClassLoader() {
                return cl;
            }
        };
        ClassVisitor visitor = visitorFactory.apply(writer);
        reader.accept(visitor, ClassReader.EXPAND_FRAMES);
        byte[] transformed = writer.toByteArray();

        Map<String, byte[]> verifyMap = new LinkedHashMap<>(verificationClasses);
        String transformedName = new ClassReader(transformed).getClassName();
        verifyMap.put(transformedName, transformed);
        verifyBytecode(transformed, new ByteMapClassLoader(verifyMap));
        return transformed;
    }

    /**
     * Verifies class bytecode strictly with ASM {@link CheckClassAdapter#verify}.
     *
     * @param classBytes bytecode to verify
     * @param classLoader classloader used for type hierarchy verification
     */
    public static void verifyBytecode(byte[] classBytes, ClassLoader classLoader) {
        StringWriter sw = new StringWriter();
        PrintWriter pw = new PrintWriter(sw);
        CheckClassAdapter.verify(new ClassReader(classBytes), classLoader, false, pw);
        pw.flush();
        String output = sw.toString().trim();
        assertTrue("ASM CheckClassAdapter verification failed:\n" + output, output.isEmpty());
    }

    /**
     * Disassembles class bytes into deterministic normalized ASM {@link Textifier} output with debug
     * metadata and frame noise stripped for clean golden snapshot comparisons.
     *
     * @param classBytes compiled or transformed class bytes
     * @return normalized bytecode text
     */
    public static String disassembleNormalized(byte[] classBytes) {
        StringWriter sw = new StringWriter();
        PrintWriter pw = new PrintWriter(sw);
        Textifier textifier = new Textifier(Opcodes.ASM9) {};
        TraceClassVisitor tracer = new TraceClassVisitor(null, textifier, pw);
        new ClassReader(classBytes).accept(tracer, ClassReader.SKIP_DEBUG | ClassReader.SKIP_FRAMES);
        pw.flush();
        return normalizeDisassembly(sw.toString());
    }

    /**
     * Compares normalized disassembly of {@code actualBytes} against the golden snapshot at
     * {@code src/test/resources/golden/<goldenName>.txt}.
     *
     * @param goldenName relative name without {@code .txt} extension
     * @param actualBytes transformed class bytes
     * @throws IOException if the golden resource cannot be read or updated
     */
    public static void assertMatchesGolden(String goldenName, byte[] actualBytes) throws IOException {
        String actual = disassembleNormalized(actualBytes);
        String resourcePath = "/golden/" + goldenName + ".txt";
        if (UPDATE_GOLDENS) {
            Path target = Path.of("src/test/resources/golden/" + goldenName + ".txt");
            Files.createDirectories(target.getParent());
            Files.writeString(target, actual, StandardCharsets.UTF_8);
            return;
        }
        try (InputStream in = BytecodeGoldenHarness.class.getResourceAsStream(resourcePath)) {
            if (in == null) {
                throw new AssertionError(
                        "Missing golden snapshot resource '"
                                + resourcePath
                                + "'. Run with -Dlionscope.updateGoldens=true to generate it.\nActual:\n"
                                + actual);
            }
            String expected = new String(in.readAllBytes(), StandardCharsets.UTF_8).replace("\r\n", "\n");
            assertEquals("Golden bytecode mismatch for " + goldenName, expected, actual);
        }
    }

    /**
     * Loads a map of compiled/transformed classes into an isolated child-first {@link ClassLoader} for
     * runtime behavioural verification.
     *
     * @param classesByInternalName map of JVM internal name to class bytes
     * @return isolated class loader
     */
    public static ClassLoader loadInMemory(Map<String, byte[]> classesByInternalName) {
        return new ByteMapClassLoader(classesByInternalName);
    }

    private static String normalizeDisassembly(String raw) {
        String[] lines = raw.replace("\r\n", "\n").split("\n", -1);
        StringBuilder sb = new StringBuilder();
        for (String line : lines) {
            if (line.startsWith("// class version ")) {
                continue;
            }
            String trimmedEnd = stripTrailingSpaces(line);
            if (!trimmedEnd.isEmpty() || sb.length() > 0) {
                sb.append(trimmedEnd).append('\n');
            }
        }
        String result = sb.toString().replaceAll("\n{3,}", "\n\n").trim();
        return result + "\n";
    }

    private static String stripTrailingSpaces(String line) {
        int end = line.length();
        while (end > 0 && (line.charAt(end - 1) == ' ' || line.charAt(end - 1) == '\t')) {
            end--;
        }
        return line.substring(0, end);
    }

    private static void deleteRecursively(Path dir) throws IOException {
        if (!Files.exists(dir)) {
            return;
        }
        try (Stream<Path> walk = Files.walk(dir)) {
            for (Path p : walk.sorted((a, b) -> b.compareTo(a)).toList()) {
                Files.deleteIfExists(p);
            }
        }
    }

    private static final class ByteMapClassLoader extends ClassLoader {
        private final Map<String, byte[]> classesByDotName;

        ByteMapClassLoader(Map<String, byte[]> classesByInternalName) {
            super(BytecodeGoldenHarness.class.getClassLoader());
            this.classesByDotName = new LinkedHashMap<>();
            if (classesByInternalName != null) {
                for (Map.Entry<String, byte[]> e : classesByInternalName.entrySet()) {
                    this.classesByDotName.put(e.getKey().replace('/', '.'), e.getValue());
                }
            }
        }

        @Override
        protected Class<?> loadClass(String name, boolean resolve) throws ClassNotFoundException {
            byte[] bytes = classesByDotName.get(name);
            if (bytes != null) {
                synchronized (getClassLoadingLock(name)) {
                    Class<?> loaded = findLoadedClass(name);
                    if (loaded == null) {
                        loaded = defineClass(name, bytes, 0, bytes.length);
                    }
                    if (resolve) {
                        resolveClass(loaded);
                    }
                    return loaded;
                }
            }
            return super.loadClass(name, resolve);
        }
    }
}
