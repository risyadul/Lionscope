package io.github.risyadul.lionscope

import android.content.Context
import androidx.navigation.NavController
import androidx.room.RoomDatabase
import okhttp3.Interceptor
import okhttp3.Response

/**
 * Release stand-in for the Lionscope SDK: same public API, no provider, no permissions, no threads.
 */
object Lionscope {
    /** SDK version (the Gradle build version, same as the debug artifact). */
    const val VERSION = LionscopeBuild.VERSION

    /** Always false: the no-op artifact never profiles. */
    fun isActive(): Boolean = false

    /** Does nothing; exists so manual installs compile against both artifacts. */
    @Suppress("UNUSED_PARAMETER")
    fun install(context: Context) = Unit

    /** Does nothing; exists so navigation tracking compiles against both artifacts. */
    @Suppress("UNUSED_PARAMETER")
    fun trackNavigation(navController: NavController) = Unit

    /** Does nothing (never reads the database); exists so database registration compiles against both artifacts. */
    @Suppress("UNUSED_PARAMETER")
    fun trackDatabase(name: String, database: RoomDatabase) = Unit

    /**
     * A pass-through interceptor (`chain.proceed(chain.request())`, one instance per process): no capture, no mocks.
     * Exists so `addInterceptor(Lionscope.okHttpInterceptor())` compiles against both artifacts.
     */
    fun okHttpInterceptor(): Interceptor = PassThroughInterceptor.instance

    /** Does nothing; exists so startup TTFD markers compile against both artifacts. */
    fun reportFullyDrawn() = Unit

    /** Does nothing; exists so custom startup milestones compile against both artifacts. */
    @Suppress("UNUSED_PARAMETER")
    fun markStartupMilestone(name: String) = Unit
}

/** Only loaded when [Lionscope.okHttpInterceptor] is called, so apps without OkHttp never need it. */
private class PassThroughInterceptor : Interceptor {
    override fun intercept(chain: Interceptor.Chain): Response = chain.proceed(chain.request())

    companion object {
        val instance = PassThroughInterceptor()
    }
}
