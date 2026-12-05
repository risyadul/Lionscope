package io.github.risyadul.lionscope.sample.compat

import android.app.Application
import android.content.pm.ApplicationInfo
import android.os.Bundle
import androidx.appcompat.app.AppCompatActivity
import androidx.fragment.app.Fragment
import dagger.hilt.android.AndroidEntryPoint
import dagger.hilt.android.HiltAndroidApp
import javax.inject.Inject

/**
 * Hilt-annotated sample fixtures compiled only when `-PsampleCompatPlugins` includes `hilt`.
 */
@HiltAndroidApp
class CompatSampleHiltApplication : Application() {
    override fun onCreate() {
        if (applicationInfo.flags and ApplicationInfo.FLAG_DEBUGGABLE != 0) {
            System.setProperty("kotlinx.coroutines.debug", "on")
        }
        super.onCreate()
    }
}

class CompatSampleGreeting @Inject constructor() {
    fun label(): String = "hilt-sample-ok"
}

@AndroidEntryPoint
class CompatHiltActivity : AppCompatActivity() {
    @Inject lateinit var greeting: CompatSampleGreeting

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        greeting.label()
    }
}

@AndroidEntryPoint
class CompatHiltFragment : Fragment() {
    @Inject lateinit var greeting: CompatSampleGreeting

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        greeting.label()
    }
}
