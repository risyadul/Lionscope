package io.github.risyadul.lionscope.sample

import android.app.Activity
import android.os.Build
import android.os.Bundle
import android.util.Log
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.yield
import java.util.concurrent.Callable
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Debug-only on-device ASM correctness check runner for method probes (#83, ADR 0005).
 *
 * Launch via adb on an APK built with `-PsampleLionscopeScope=all`:
 * ```sh
 * adb -s <serial> shell am start -n io.github.risyadul.lionscope.sample/.ProbeAsmChecksActivity
 * adb -s <serial> logcat -d -s LionscopeAsmChecks:*
 * ```
 */
class ProbeAsmChecksActivity : Activity() {

    private interface DefaultComputer {
        fun base(): Int
        fun computeDefault(scale: Int): Int {
            val scaled = kotlin.math.abs(scale) * base()
            return scaled + 1
        }
    }

    private open class BaseBox(val text: String)

    private class SuperArgsBox(flag: Boolean, val extra: Int) :
        BaseBox(if (flag) trimHelper("  alpha  ") else trimHelper("  beta  ")) {
        val totalLength: Int = text.length + extra
    }

    private class ThrowingBox(value: String) : BaseBox(value) {
        init {
            if (value == "boom") {
                throw IllegalArgumentException("ctor boom")
            }
        }
    }

    private class SyncCounter {
        private val lock = Any()
        var value: Int = 0
            private set

        @Synchronized
        fun incrementSynced(delta: Int): Int {
            value += kotlin.math.abs(delta)
            return value
        }

        fun incrementMonitorBlock(delta: Int): Int {
            synchronized(lock) {
                value += kotlin.math.abs(delta)
                return value
            }
        }
    }

    private var finallyCounter = 0

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if (!running.compareAndSet(false, true)) {
            return
        }
        Thread({
            try {
                val results = linkedMapOf(
                    "innerCatch" to checkInnerCatch(),
                    "throwsOut" to checkThrowsOut(),
                    "finallyOverride" to checkFinallyOverride(),
                    "synchronized" to checkSynchronized(),
                    "ctorSuperArgs" to checkCtorSuperArgs(),
                    "ctorThrows" to checkCtorThrows(),
                    "lambdas" to checkLambdas(),
                    "recursion" to checkRecursion(),
                    "interfaceDefault" to checkInterfaceDefault(),
                    "suspend" to checkSuspend(),
                    "monitorBlock" to checkMonitorBlock(),
                    "inlineFn" to checkInlineFn(),
                    "labelResolver" to checkLabelResolver(),
                )
                val summary = results.entries.joinToString(" ") { (k, ok) -> "$k=${if (ok) "PASS" else "FAIL"}" }
                Log.i(TAG, "CHECKS sdk=${Build.VERSION.SDK_INT} pkg=$packageName $summary")
                Log.i(TAG, "DONE checks allPass=${results.values.all { it }}")
            } catch (t: Throwable) {
                Log.e(TAG, "FAIL checks error=$t", t)
            } finally {
                running.set(false)
                runOnUiThread { finish() }
            }
        }, "lionscope-asm-checks").start()
    }

    private fun checkInnerCatch(): Boolean = innerCatchWork(true) == 42 && innerCatchWork(false) == 10

    private fun innerCatchWork(shouldThrow: Boolean): Int {
        return try {
            failOrReturn(shouldThrow, 10)
        } catch (_: IllegalStateException) {
            42
        }
    }

    private fun checkThrowsOut(): Boolean {
        return try {
            throwsOutWork(true)
            false
        } catch (e: IllegalStateException) {
            e.message == "expected"
        }
    }

    private fun throwsOutWork(shouldThrow: Boolean): Int = failOrReturn(shouldThrow, 7)

    @Suppress("ReturnFromFinally")
    private fun checkFinallyOverride(): Boolean {
        finallyCounter = 0
        val out = finallyOverrideWork(true)
        return out == 99 && finallyCounter == 1
    }

    private fun finallyOverrideWork(shouldThrow: Boolean): Int {
        try {
            return failOrReturn(shouldThrow, 1)
        } finally {
            finallyCounter++
            return 99
        }
    }

    private fun checkSynchronized(): Boolean {
        val counter = SyncCounter()
        val pool = Executors.newFixedThreadPool(4)
        return try {
            val tasks = List(4) {
                Callable {
                    repeat(50) { counter.incrementSynced(1) }
                    counter.value
                }
            }
            pool.invokeAll(tasks).forEach { it.get() }
            counter.value == 200
        } finally {
            pool.shutdownNow()
        }
    }

    private fun checkCtorSuperArgs(): Boolean {
        val a = SuperArgsBox(true, 3)
        val b = SuperArgsBox(false, 2)
        return a.text == "alpha" && a.totalLength == 8 && b.text == "beta" && b.totalLength == 6
    }

    private fun checkCtorThrows(): Boolean {
        val ok = ThrowingBox("ok").text == "ok"
        val threw = try {
            ThrowingBox("boom")
            false
        } catch (e: IllegalArgumentException) {
            e.message == "ctor boom"
        }
        return ok && threw
    }

    private fun checkLambdas(): Boolean {
        val fn: (Int) -> Int = { x -> kotlin.math.abs(x) * 3 }
        val list = listOf(-2, 4, -1)
        var sum = 0
        for (item in list) {
            sum += fn(item)
        }
        return sum == 21
    }

    private fun checkRecursion(): Boolean = factorial(6) == 720

    private fun factorial(n: Int): Int {
        if (n <= 1) return kotlin.math.max(1, n)
        return n * factorial(n - 1)
    }

    private fun checkInterfaceDefault(): Boolean {
        val impl = object : DefaultComputer {
            override fun base(): Int = 6
        }
        return impl.computeDefault(-7) == 43
    }

    private fun checkSuspend(): Boolean = runBlocking {
        suspendingSteps(10) == 42
    }

    private suspend fun suspendingSteps(seed: Int): Int {
        yield()
        val step1 = kotlin.math.abs(seed) + 12
        yield()
        return step1 + 20
    }

    private fun checkMonitorBlock(): Boolean {
        val counter = SyncCounter()
        return counter.incrementMonitorBlock(-5) == 5 && counter.incrementMonitorBlock(7) == 12
    }

    private fun checkInlineFn(): Boolean {
        val out = inlineApply(19) { x -> kotlin.math.abs(x) + 23 }
        return out == 42
    }

    private inline fun inlineApply(x: Int, block: (Int) -> Int): Int = block(x)

    private fun checkLabelResolver(): Boolean {
        val recorderClass = Class.forName("io.github.risyadul.lionscope.probe.TimelineRecorder")
        val companion = recorderClass.getField("Companion").get(null)
        val shared = companion.javaClass.getMethod("getShared").invoke(companion)
        val resolver = recorderClass.getMethod("getLabelResolver").invoke(shared) ?: return false
        val resolveMethod = resolver.javaClass.getMethod("resolve", Int::class.javaPrimitiveType)

        val owner = "io/github/risyadul/lionscope/sample/ProbeAsmChecksActivity"
        val name = "innerCatchWork"
        val desc = "(Z)I"
        val rawHash = "$owner.$name$desc".hashCode()
        val methodId = if (rawHash == 0) 1 else rawHash

        val resolved = resolveMethod.invoke(resolver, methodId) ?: return false
        val label = resolved.javaClass.getMethod("getLabel").invoke(resolved) as? String
        val lib = resolved.javaClass.getMethod("getLib").invoke(resolved) as? String

        val unknown = resolveMethod.invoke(resolver, 0)
        return label == "${owner.replace('/', '.')}.$name$desc" && lib == packageName && unknown == null
    }

    private fun failOrReturn(shouldThrow: Boolean, value: Int): Int {
        if (shouldThrow) {
            throw IllegalStateException("expected")
        }
        return value
    }

    companion object {
        private const val TAG = "LionscopeAsmChecks"
        private val running = AtomicBoolean(false)

        private fun trimHelper(input: String): String = input.trim()
    }
}
