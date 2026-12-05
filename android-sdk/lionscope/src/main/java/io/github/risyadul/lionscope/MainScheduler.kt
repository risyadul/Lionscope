package io.github.risyadul.lionscope

import android.os.Handler

/** Main-thread task posting, behind an interface so trackers can be unit-tested without a Looper. */
internal interface MainScheduler {
    fun post(task: Runnable)
    fun postDelayed(task: Runnable, delayMs: Long)
}

internal class HandlerScheduler(private val handler: Handler) : MainScheduler {
    override fun post(task: Runnable) {
        handler.post(task)
    }

    override fun postDelayed(task: Runnable, delayMs: Long) {
        handler.postDelayed(task, delayMs)
    }
}

/** What the trackers need from the device link. */
internal interface LinkPort {
    /** True between the server's `welcome` and the end of that connection. */
    val isWelcomed: Boolean

    /** Protocol version agreed in the current connection's `welcome`; null while not welcomed. */
    val negotiatedVersion: Int?

    /**
     * True while the current connection is a v7 session whose welcome proved the server holds the link key
     * ([LinkProof]); set before the session listeners hear of the session. Network capture, mocks and live view edits
     * need it: anything else on the phone could listen on 8700 while no `adb reverse` maps it.
     */
    val isServerVerified: Boolean

    /** Counts welcomed connections (the current one's number): an answer must go out on its request's connection. */
    val connection: Int

    fun onScreen(ts: Long, screen: ScreenRef?, visit: Int? = null, monoNs: Long? = null)

    /** Re-enqueues the latest non-null screen on an already-welcomed link (used if deferred startup replay is skipped). */
    fun resendCurrentScreen() = Unit

    fun setForeground(foreground: Boolean)

    /** [listener] is called on a link thread; it must only hand off (e.g. post to the main thread). */
    fun addWelcomeListener(listener: (welcomed: Boolean) -> Unit)

    /**
     * Like [addWelcomeListener] but only for profiling sessions: true on a welcome whose mode is `session` (or on a
     * link below v5), false when such a link ends. Never fires for an `inspect`-mode link, which runs screens,
     * heartbeat and the Inspector only. Same threading rule.
     */
    fun addSessionListener(listener: (active: Boolean) -> Unit)

    /** v2 options from each `config` on a v2 link; called on a link thread, it must only hand off. */
    fun addConfigListener(listener: (SdkOptions) -> Unit)

    /** Each `inspect` request id on a v4 link; called on a link thread, it must only hand off. */
    fun addInspectListener(listener: (requestId: Int) -> Unit)

    /**
     * Each `setViewProperty` / `revertViewProperties` ([GatewayMessage.SetViewProperty], [GatewayMessage.RevertViewProperties])
     * on a v8 link; called on a link thread, it must only hand off.
     */
    fun addViewEditListener(listener: (GatewayMessage) -> Unit)

    /**
     * Queues a v2 message, encoded later on the link thread by [encode] (null = nothing to send). Dropped unless the
     * current connection negotiated v2, checked again when it is written. [sizeHint] ≈ its encoded length.
     */
    fun sendV2(sizeHint: Int, encode: () -> String?)

    /** [sendV2] for v3 messages: dropped unless the connection negotiated v3. */
    fun sendV3(sizeHint: Int, encode: () -> String?)

    /** [sendV2] for v4 messages: dropped unless the connection negotiated v4. */
    fun sendV4(sizeHint: Int, encode: () -> String?)

    /**
     * [sendV2] for v7 (network) messages: dropped unless the connection [isServerVerified], checked again when it is
     * written.
     */
    fun sendV7(sizeHint: Int, encode: () -> String?)

    /**
     * Each v7 `mocks` / `mock` line ([GatewayMessage.Mocks], [GatewayMessage.Mock]) of a server-verified link
     * ([isServerVerified]), in order, on the link's reader thread; it must only hand off or do a little
     * bookkeeping.
     */
    fun addMocksListener(listener: (GatewayMessage) -> Unit)
    /**
     * [sendV2] for v8 messages: dropped unless the connection negotiated v8. On a connection that is not
     * [isServerVerified], only a line of an [UnprovenType] is written; any other is held back.
     */
    fun sendV8(sizeHint: Int, encode: () -> String?)

    /** [sendV2] for v10 messages: dropped unless the connection negotiated v10. */
    fun sendV10(sizeHint: Int, encode: () -> String?)

    /**
     * Each v11 `storageList` / `storageRead` / `storageWrite` ([GatewayMessage.StorageList] …) on a link negotiated at
     * v11; called on a link thread, it must only hand off (the listener checks the link proof and the consent).
     */
    fun addStorageListener(listener: (GatewayMessage) -> Unit)

    /** [sendV8] for v11 messages: dropped unless the connection negotiated v11; held back without the link proof. */
    fun sendV11(sizeHint: Int, encode: () -> String?)

    /** [sendV2] for v15 messages: dropped unless the connection negotiated v15. */
    fun sendV15(sizeHint: Int, encode: () -> String?) = Unit

    /**
     * [sendV8] for v16 messages (`spans`, `methodStats`): dropped unless the connection negotiated v16 and
     * [isServerVerified] (held back without the link proof).
     */
    fun sendV16(sizeHint: Int, encode: () -> String?) = Unit

    /**
     * Closes the current connection (the link connects again by itself), as when the network breaks. Only for
     * runtime proofs ([StorageTestHooks.disconnectAfterNextCommit]).
     */
    fun dropConnection() = Unit
}
