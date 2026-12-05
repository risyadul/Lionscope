package io.github.risyadul.lionscope.gradle.hooks;

/**
 * Stack and return-value contract for an injected method exit hook ({@link ExitHookSpec}).
 */
public enum ExitHookMode {
    /**
     * Non-void method whose return value is passed to the static hook and replaced by the hook's return
     * value before {@code xRETURN} (e.g. {@code OkHttpClient.interceptors()}).
     */
    TRANSFORM_RETURN,

    /**
     * Non-void method whose return value is duplicated and passed to a {@code void} static hook, leaving the
     * original return value intact for {@code xRETURN} (e.g. {@code RoomDatabase.Builder.build()}).
     */
    OBSERVE_RETURN,

    /**
     * Void method or constructor ({@code <init>}) that invokes a {@code void} static hook before normal
     * {@code RETURN} (e.g. {@code NavController.<init>}). Never invoked on {@code ATHROW}.
     */
    VOID_EXIT
}
