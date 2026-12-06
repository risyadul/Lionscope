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
     * execution / worker) to its already-resolved {@link ProbeConfig} and {@link BoundaryIndex}. Uses reference
     * identity ({@code ==}) so fresh transform executions never reuse a stale config even if parameter values
     * compare equal, while the per-class {@code isInstrumentable} / {@code createClassVisitor} hot path performs
     * zero file I/O and zero {@link ProbeConfig} allocations.
     */
    private static final List<CachedProbeState> STATE_BY_PARAMS = new ArrayList<>();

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
        ResolvedProbeState state = resolveState();
        ProbeConfig.ClassProbePlan plan = state.config.resolveClassPlan(classData.getClassName());
        if (plan.isSkipped()) {
            return false;
        }
        if (plan.getDefaultClock() != ProbeClock.NONE) {
            return true;
        }
        return !state.boundaryIndex.matcherFor(classData).isEmpty();
    }

    @Override
    public ClassVisitor createClassVisitor(ClassContext classContext, ClassVisitor nextClassVisitor) {
        ClassData classData = classContext.getCurrentClassData();
        if (classData == null || LionscopePackages.isOwnSdkClass(classData.getClassName())) {
            return nextClassVisitor;
        }
        ResolvedProbeState state = resolveState();
        ProbeConfig.ClassProbePlan plan = state.config.resolveClassPlan(classData.getClassName());
        if (plan.isSkipped()) {
            return nextClassVisitor;
        }
        BoundaryIndex.BoundaryMatcher matcher = plan.isBoundaryPrecise()
                ? state.boundaryIndex.matcherFor(classData)
                : BoundaryIndex.BoundaryMatcher.EMPTY;
        if (plan.getDefaultClock() == ProbeClock.NONE && matcher.isEmpty()) {
            return nextClassVisitor;
        }
        int api = getInstrumentationContext().getApiVersion().get();
        return new ProbeClassVisitor(
                api,
                nextClassVisitor,
                plan.getDefaultClock(),
                matcher,
                state.config.getTrivialMaxInstructions(),
                state.config.getMaxInstructions(),
                state.config.isSkipComposable(),
                state.skipSentryRealCallConflict);
    }

    /**
     * Exposed for unit tests verifying per-transform caching avoids per-class file reads.
     *
     * @return total number of times {@code libraries.json} was read from disk
     */
    public static long getLibraryFileReadCountForTesting() {
        return LIBRARY_FILE_READS.get();
    }

    private ResolvedProbeState resolveState() {
        ProbeParameters params = getParameters().get();
        synchronized (STATE_BY_PARAMS) {
            for (int i = STATE_BY_PARAMS.size() - 1; i >= 0; i--) {
                ProbeParameters key = STATE_BY_PARAMS.get(i).paramsRef.get();
                if (key == params) {
                    return STATE_BY_PARAMS.get(i).state;
                }
            }
        }
        LibraryTable table = loadLibraryTable(params.getLibrariesFile().get().getAsFile());
        ProbeConfig builtConfig = new ProbeConfig(
                params.getScope().get(),
                params.getInclude().get(),
                params.getExclude().get(),
                params.getDeep().get(),
                params.getTrivialMaxInstructions().get(),
                params.getMaxInstructions().get(),
                params.getSkipComposable().get(),
                table);
        BoundaryIndex boundaryIndex = BoundaryIndex.forBootClasspath(params.getBootClasspath().getFiles());
        boolean skipSentryRealCallConflict = params.getSentryPluginApplied().getOrElse(false);
        ResolvedProbeState built = new ResolvedProbeState(builtConfig, boundaryIndex, skipSentryRealCallConflict);
        synchronized (STATE_BY_PARAMS) {
            for (Iterator<CachedProbeState> it = STATE_BY_PARAMS.iterator(); it.hasNext(); ) {
                ProbeParameters key = it.next().paramsRef.get();
                if (key == null) {
                    it.remove();
                } else if (key == params) {
                    return built;
                }
            }
            while (STATE_BY_PARAMS.size() >= MAX_CONFIG_CACHE_ENTRIES) {
                STATE_BY_PARAMS.remove(0);
            }
            STATE_BY_PARAMS.add(new CachedProbeState(params, built));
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

    private static final class ResolvedProbeState {
        final ProbeConfig config;
        final BoundaryIndex boundaryIndex;
        final boolean skipSentryRealCallConflict;

        ResolvedProbeState(ProbeConfig config, BoundaryIndex boundaryIndex, boolean skipSentryRealCallConflict) {
            this.config = config;
            this.boundaryIndex = boundaryIndex;
            this.skipSentryRealCallConflict = skipSentryRealCallConflict;
        }
    }

    private static final class CachedProbeState {
        final WeakReference<ProbeParameters> paramsRef;
        final ResolvedProbeState state;

        CachedProbeState(ProbeParameters params, ResolvedProbeState state) {
            this.paramsRef = new WeakReference<>(params);
            this.state = state;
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
