package io.github.risyadul.lionscope.hooks;

/** Release no-op ABI stub for Glide and Coil image-loader semantic hooks. */
public final class ImageHooks {

    private ImageHooks() {}

    /** No-op in release builds. */
    public static void onGlideBuild(Object glideBuilder) {}

    /** No-op in release builds. */
    public static void onGlideRequestStarted(Object request, Object target, Object model) {}

    /** No-op in release builds. */
    public static void onGlideRequestCancelled(Object request, Object target) {}

    /** Returns {@code existingFactory} unchanged in release builds. */
    public static Object wrapCoil2EventListenerFactory(Object existingFactory) {
        return existingFactory;
    }

    /** Returns {@code existingFactory} unchanged in release builds. */
    public static Object wrapCoil3EventListenerFactory(Object existingFactory) {
        return existingFactory;
    }
}
