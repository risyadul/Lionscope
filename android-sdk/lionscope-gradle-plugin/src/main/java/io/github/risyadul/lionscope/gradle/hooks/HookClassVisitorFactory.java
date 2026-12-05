package io.github.risyadul.lionscope.gradle.hooks;

import com.android.build.api.instrumentation.AsmClassVisitorFactory;
import com.android.build.api.instrumentation.ClassContext;
import com.android.build.api.instrumentation.ClassData;
import io.github.risyadul.lionscope.gradle.LibraryTable;
import io.github.risyadul.lionscope.gradle.LionscopePackages;
import java.io.File;
import java.io.IOException;
import java.io.UncheckedIOException;
import java.lang.ref.ReferenceQueue;
import java.lang.ref.WeakReference;
import java.util.List;
import java.util.concurrent.ConcurrentHashMap;
import org.objectweb.asm.ClassVisitor;

/**
 * Shared AGP {@link AsmClassVisitorFactory} for all Lionscope bytecode hooks (network, Room, Navigation,
 * and semantic hooks).
 *
 * <p>Kept strictly separate from the later method-probe pass (ADR 0005): method-probe skip lists and scopes
 * never apply here. Lionscope's own SDK packages are always excluded in {@link #isInstrumentable(ClassData)}
 * and defensively in {@link #createClassVisitor(ClassContext, ClassVisitor)}.
 *
 * <p>Declares zero instance fields so Gradle treats the decorated factory as a pure managed type that can
 * be isolated cleanly by AGP's {@code AsmClassesTransform} and {@code TransformClassesWithAsmTask} workers.
 */
public abstract class HookClassVisitorFactory implements AsmClassVisitorFactory<HookParameters> {

    /**
     * Per-factory-instance cache of the immutable {@code libraries.json} input for the current transform
     * execution, stored statically via weak identity keys so {@code HookClassVisitorFactory} declares no
     * instance fields (required for Gradle managed-type isolation across AGP 8.0–9.x) while ensuring a fresh
     * factory instance always re-reads updated {@code libraries.json} files.
     */
    private static final FactoryTableCache TABLE_CACHE = new FactoryTableCache();

    /**
     * Returns the {@link HookRegistry} used by this factory. Subclasses in tests may override this to
     * exercise custom hooks through the full factory lifecycle.
     *
     * @return hook registry
     */
    protected HookRegistry hookRegistry() {
        return HookRegistry.defaultRegistry();
    }

    @Override
    public boolean isInstrumentable(ClassData classData) {
        if (classData == null || LionscopePackages.isOwnSdkClass(classData.getClassName())) {
            return false;
        }
        List<ClassHook> hooks = hookRegistry().getHooks();
        if (hooks.isEmpty()) {
            return false;
        }
        HookConfig config = resolveConfig();
        for (ClassHook hook : hooks) {
            if (hook.isEnabled(config) && hook.matchesClass(classData, config)) {
                return true;
            }
        }
        return false;
    }

    @Override
    public ClassVisitor createClassVisitor(ClassContext classContext, ClassVisitor nextClassVisitor) {
        ClassData classData = classContext.getCurrentClassData();
        if (classData == null || LionscopePackages.isOwnSdkClass(classData.getClassName())) {
            return nextClassVisitor;
        }
        List<ClassHook> hooks = hookRegistry().getHooks();
        if (hooks.isEmpty()) {
            return nextClassVisitor;
        }
        HookConfig config = resolveConfig();
        int api = getInstrumentationContext().getApiVersion().get();
        ClassVisitor current = nextClassVisitor;
        // Wrap in reverse order so the first registered hook sees instructions first.
        for (int i = hooks.size() - 1; i >= 0; i--) {
            ClassHook hook = hooks.get(i);
            if (hook.isEnabled(config) && hook.matchesClass(classData, config)) {
                current = hook.createClassVisitor(api, current, classContext, config);
            }
        }
        return current;
    }

    private HookConfig resolveConfig() {
        HookParameters params = getParameters().get();
        LibraryTable table = loadLibraryTable(params.getLibrariesFile().get().getAsFile());
        return new HookConfig(
                params.getNetworkOkhttp().get(),
                params.getNetworkHttpUrlConnection().get(),
                params.getUrlOpenConnection().get(),
                params.getUrlOpenConnectionProxy().get(),
                params.getUrlOpenStream().get(),
                params.getNetworkExcludePackages().get(),
                params.getNetworkExcludeHosts().get(),
                params.getStorageAutoRegister().get(),
                params.getNavigationAutoTrack().get(),
                params.getSemanticSqlite().get(),
                params.getSemanticInflate().get(),
                params.getSemanticImages().get(),
                table);
    }

    private LibraryTable loadLibraryTable(File file) {
        if (file == null || !file.isFile()) {
            return LibraryTable.empty();
        }
        String path = file.getAbsolutePath();
        CachedLibraryTable cached = TABLE_CACHE.get(this);
        if (cached != null && cached.path.equals(path)) {
            return cached.table;
        }
        try {
            LibraryTable loaded = LibraryTable.readJson(file.toPath());
            TABLE_CACHE.put(this, new CachedLibraryTable(path, loaded));
            return loaded;
        } catch (IOException e) {
            throw new UncheckedIOException("Failed to read Lionscope library table: " + file, e);
        }
    }

    private static final class CachedLibraryTable {
        final String path;
        final LibraryTable table;

        CachedLibraryTable(String path, LibraryTable table) {
            this.path = path;
            this.table = table;
        }
    }

    private static final class FactoryTableCache {
        private final ConcurrentHashMap<IdentityKey, CachedLibraryTable> entries = new ConcurrentHashMap<>();
        private final ReferenceQueue<HookClassVisitorFactory> queue = new ReferenceQueue<>();

        CachedLibraryTable get(HookClassVisitorFactory factory) {
            return entries.get(new LookupKey(factory));
        }

        void put(HookClassVisitorFactory factory, CachedLibraryTable value) {
            expungeStale();
            entries.put(new WeakFactoryKey(factory, queue), value);
        }

        private void expungeStale() {
            Object stale;
            while ((stale = queue.poll()) != null) {
                if (stale instanceof WeakFactoryKey key) {
                    entries.remove(key);
                }
            }
        }

        private interface IdentityKey {
            HookClassVisitorFactory referent();
        }

        private static final class LookupKey implements IdentityKey {
            private final HookClassVisitorFactory target;
            private final int hash;

            LookupKey(HookClassVisitorFactory target) {
                this.target = target;
                this.hash = System.identityHashCode(target);
            }

            @Override
            public HookClassVisitorFactory referent() {
                return target;
            }

            @Override
            public int hashCode() {
                return hash;
            }

            @Override
            public boolean equals(Object other) {
                return this == other || (other instanceof IdentityKey key && key.referent() == target);
            }
        }

        private static final class WeakFactoryKey extends WeakReference<HookClassVisitorFactory>
                implements IdentityKey {
            private final int hash;

            WeakFactoryKey(HookClassVisitorFactory target, ReferenceQueue<HookClassVisitorFactory> queue) {
                super(target, queue);
                this.hash = System.identityHashCode(target);
            }

            @Override
            public HookClassVisitorFactory referent() {
                return get();
            }

            @Override
            public int hashCode() {
                return hash;
            }

            @Override
            public boolean equals(Object other) {
                if (this == other) {
                    return true;
                }
                if (!(other instanceof IdentityKey key)) {
                    return false;
                }
                HookClassVisitorFactory mine = get();
                return mine != null && mine == key.referent();
            }
        }
    }
}
