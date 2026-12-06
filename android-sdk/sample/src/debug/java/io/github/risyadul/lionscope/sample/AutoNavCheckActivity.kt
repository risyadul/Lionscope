package io.github.risyadul.lionscope.sample

import android.content.Context
import android.content.Intent
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import androidx.navigation.NavHostController
import androidx.navigation.NavType
import androidx.navigation.compose.ComposeNavigator
import androidx.navigation.compose.DialogNavigator
import androidx.navigation.compose.NavHost
import androidx.navigation.compose.composable
import androidx.navigation.compose.dialog
import androidx.navigation.compose.rememberNavController
import androidx.navigation.navArgument

/**
 * Debug-only on-device E2E verification activity for automatic Navigation tracking (#81, ADR 0005).
 *
 * Intentionally contains ZERO `Lionscope.trackNavigation(...)` calls so every reported screen visit proves
 * bytecode auto-tracking via `NavHooks.created(Object)`:
 * - `rememberNavController()` destinations (`auto_catalog`, `auto_product/{id}`, dialog `auto_promo`);
 * - nested `NavHost` (`nested_overview` -> `nested_detail/{tab}`) winning while shown and falling back on pop;
 * - custom `NavHostController` subclass (`custom_sub_home` -> `custom_sub_detail`).
 *
 * Drive deterministically over adb (singleTop):
 * `adb -s <serial> shell am start -n io.github.risyadul.lionscope.sample/.AutoNavCheckActivity --es action <name>`
 */
class AutoNavCheckActivity : ComponentActivity() {

    private class SampleCustomNavHostController(context: Context) : NavHostController(context) {
        val marker: String = "custom-nav-controller"

        init {
            navigatorProvider.addNavigator(ComposeNavigator())
            navigatorProvider.addNavigator(DialogNavigator())
        }
    }

    private var actionSeq by mutableStateOf(0)
    private var pendingAction by mutableStateOf<String?>(null)

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        dispatchAction(intent)
        setContent {
            MaterialTheme {
                var showCustomSubclass by remember { mutableStateOf(false) }
                val outerController = rememberNavController()
                var innerControllerRef by remember { mutableStateOf<NavHostController?>(null) }
                // Hoisted above `if (showCustomSubclass)` to exercise the hoisted per-tab controller pattern (#81 M1):
                // stays strongly reachable after its NavHost leaves composition and keeps its back stack on re-entry.
                val ctx = LocalContext.current
                val customController = remember(ctx) { SampleCustomNavHostController(ctx) }

                LaunchedEffect(actionSeq) {
                    when (pendingAction) {
                        "detail" -> {
                            showCustomSubclass = false
                            outerController.navigate("auto_product/42")
                        }
                        "nested" -> {
                            showCustomSubclass = false
                            outerController.navigate(Routes.NESTED_HOST)
                        }
                        "nested_detail" -> {
                            innerControllerRef?.navigate("nested_detail/specs")
                        }
                        "pop_outer" -> {
                            showCustomSubclass = false
                            outerController.popBackStack(Routes.CATALOG, inclusive = false)
                        }
                        "show_outer" -> {
                            showCustomSubclass = false
                        }
                        "dialog" -> {
                            showCustomSubclass = false
                            outerController.navigate(Routes.PROMO)
                        }
                        "custom_subclass" -> {
                            showCustomSubclass = true
                        }
                        "custom_next" -> {
                            customController.navigate(Routes.CUSTOM_DETAIL)
                        }
                    }
                }

                if (showCustomSubclass) {
                    NavHost(customController, startDestination = Routes.CUSTOM_HOME) {
                        composable(Routes.CUSTOM_HOME) {
                            Column(modifier = Modifier.padding(16.dp)) {
                                Text("Custom subclass home (${customController.marker})")
                            }
                        }
                        composable(Routes.CUSTOM_DETAIL) {
                            Column(modifier = Modifier.padding(16.dp)) {
                                Text("Custom subclass detail")
                            }
                        }
                    }
                } else {
                    NavHost(outerController, startDestination = Routes.CATALOG) {
                        composable(Routes.CATALOG) {
                            Column(modifier = Modifier.padding(16.dp)) {
                                Text("AutoNav catalog (no manual trackNavigation)")
                            }
                        }
                        composable(
                            Routes.PRODUCT,
                            arguments = listOf(navArgument("id") { type = NavType.IntType }),
                        ) { entry ->
                            val id = entry.arguments?.getInt("id") ?: 0
                            Column(modifier = Modifier.padding(16.dp)) {
                                Text("AutoNav product $id")
                            }
                        }
                        composable(Routes.NESTED_HOST) {
                            val nestedController = rememberNavController()
                            innerControllerRef = nestedController
                            NavHost(nestedController, startDestination = Routes.NESTED_OVERVIEW) {
                                composable(Routes.NESTED_OVERVIEW) {
                                    Column(modifier = Modifier.padding(16.dp)) {
                                        Text("Nested overview")
                                    }
                                }
                                composable(
                                    Routes.NESTED_DETAIL,
                                    arguments = listOf(navArgument("tab") { type = NavType.StringType }),
                                ) { entry ->
                                    val tab = entry.arguments?.getString("tab").orEmpty()
                                    Column(modifier = Modifier.padding(16.dp)) {
                                        Text("Nested detail $tab")
                                    }
                                }
                            }
                        }
                        dialog(Routes.PROMO) {
                            Column(modifier = Modifier.padding(16.dp)) {
                                Text("AutoNav promo dialog")
                            }
                        }
                    }
                }
            }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        dispatchAction(intent)
    }

    private fun dispatchAction(intent: Intent?) {
        val action = intent?.getStringExtra("action") ?: return
        pendingAction = action
        actionSeq++
    }

    private object Routes {
        const val CATALOG = "auto_catalog"
        const val PRODUCT = "auto_product/{id}"
        const val NESTED_HOST = "auto_nested"
        const val NESTED_OVERVIEW = "nested_overview"
        const val NESTED_DETAIL = "nested_detail/{tab}"
        const val PROMO = "auto_promo"
        const val CUSTOM_HOME = "custom_sub_home"
        const val CUSTOM_DETAIL = "custom_sub_detail"
    }
}
