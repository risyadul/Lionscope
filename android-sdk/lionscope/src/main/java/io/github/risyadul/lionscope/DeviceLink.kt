package io.github.risyadul.lionscope

import android.util.Log
import java.io.BufferedWriter
import java.io.IOException
import java.io.OutputStreamWriter
import java.net.InetSocketAddress
import java.net.Socket
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicLong
import java.util.concurrent.locks.ReentrantLock
import kotlin.concurrent.withLock

/**
 * Keeps one NDJSON TCP connection to the Lionscope gateway (127.0.0.1:8700 via `adb reverse`), retrying per
 * [ReconnectPolicy]. Producers call [send] / [onScreen] from any thread; nothing here blocks or throws into them.
 * [helloLine] gets the connection's fresh nonce ([newNonce]); [linkKey] is the key held when a welcome arrives.
 */
internal class DeviceLink(
    private val helloLine: (nonce: String) -> String,
    private val host: String = "127.0.0.1",
    private val port: Int = DEVICE_LINK_PORT,
    private val clock: () -> Long = System::currentTimeMillis,
    private val policy: ReconnectPolicy = ReconnectPolicy(clock()),
    private val queue: OutboundQueue<Any> = OutboundQueue(sizeOf = ::sizeHint),
    private val heartbeatIntervalMs: Long = HEARTBEAT_INTERVAL_MS,
    private val linkKey: () -> ByteArray? = { LinkKey.current },
    private val newNonce: () -> String = LinkProof::newNonce,
    private val withheld: WithheldMessages = WithheldMessages(),
    private val nanoTime: () -> Long = System::nanoTime,
    private val suppressV16ScreenResend: () -> Boolean = { false },
) : LinkPort {
    /** True while a socket is open; items sent while disconnected are discarded (not counted as drops). */
    @Volatile
    var isConnected = false
        private set

    @Volatile
    override var isWelcomed = false
        private set

    /**
     * Protocol version agreed in `welcome` (clamped to what this SDK speaks); null until welcomed and after each
     * disconnect. Message types newer than this must not be sent.
     */
    @Volatile
    override var negotiatedVersion: Int? = null
        private set

    @Volatile
    override var connection = 0
        private set

    /** True while the current connection is a profiling session (not an `inspect`-only link). */
    @Volatile
    var isSession = false
        private set

    /** True while the current connection is a v7 session whose welcome carried a valid link proof. */
    @Volatile
    override var isServerVerified = false
        private set

    @Volatile
    private var currentScreen: ScreenEvent? = null

    @Volatile
    private var loggedState = LinkState.DISCONNECTED

    private val stateLock = ReentrantLock()
    private val stateChanged = stateLock.newCondition()
    private val sessionFlag = java.util.concurrent.atomic.AtomicBoolean(false)

    private val welcomeListeners = CopyOnWriteArrayList<(Boolean) -> Unit>()
    private val sessionListeners = CopyOnWriteArrayList<(Boolean) -> Unit>()
    private val configListeners = CopyOnWriteArrayList<(SdkOptions) -> Unit>()
    private val inspectListeners = CopyOnWriteArrayList<(Int) -> Unit>()
    private val mocksListeners = CopyOnWriteArrayList<(GatewayMessage) -> Unit>()
    private val viewEditListeners = CopyOnWriteArrayList<(GatewayMessage) -> Unit>()
    private val storageListeners = CopyOnWriteArrayList<(GatewayMessage) -> Unit>()

    fun start() {
        val thread = Thread(::runForever, "lionscope-link")
        thread.isDaemon = true
        thread.start()
    }

    fun send(line: String) {
        if (isConnected) queue.offer(line)
    }

    override fun sendV2(sizeHint: Int, encode: () -> String?) {
        if (isConnected && speaksV2()) queue.offer(V2Item(sizeHint, encode = encode))
    }

    override fun sendV3(sizeHint: Int, encode: () -> String?) {
        if (isConnected && speaks(negotiatedVersion, DEVICE_PROTOCOL_V3)) {
            queue.offer(V2Item(sizeHint, DEVICE_PROTOCOL_V3, encode))
        }
    }

    override fun sendV4(sizeHint: Int, encode: () -> String?) {
        if (isConnected && speaks(negotiatedVersion, DEVICE_PROTOCOL_V4)) {
            queue.offer(V2Item(sizeHint, DEVICE_PROTOCOL_V4, encode))
        }
    }

    override fun sendV7(sizeHint: Int, encode: () -> String?) {
        if (!isConnected || !speaks(negotiatedVersion, DEVICE_PROTOCOL_V7)) return
        // Checked again when written (encode): the item may end up on a later connection without the proof.
        if (isServerVerified) queue.offer(V2Item(sizeHint, DEVICE_PROTOCOL_V7, encode)) else withheld.add(connection)
    }

    override fun sendV8(sizeHint: Int, encode: () -> String?) {
        if (isConnected && speaks(negotiatedVersion, DEVICE_PROTOCOL_V8)) {
            queue.offer(V2Item(sizeHint, DEVICE_PROTOCOL_V8, encode))
        }
    }

    override fun sendV10(sizeHint: Int, encode: () -> String?) {
        if (isConnected && speaks(negotiatedVersion, DEVICE_PROTOCOL_V10)) {
            queue.offer(V2Item(sizeHint, DEVICE_PROTOCOL_V10, encode))
        }
    }

    override fun sendV11(sizeHint: Int, encode: () -> String?) {
        if (isConnected && speaks(negotiatedVersion, DEVICE_PROTOCOL_V11)) {
            queue.offer(V2Item(sizeHint, DEVICE_PROTOCOL_V11, encode))
        }
    }

    override fun sendV15(sizeHint: Int, encode: () -> String?) {
        if (isConnected && speaks(negotiatedVersion, DEVICE_PROTOCOL_V15)) {
            queue.offer(V2Item(sizeHint, DEVICE_PROTOCOL_V15, encode))
        }
    }

    override fun sendV16(sizeHint: Int, encode: () -> String?) {
        if (!isConnected || !speaks(negotiatedVersion, DEVICE_PROTOCOL_V16)) return
        if (isServerVerified) queue.offer(V2Item(sizeHint, DEVICE_PROTOCOL_V16, encode)) else withheld.add(connection)
    }

    /** Records the top screen (re-sent after every reconnect); encoding happens on the link thread. */
    override fun onScreen(ts: Long, screen: ScreenRef?, visit: Int?, monoNs: Long?) {
        val event = ScreenEvent(ts, screen, visit, monoNs)
        currentScreen = event
        if (isConnected) queue.offer(event)
    }

    override fun resendCurrentScreen() {
        val event = currentScreen ?: return
        if (event.screen != null && isConnected && isWelcomed) {
            queue.offer(stampedScreenResend(event))
        }
    }

    private fun stampedScreenResend(event: ScreenEvent): ScreenEvent =
        ScreenEvent(clock(), event.screen, event.visit, nanoTime())

    override fun setForeground(foreground: Boolean) = stateLock.withLock {
        policy.onForeground(foreground, clock())
        stateChanged.signalAll()
    }

    override fun addWelcomeListener(listener: (welcomed: Boolean) -> Unit) {
        welcomeListeners.add(listener)
    }

    override fun addSessionListener(listener: (active: Boolean) -> Unit) {
        sessionListeners.add(listener)
    }

    override fun addConfigListener(listener: (SdkOptions) -> Unit) {
        configListeners.add(listener)
    }

    override fun addInspectListener(listener: (requestId: Int) -> Unit) {
        inspectListeners.add(listener)
    }

    override fun addMocksListener(listener: (GatewayMessage) -> Unit) {
        mocksListeners.add(listener)
    }

    override fun addViewEditListener(listener: (GatewayMessage) -> Unit) {
        viewEditListeners.add(listener)
    }

    override fun addStorageListener(listener: (GatewayMessage) -> Unit) {
        storageListeners.add(listener)
    }

    private fun speaksV2(): Boolean = speaksV2(negotiatedVersion)

    /** The connection being run ([connectOnce]), for [dropConnection]. */
    @Volatile
    private var current: Session? = null

    override fun dropConnection() {
        current?.close()
    }

    private fun runForever() {
        try {
            lowerThreadPriority()
            while (true) {
                parkWhileBackgrounded()
                logState(connectOnce())
                sleepBeforeRetry()
            }
        } catch (e: InterruptedException) {
            // Process is going away.
        } catch (t: Throwable) {
            // Never let SDK failures reach the app's uncaught-exception handler.
            Log.w(LOG_TAG, "Lionscope link stopped: ${t.javaClass.simpleName}")
        }
    }

    /** Blocks (no polling) while the app has been in the background long enough; [setForeground] wakes it. */
    private fun parkWhileBackgrounded() = stateLock.withLock {
        while (policy.shouldPark(clock())) stateChanged.await()
    }

    private fun sleepBeforeRetry() = stateLock.withLock {
        stateChanged.await(policy.nextDelayMs(clock()), TimeUnit.MILLISECONDS)
    }

    /** Runs one connection attempt to completion and returns the state it ended in. */
    private fun connectOnce(): LinkState {
        val socket = Socket()
        val session = Session(socket, newNonce())
        current = session
        try {
            socket.connect(InetSocketAddress(host, port), CONNECT_TIMEOUT_MS)
            socket.tcpNoDelay = true
            queue.clear()
            withheld.startConnection()
            isConnected = true
            GatewayReader(socket.getInputStream(), onMessage = session::onMessage, onClosed = session::onReaderClosed).start()
            pump(session, BufferedWriter(OutputStreamWriter(socket.getOutputStream(), Charsets.UTF_8), WRITE_BUFFER))
        } catch (e: IOException) {
            // Connection refused / reset / closed: handled by the retry loop.
        } catch (e: RuntimeException) {
            // e.g. SecurityException without the INTERNET permission.
        } finally {
            current = null
            isConnected = false
            session.close()
            negotiatedVersion = null
            isServerVerified = false
            if (session.welcomed) setWelcomed(false)
            if (isSession) setSession(false)
            withheld.endConnection(connection)
        }
        val reason = session.byeReason
        return if (reason != null) LinkState.bye(reason) else LinkState.DISCONNECTED
    }

    private fun pump(session: Session, out: BufferedWriter) {
        out.writeLine(helloLine(session.nonce))
        // Before `welcome` no version is agreed: a destination waits for it, so a v6 server gets its real kind.
        // Non-destination screens still go out stamped at `clock()` so links older than v16 keep their pre-#76 wire
        // order; v16 servers upgrade this open pre-welcome visit in place when the post-welcome visit id arrives.
        currentScreen?.screen?.takeIf { it.kind != ScreenKind.DESTINATION }?.let {
            out.writeLine(DeviceMessages.screen(clock(), it, negotiatedVersion = null))
        }
        out.flush()
        val batch = ArrayList<Any>(DRAIN_BATCH)
        var nextHeartbeat = clock() + heartbeatIntervalMs
        val onWithheld = { withheld.add(connection) }
        var lastSentScreenEvent: ScreenEvent? = null
        while (!session.closed) {
            val waitMs = if (session.draining) 0L else (nextHeartbeat - clock()).coerceAtLeast(0)
            queue.drainTo(batch, DRAIN_BATCH, waitMs)
            if (session.closed) return
            for (item in batch) {
                if (item is ScreenEvent && item === lastSentScreenEvent) continue
                encode(item, negotiatedVersion, isServerVerified, onWithheld)?.let {
                    if (item is ScreenEvent) lastSentScreenEvent = item
                    out.writeLine(it)
                }
            }
            val drained = batch.size
            batch.clear()
            if (session.draining) {
                out.flush()
                if (drained < DRAIN_BATCH) {
                    session.close()
                    return
                }
                continue
            }
            val now = clock()
            if (now >= nextHeartbeat) {
                val anchor = if (speaks(negotiatedVersion, DEVICE_PROTOCOL_V16)) ClockAnchor(nanoTime(), now) else null
                out.writeLine(DeviceMessages.heartbeat(now, queue.takeDropped(), anchor, negotiatedVersion))
                nextHeartbeat = now + heartbeatIntervalMs
            }
            out.flush()
        }
    }


    private fun BufferedWriter.writeLine(line: String) {
        write(line)
        write('\n'.code)
    }

    private fun setWelcomed(welcomed: Boolean) {
        isWelcomed = welcomed
        dispatch(welcomeListeners, welcomed)
    }

    private fun setSession(active: Boolean) {
        if (!sessionFlag.compareAndSet(!active, active)) return
        isSession = active
        dispatch(sessionListeners, active)
    }

    private fun <T> dispatch(listeners: List<(T) -> Unit>, value: T) {
        for (listener in listeners) {
            try {
                listener(value)
            } catch (e: Exception) {
                // A failing listener must not take the link down.
            }
        }
    }

    @Synchronized
    private fun logState(state: LinkState) {
        if (state == loggedState) return
        loggedState = state
        Log.i(LOG_TAG, state.message)
    }

    /** One connection; [nonce] is the link proof challenge sent in its hello. */
    private inner class Session(private val socket: Socket, val nonce: String) {
        @Volatile
        var closed = false
            private set

        @Volatile
        var welcomed = false
            private set

        @Volatile
        var byeReason: String? = null
            private set

        @Volatile
        var draining = false
            private set

        fun onMessage(message: GatewayMessage) {
            when (message) {
                is GatewayMessage.Welcome -> onWelcome(message)
                is GatewayMessage.Bye -> {
                    byeReason = message.reason
                    // Flush session-end listeners (e.g. pending HttpURLConnection responses) while the link can still
                    // enqueue frames, then drain the outbound queue before closing the socket.
                    if (isSession) setSession(false)
                    requestGracefulClose()
                }
                is GatewayMessage.Config -> onConfig(message.options)
                is GatewayMessage.Inspect -> onInspect(message.requestId)
                is GatewayMessage.Mocks, is GatewayMessage.Mock -> onMocks(message)
                is GatewayMessage.SetViewProperty, is GatewayMessage.RevertViewProperties -> onViewEdit(message)
                is GatewayMessage.StorageList, is GatewayMessage.StorageRead, is GatewayMessage.StorageWrite, is GatewayMessage.StorageQuery -> onStorage(message)
            }
        }

        /** Ignored before `welcome`, after close, and on links that are not server-verified (v7 sessions only). */
        @Synchronized
        private fun onMocks(message: GatewayMessage) {
            if (!welcomed || closed || !isServerVerified || !speaks(negotiatedVersion, DEVICE_PROTOCOL_V7)) return
            dispatch(mocksListeners, message)
        }

        /** Ignored before `welcome`, after close, and on a link negotiated below v8. */
        @Synchronized
        private fun onViewEdit(message: GatewayMessage) {
            if (!welcomed || closed || !speaks(negotiatedVersion, DEVICE_PROTOCOL_V8)) return
            dispatch(viewEditListeners, message)
        }

        /** Ignored before `welcome`, after close, and on a link negotiated below v11. */
        @Synchronized
        private fun onStorage(message: GatewayMessage) {
            if (!welcomed || closed || !speaks(negotiatedVersion, DEVICE_PROTOCOL_V11)) return
            dispatch(storageListeners, message)
        }

        /** Ignored before `welcome`, after close, and on a link negotiated below v4. */
        @Synchronized
        private fun onInspect(requestId: Int) {
            if (!welcomed || closed || !speaks(negotiatedVersion, DEVICE_PROTOCOL_V4)) return
            dispatch(inspectListeners, requestId)
        }

        /** Ignored before `welcome`, after close, and on a link negotiated below v2. */
        @Synchronized
        private fun onConfig(options: SdkOptions) {
            if (!welcomed || closed || !speaksV2()) return
            dispatch(configListeners, options)
        }

        /** Synchronized with [close] so a late welcome can never outlive its connection. */
        @Synchronized
        private fun onWelcome(welcome: GatewayMessage.Welcome) {
            if (welcomed || closed) return
            welcomed = true
            connection++
            // Nothing below MIN exists while MIN is 1. Once MIN > 1, a welcome below MIN must close the link
            // (unsupported server) instead of being clamped up.
            val version = welcome.protocolVersion.coerceIn(MIN_DEVICE_PROTOCOL_VERSION, DEVICE_PROTOCOL_VERSION)
            negotiatedVersion = version
            // `mode` exists from v5 on; below it every welcome is a session.
            val session = !(welcome.inspectOnly && speaks(version, DEVICE_PROTOCOL_V5))
            stateLock.withLock { policy.onWelcome(clock()) }
            val latestScreen = currentScreen
            if (!speaks(version, DEVICE_PROTOCOL_V16)) {
                latestScreen?.screen?.takeIf { it.kind == ScreenKind.DESTINATION }?.let {
                    queue.offer(ScreenEvent(clock(), it))
                }
            }
            logState(LinkState.CONNECTED)
            setWelcomed(true)
            if (!session) {
                if (speaks(version, DEVICE_PROTOCOL_V16) && latestScreen?.screen != null) {
                    queue.offer(stampedScreenResend(latestScreen))
                }
                return
            }
            // Before the session listeners run: network capture and timeline recorder follow this.
            isServerVerified = speaks(version, DEVICE_PROTOCOL_V7) && isProven(welcome)
            if (speaks(version, DEVICE_PROTOCOL_V16) && latestScreen?.screen != null) {
                val deferToStartupReplay = isServerVerified && suppressV16ScreenResend()
                if (!deferToStartupReplay) {
                    queue.offer(stampedScreenResend(latestScreen))
                }
            }
            setSession(true)
        }

        /** The welcome's proof over this connection's nonce, as sent (its `protocolVersion`), with the key held now. */
        private fun isProven(welcome: GatewayMessage.Welcome): Boolean = try {
            LinkProof.verifySession(linkKey(), nonce, welcome.protocolVersion, welcome.proof)
        } catch (e: Exception) {
            // No HMAC on this device, or a key it refuses: network stays off.
            false
        }

        @Synchronized
        fun requestGracefulClose() {
            if (closed || draining) return
            draining = true
            queue.wake()
        }

        fun onReaderClosed() {
            if (draining) {
                queue.wake()
                return
            }
            close()
        }

        @Synchronized
        fun close() {
            if (closed) return
            closed = true
            try {
                socket.close()
            } catch (e: IOException) {
                // Already closed.
            }
            queue.wake()
        }
    }

    /** A screen change waiting to be encoded on the link thread. */
    private class ScreenEvent(
        val ts: Long,
        val screen: ScreenRef?,
        val visit: Int? = null,
        val monoNs: Long? = null,
    ) {
        constructor(ts: Long, screen: ScreenRef?) : this(ts, screen, null, null)
    }

    /**
     * A message of v2 or later ([minVersion]), encoded on the link thread only if the connection it ends up on
     * negotiated at least [minVersion] (and, from v7 on, has the link proof or encodes an [UnprovenType]: [encode]).
     */
    internal class V2Item(val sizeHint: Int, val minVersion: Int = DEVICE_PROTOCOL_V2, val encode: () -> String?)

    internal companion object {
        const val CONNECT_TIMEOUT_MS = 1_000
        const val HEARTBEAT_INTERVAL_MS = 5_000L
        const val DRAIN_BATCH = 64
        const val WRITE_BUFFER = 16 * 1024
        const val SCREEN_SIZE_HINT = 256

        fun sizeHint(item: Any): Int = when (item) {
            is String -> item.length
            is V2Item -> item.sizeHint
            else -> SCREEN_SIZE_HINT
        }

        fun speaksV2(negotiatedVersion: Int?): Boolean = speaks(negotiatedVersion, DEVICE_PROTOCOL_V2)

        fun speaks(negotiatedVersion: Int?, version: Int): Boolean = (negotiatedVersion ?: 0) >= version

        /**
         * The line to write for a queued [item], or null. A v2 item can have been queued for an earlier connection
         * (the offer raced a reconnect); on a connection negotiated below its version, or not welcomed yet, it is
         * dropped here. An item of v7 or later needs a [networkAuthenticated] connection (the link proof) unless its
         * line is of a type in [UnprovenType]: anything else is withheld ([onWithheld], never with its payload),
         * whichever send call queued it, so a type nobody classified stays off a link without the proof. A failing
         * v2 encoder drops that one message, never the connection.
         */
        fun encode(
            item: Any,
            negotiatedVersion: Int?,
            networkAuthenticated: Boolean = false,
            onWithheld: () -> Unit = {},
        ): String? = when (item) {
            // A destination queued before `welcome` is offered again once the version is agreed (see onWelcome).
            is ScreenEvent -> if (item.screen?.kind == ScreenKind.DESTINATION && negotiatedVersion == null) {
                null
            } else {
                DeviceMessages.screen(item.ts, item.screen, negotiatedVersion, item.visit, item.monoNs)
            }
            is V2Item -> when {
                !speaks(negotiatedVersion, item.minVersion) -> null
                item.minVersion < DEVICE_PROTOCOL_V7 || networkAuthenticated -> encodeContained(item)
                else -> encodeUnproven(item, onWithheld)
            }
            else -> item.toString()
        }

        /** [item] (v7 or later) on a connection without the link proof: only a line of an [UnprovenType] goes out. */
        private fun encodeUnproven(item: V2Item, onWithheld: () -> Unit): String? {
            // v7 is the network inspector's version: none of it goes out unproven, so it is not even encoded.
            val line = if (item.minVersion == DEVICE_PROTOCOL_V7) null else encodeContained(item) ?: return null
            if (line != null && UnprovenType.allows(line)) return line
            onWithheld()
            return null
        }

        private fun encodeContained(item: V2Item): String? = try {
            item.encode()
        } catch (t: Throwable) {
            if (isFatal(t)) throw t
            null
        }
    }
}

