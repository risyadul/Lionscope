package io.github.risyadul.lionscope.hooks;

import io.github.risyadul.lionscope.Coil2ImageTracker;
import io.github.risyadul.lionscope.Coil3ImageTracker;
import io.github.risyadul.lionscope.GlideImageTracker;
import io.github.risyadul.lionscope.SemanticHookSupport;

/**
 * Runtime ABI target for Glide 4.x, Coil 2.x, and Coil 3.x image-loader builder hooks (ADR 0005, issue #82).
 *
 * <p>Keeps public signatures free of Glide and Coil types so both libraries remain {@code compileOnly} and are
 * loaded lazily only when their respective hook runs. Contains all non-{@link VirtualMachineError} failures so
 * profiling can never crash image loading.
 */
public final class ImageHooks {

    private ImageHooks() {}

    /** Called at entry of {@code com.bumptech.glide.GlideBuilder.build(...)} to add Lionscope's global request listener. */
    public static void onGlideBuild(Object glideBuilder) {
        if (glideBuilder == null) {
            return;
        }
        try {
            GlideImageTracker.onGlideBuild(glideBuilder);
        } catch (VirtualMachineError e) {
            throw e;
        } catch (Throwable t) {
            SemanticHookSupport.logHookFailure("glide-build", t);
        }
    }

    /**
     * Called at entry of {@code com.bumptech.glide.request.SingleRequest.experimentalNotifyRequestStarted(Object)}
     * (Glide 4.13+, strictly after the {@code COMPLETE} fast-return) to bind a start timestamp to
     * {@code (request, target)} identity.
     */
    public static void onGlideRequestStarted(Object request, Object target, Object model) {
        if (request == null || target == null) {
            return;
        }
        try {
            GlideImageTracker.onRequestStarted(request, target, model);
        } catch (VirtualMachineError e) {
            throw e;
        } catch (Throwable t) {
            SemanticHookSupport.logHookFailure("glide-start", t);
        }
    }

    /**
     * Called at entry of {@code com.bumptech.glide.request.SingleRequest.cancel()} (invoked by {@code clear()} and
     * {@code pause()}) to drop any pending start bound to {@code (request, target)}.
     */
    public static void onGlideRequestCancelled(Object request, Object target) {
        if (request == null || target == null) {
            return;
        }
        try {
            GlideImageTracker.onRequestCancelled(request, target);
        } catch (VirtualMachineError e) {
            throw e;
        } catch (Throwable t) {
            SemanticHookSupport.logHookFailure("glide-cancel", t);
        }
    }

    /**
     * Composes Lionscope's Coil 2 {@code EventListener.Factory} with {@code existingFactory} inside
     * {@code coil.ImageLoader.Builder.build()}.
     */
    public static Object wrapCoil2EventListenerFactory(Object existingFactory) {
        try {
            return Coil2ImageTracker.wrapEventListenerFactory(existingFactory);
        } catch (VirtualMachineError e) {
            throw e;
        } catch (Throwable t) {
            SemanticHookSupport.logHookFailure("coil2-build", t);
            return existingFactory;
        }
    }

    /**
     * Composes Lionscope's Coil 3 {@code EventListener.Factory} with {@code existingFactory} inside
     * {@code coil3.ImageLoader.Builder.build()}.
     */
    public static Object wrapCoil3EventListenerFactory(Object existingFactory) {
        try {
            return Coil3ImageTracker.wrapEventListenerFactory(existingFactory);
        } catch (VirtualMachineError e) {
            throw e;
        } catch (Throwable t) {
            SemanticHookSupport.logHookFailure("coil3-build", t);
            return existingFactory;
        }
    }
}
