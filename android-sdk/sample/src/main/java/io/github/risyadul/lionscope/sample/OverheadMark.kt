package io.github.risyadul.lionscope.sample

import android.app.Activity
import android.content.Intent
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.Process
import android.os.SystemClock
import android.util.Log
import android.view.View
import android.view.ViewTreeObserver
import androidx.annotation.RequiresApi

/**
 * Nonce-tagged cold-start phase and readiness logger for `scripts/overhead/measure.mjs`.
 *
 * `SampleApplication.onCreate` records two `SystemClock.uptimeMillis()` timestamps (`app0`/`app1`) relative to
 * `Process.getStartUptimeMillis()` (API 24+, falling back to class-init uptime on API 23) on every launch; that
 * overhead is identical across plain and candidate builds. Per-activity `Run` tracking, draw listeners,
 * `reportFullyDrawn()`, and `Log.i` output activate only when an Activity is launched with `--es run <nonce>`.
 */
internal object OverheadMark {
    const val TAG = "LionscopeOverhead"
    const val EXTRA_RUN = "run"

    private val classInitUptimeMs: Long = SystemClock.uptimeMillis()
    private val processStartUptimeMs: Long = readProcessStartUptime(classInitUptimeMs)

    @Volatile
    private var appStartMs: Long = -1L

    @Volatile
    private var appEndMs: Long = -1L

    fun markAppStart() {
        if (appStartMs < 0L) appStartMs = elapsedMs()
    }

    fun markAppEnd() {
        if (appEndMs < 0L) appEndMs = elapsedMs()
    }

    fun elapsedMs(): Long = (SystemClock.uptimeMillis() - processStartUptimeMs).coerceAtLeast(0L)

    fun start(intent: Intent?): Run? {
        val nonce = intent?.getStringExtra(EXTRA_RUN)?.trim()
        if (nonce.isNullOrEmpty()) return null
        return Run(nonce).apply {
            if (appStartMs >= 0L) setIfAbsent("app0", appStartMs)
            if (appEndMs >= 0L) setIfAbsent("app1", appEndMs)
            mark("act")
        }
    }

    private fun readProcessStartUptime(fallback: Long): Long =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
            try {
                Api24ProcessStart.startUptimeMillis()
            } catch (_: Throwable) {
                fallback
            }
        } else {
            fallback
        }

    @RequiresApi(Build.VERSION_CODES.N)
    private object Api24ProcessStart {
        fun startUptimeMillis(): Long = Process.getStartUptimeMillis()
    }

    internal class Run(val nonce: String) {
        private val marks = LinkedHashMap<String, Long>()
        private var drawAttached = false
        private var logged = false

        fun hasMark(phase: String): Boolean = marks.containsKey(phase)

        fun setIfAbsent(phase: String, ms: Long) {
            if (!marks.containsKey(phase)) marks[phase] = ms
        }

        fun mark(phase: String) {
            setIfAbsent(phase, elapsedMs())
        }

        /** Registers a one-shot draw listener on the window's decor view and logs the nonce-tagged ready line. */
        fun markReadyOnFirstDraw(activity: Activity) {
            if (drawAttached || logged) return
            val decor = activity.window?.decorView ?: return
            drawAttached = true
            val handler = Handler(Looper.getMainLooper())
            var fired = false
            val listener = object : ViewTreeObserver.OnDrawListener {
                override fun onDraw() {
                    if (fired) return
                    fired = true
                    handler.postAtFrontOfQueue {
                        try {
                            if (decor.viewTreeObserver.isAlive) {
                                decor.viewTreeObserver.removeOnDrawListener(this)
                            }
                        } catch (_: Throwable) {
                            // Observer already dead.
                        }
                        finish(activity)
                    }
                }
            }
            val register = {
                try {
                    if (decor.viewTreeObserver.isAlive) {
                        decor.viewTreeObserver.addOnDrawListener(listener)
                    }
                } catch (_: Throwable) {
                    // Window has no live ViewTreeObserver.
                }
            }
            if (decor.isAttachedToWindow) {
                register()
            } else {
                decor.addOnAttachStateChangeListener(object : View.OnAttachStateChangeListener {
                    override fun onViewAttachedToWindow(v: View) {
                        v.removeOnAttachStateChangeListener(this)
                        register()
                    }

                    override fun onViewDetachedFromWindow(v: View) {
                        v.removeOnAttachStateChangeListener(this)
                    }
                })
            }
        }

        private fun finish(activity: Activity) {
            if (logged) return
            logged = true
            mark("ready")
            try {
                activity.reportFullyDrawn()
            } catch (_: Throwable) {
                // Best-effort TTFD signal.
            }
            val fields = marks.entries.joinToString(" ") { (k, v) -> "$k=$v" }
            Log.i(TAG, "run=$nonce $fields")
        }
    }
}