/**
 * Message types of device protocol v8 or later that may be written on a link without the link proof
 * ([LinkPort.isServerVerified]: no key reached the app, or the welcome's proof did not match it). Every other line of
 * v7 or later needs the proof, whichever send call queued it ([DeviceLink.encode]): network capture never goes out
 * unproven, and neither does a type nobody has listed here (fail-closed). A type belongs here only if its line
 * carries nothing of the app's network traffic and nothing more than the profiling messages below v7 (stalls,
 * layouts, Inspector snapshots) already send on any link, and if sending it changes nothing in the app.
 */
internal enum class UnprovenType(val wire: String) {
    /**
     * The answer to a live edit: `requestId`, `ok`, `error`, `liveEdits` (DeviceMessages.viewPropertyResult). Without
     * the proof every edit is refused `unauthenticated` before any view is touched (ViewEditRequests.answer); the
     * answer tells the server so, instead of leaving it to wait for the edit to time out.
     */
    VIEW_PROPERTY_RESULT("viewPropertyResult"),

    /**
     * A saved-state report (v10, DeviceMessages.savedState): Activity and screen name, sizes, and the largest Bundle
     * keys with credential-looking ones redacted. Profiling data like a stall's stack or an Inspector snapshot, which
     * any link gets; it is sent on the Activity's own save, never on the server's request.
     */
    SAVED_STATE("savedState"),

