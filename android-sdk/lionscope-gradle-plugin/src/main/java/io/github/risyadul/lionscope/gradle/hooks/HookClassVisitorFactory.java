package io.github.risyadul.lionscope.gradle.hooks;

import com.android.build.api.instrumentation.AsmClassVisitorFactory;
import com.android.build.api.instrumentation.ClassContext;
import com.android.build.api.instrumentation.ClassData;
import io.github.risyadul.lionscope.gradle.LibraryTable;
import io.github.risyadul.lionscope.gradle.LionscopePackages;
import java.io.File;
import java.io.IOException;
import java.io.UncheckedIOException;
import java.util.List;
import org.objectweb.asm.ClassVisitor;

/**
 * Shared AGP {@link AsmClassVisitorFactory} for all Lionscope bytecode hooks (network, Room, Navigation,
 * and semantic hooks).
 *
 * <p>Kept strictly separate from the later method-probe pass (ADR 0005): method-probe skip lists and scopes
 * never apply here. Lionscope's own SDK packages are always excluded in {@link #isInstrumentable(ClassData)}
 * and defensively in {@link #createClassVisitor(ClassContext, ClassVisitor)}.
 */
public abstract class HookClassVisitorFactory implements AsmClassVisitorFactory<HookParameters> {

    /**
     * Per-factory-instance cache of the immutable {@code libraries.json} input for the current transform
     * execution. Marked {@code transient} so it is never serialized and never outlives a single transform
     * run across Gradle daemon builds.
     */
    private transient volatile CachedLibraryTable cachedLibraryTable;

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
        CachedLibraryTable cached = cachedLibraryTable;
        if (cached != null && cached.path.equals(path)) {
            return cached.table;
        }
        try {
            LibraryTable loaded = LibraryTable.readJson(file.toPath());
            cachedLibraryTable = new CachedLibraryTable(path, loaded);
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
}
