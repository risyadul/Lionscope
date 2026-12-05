package io.github.risyadul.lionscope.gradle.probes;

import com.android.build.api.instrumentation.AsmClassVisitorFactory;
import com.android.build.api.instrumentation.ClassContext;
import com.android.build.api.instrumentation.ClassData;
import io.github.risyadul.lionscope.gradle.LibraryTable;
import io.github.risyadul.lionscope.gradle.LionscopePackages;
import java.io.File;
import java.io.IOException;
import java.io.UncheckedIOException;
import java.lang.ref.WeakReference;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.ArrayList;
import java.util.Iterator;
import java.util.List;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.atomic.AtomicLong;
import org.objectweb.asm.ClassVisitor;

/**
 * AGP {@link AsmClassVisitorFactory} for Lionscope method probes, registered as a separate pass from
 * {@link io.github.risyadul.lionscope.gradle.hooks.HookClassVisitorFactory} (ADR 0005).
 *
 * <p>Keeps zero instance fields so Gradle treats the factory as a managed type during worker and artifact
 * transform parameter isolation (configuration cache and build cache across AGP 8.0–9.x). Lionscope's own
 * SDK packages are always excluded in {@link #isInstrumentable(ClassData)} and defensively in
 * {@link #createClassVisitor(ClassContext, ClassVisitor)}.
 */
public abstract class ProbeClassVisitorFactory implements AsmClassVisitorFactory<ProbeParameters> {

    private static final int MAX_CONFIG_CACHE_ENTRIES = 16;
    private static final int MAX_LIBRARY_CACHE_ENTRIES = 32;

    /**
     * Bounded weak identity cache mapping an active {@link ProbeParameters} instance (one per Gradle transform
     * execution / worker) to its already-resolved {@link ProbeConfig}. Uses reference identity ({@code ==}) so
     * fresh transform executions never reuse a stale config even if parameter values compare equal, while the
     * per-class {@code isInstrumentable} / {@code createClassVisitor} hot path performs zero file I/O and zero
     * {@link ProbeConfig} allocations.
     */
    private static final List<CachedProbeConfig> CONFIG_BY_PARAMS = new ArrayList<>();

    /**
     * Multi-entry content-hashed cache of parsed {@code libraries.json} tables keyed by absolute file path and
     * SHA-256 content digest, preventing cross-variant thrashing and stale daemon reads even when length and
     * mtime match.
     */
    private static final ConcurrentHashMap<String, CachedLibraryTable> LIBRARY_CACHE = new ConcurrentHashMap<>();

    private static final AtomicLong LIBRARY_FILE_READS = new AtomicLong();

    @Override
    public boolean isInstrumentable(ClassData classData) {
        if (classData == null || LionscopePackages.isOwnSdkClass(classData.getClassName())) {
            return false;
        }
        ProbeConfig config = resolveConfig();
        return config.resolveClock(classData.getClassName()) != ProbeClock.NONE;
    }

    @Override
    public ClassVisitor createClassVisitor(ClassContext classContext, ClassVisitor nextClassVisitor) {
        ClassData classData = classContext.getCurrentClassData();
        if (classData == null || LionscopePackages.isOwnSdkClass(classData.getClassName())) {
            return nextClassVisitor;
        }
        ProbeConfig config = resolveConfig();
        ProbeClock clock = config.resolveClock(classData.getClassName());
        if (clock == ProbeClock.NONE) {
            return nextClassVisitor;
        }
        int api = getInstrumentationContext().getApiVersion().get();
        return new ProbeClassVisitor(
                api,
                nextClassVisitor,
                clock,
                config.getTrivialMaxInstructions(),
                config.getMaxInstructions(),
                config.isSkipComposable());
    }

    /**
     * Exposed for unit tests verifying per-transform caching avoids per-class file reads.
     *
     * @return total number of times {@code libraries.json} was read from disk
     */
    public static long getLibraryFileReadCountForTesting() {
        return LIBRARY_FILE_READS.get();
    }

    private ProbeConfig resolveConfig() {
        ProbeParameters params = getParameters().get();
        synchronized (CONFIG_BY_PARAMS) {
            for (int i = CONFIG_BY_PARAMS.size() - 1; i >= 0; i--) {
                ProbeParameters key = CONFIG_BY_PARAMS.get(i).paramsRef.get();
                if (key == params) {
                    return CONFIG_BY_PARAMS.get(i).config;
                }
            }
        }
        LibraryTable table = loadLibraryTable(params.getLibrariesFile().get().getAsFile());
        ProbeConfig built = new ProbeConfig(
                params.getScope().get(),
                params.getInclude().get(),
                params.getExclude().get(),
                params.getDeep().get(),
                params.getTrivialMaxInstructions().get(),
                params.getMaxInstructions().get(),
                params.getSkipComposable().get(),
                table);
        synchronized (CONFIG_BY_PARAMS) {
            for (Iterator<CachedProbeConfig> it = CONFIG_BY_PARAMS.iterator(); it.hasNext(); ) {
                ProbeParameters key = it.next().paramsRef.get();
                if (key == null) {
                    it.remove();
                } else if (key == params) {
                    return built;
                }
            }
            while (CONFIG_BY_PARAMS.size() >= MAX_CONFIG_CACHE_ENTRIES) {
                CONFIG_BY_PARAMS.remove(0);
            }
            CONFIG_BY_PARAMS.add(new CachedProbeConfig(params, built));
        }
        return built;
    }

    private static LibraryTable loadLibraryTable(File file) {
        if (file == null || !file.isFile()) {
            return LibraryTable.empty();
        }
        String path = file.getAbsolutePath();
        try {
            byte[] rawBytes = Files.readAllBytes(file.toPath());
            LIBRARY_FILE_READS.incrementAndGet();
            byte[] contentHash = sha256(rawBytes);
            CachedLibraryTable cached = LIBRARY_CACHE.get(path);
            if (cached != null && MessageDigest.isEqual(cached.contentHash, contentHash)) {
                return cached.table;
            }
            LibraryTable loaded = LibraryTable.fromJson(new String(rawBytes, StandardCharsets.UTF_8));
            if (LIBRARY_CACHE.size() >= MAX_LIBRARY_CACHE_ENTRIES && !LIBRARY_CACHE.containsKey(path)) {
                LIBRARY_CACHE.clear();
            }
            LIBRARY_CACHE.put(path, new CachedLibraryTable(contentHash, loaded));
            return loaded;
        } catch (IOException e) {
            throw new UncheckedIOException("Failed to read Lionscope library table: " + file, e);
        }
    }

    private static byte[] sha256(byte[] bytes) {
        try {
            return MessageDigest.getInstance("SHA-256").digest(bytes);
        } catch (NoSuchAlgorithmException e) {
            throw new IllegalStateException("SHA-256 unavailable", e);
        }
    }

    private static final class CachedProbeConfig {
        final WeakReference<ProbeParameters> paramsRef;
        final ProbeConfig config;

        CachedProbeConfig(ProbeParameters params, ProbeConfig config) {
            this.paramsRef = new WeakReference<>(params);
            this.config = config;
        }
    }

    private static final class CachedLibraryTable {
        final byte[] contentHash;
        final LibraryTable table;

        CachedLibraryTable(byte[] contentHash, LibraryTable table) {
            this.contentHash = contentHash;
            this.table = table;
        }
    }
}