    /**
     * The Activity objects alive in the app (v10, DeviceMessages.liveActivities): each one's number, class name and
     * the number of the instance it replaced. Less than `screen` (v1), which names the Activity on top on any link;
     * sent when an Activity is created or destroyed and after a welcome, never on the server's request.
     */
    LIVE_ACTIVITIES("liveActivities"),

    /**
     * App startup milestones and phase durations (v15, DeviceMessages.appStartup): launch type, Activity class name,
     * TTID/TTFD and startup phase timings. Profiling data like screens/frames; sent on startup completion, never on
     * server request.
     */
    APP_STARTUP("appStartup"),
    ;

    companion object {
        private const val TYPE_PREFIX = "{\"type\":\""
        private val wires = values().map { it.wire }.toSet()

        /** Whether [line], as DeviceMessages encodes it (`type` first), is of a listed type. */
        fun allows(line: String): Boolean {
            if (!line.startsWith(TYPE_PREFIX)) return false
            val end = line.indexOf('"', TYPE_PREFIX.length)
            return end > 0 && line.substring(TYPE_PREFIX.length, end) in wires
        }
    }
}

/**
 * Counts the messages held back for want of the link proof (see [DeviceLink.encode]), apart from the queue's
 * overflow drops that the heartbeat reports. Logs at most two debug lines per connection (the first one held back and
 * that connection's count when it ends), never a payload: a link without the proof can hold back one per request.
 */
