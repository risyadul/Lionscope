package io.github.risyadul.lionscope

import android.content.Context
import android.os.SystemClock
import androidx.startup.Initializer

/** androidx.startup entry point; installs Lionscope in the main process of debuggable apps only. */
class LionscopeInitializer : Initializer<Unit> {

    override fun create(context: Context) {
        val initUptimeMs = SystemClock.uptimeMillis()
        val initWallMs = System.currentTimeMillis()
        LionscopeRuntime.installIfEligible(context, initializerUptimeMs = initUptimeMs, initializerWallMs = initWallMs)
    }

    override fun dependencies(): List<Class<out Initializer<*>>> = emptyList()
}