internal class WithheldMessages(private val log: (String) -> Unit = { Log.d(LOG_TAG, it) }) {
    private val total = AtomicLong()
    private val onConnection = AtomicLong()

    /** Every message held back since this process started. */
    val count: Long
        get() = total.get()

    fun startConnection() {
        onConnection.set(0)
    }

    /** One message held back on welcomed connection number [connection]. Any thread. */
    fun add(connection: Int) {
        val all = total.incrementAndGet()
        if (onConnection.incrementAndGet() == 1L) {
            log("Link $connection has no link proof: holding back messages that need it ($all so far)")
        }
    }

    /** Link thread, when connection number [connection] has ended. */
    fun endConnection(connection: Int) {
        val held = onConnection.getAndSet(0)
        if (held > 0) log("Link $connection held back $held messages without the link proof (${total.get()} in all)")
    }
}

/** Link states that are worth one log line each. */
internal class LinkState private constructor(private val key: String, val message: String) {
    override fun equals(other: Any?): Boolean = other is LinkState && other.key == key
    override fun hashCode(): Int = key.hashCode()

    companion object {
        val CONNECTED = LinkState("connected", "Connected to Lionscope server")
        val DISCONNECTED = LinkState("disconnected", "Disconnected from Lionscope server; retrying quietly")

        fun bye(reason: String) = LinkState("bye:$reason", "Lionscope server declined the link ($reason); retrying quietly")
    }
}
