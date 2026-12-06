package io.github.risyadul.lionscope

import android.app.Activity
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleOwner
import androidx.navigation.NavBackStackEntry
import androidx.navigation.NavController
import androidx.navigation.NavDestination
import androidx.navigation.Navigator
import androidx.navigation.NavigatorState
import java.lang.ref.WeakReference
import java.lang.reflect.Field

// Links against Navigation (compileOnly): only loaded once the app passed a NavController, or a NavBackStackEntry
// was found in a composition.

internal object NavigationScreens {
    private const val DIALOG_NAVIGATOR = "dialog"

    fun screenOf(destination: NavDestination): ScreenRef? =
        DestinationNames.screen(destination.route, destination.label?.toString(), destination.navigatorName == DIALOG_NAVIGATOR)

    /** The screen name of the destination [entry] (a NavBackStackEntry) is for. */
    fun destinationName(entry: Any): String? = (entry as? NavBackStackEntry)?.destination?.let(::screenOf)?.name
}

/**
 * Checks whether a [NavController] currently has an active, shown host (`NavHost` in Compose or a visible, started
 * `LifecycleOwner` such as `NavHostFragment`).
 *
 * Uses reflection for Navigation and Coroutines internals so `androidx.navigation`, `androidx.fragment`, and
 * `kotlinx.coroutines` stay `compileOnly` / runtime-optional, and degrades open (`true`) if a future Navigation
 * release changes private field layout.
 */
internal object NavHostAttachment {
    private const val COMPOSE_NAVIGATOR = "androidx.navigation.compose.ComposeNavigator"
    private const val DIALOG_NAVIGATOR = "androidx.navigation.compose.DialogNavigator"

    private val navControllerLifecycleOwnerField: Field? by lazy {
        findField(NavController::class.java, "lifecycleOwner")
    }
    private val navControllerImplField: Field? by lazy {
        findField(NavController::class.java, "impl")
    }
    private val navigatorStateField: Field? by lazy {
        findField(Navigator::class.java, "_state")
    }
    private val navigatorBackStackField: Field? by lazy {
        findField(NavigatorState::class.java, "_backStack")
    }

    fun isAttached(controller: NavController, isFragmentShown: (Any) -> Boolean): Boolean {
        val owner = readLifecycleOwner(controller)
        if (owner != null) {
            if (!owner.lifecycle.currentState.isAtLeast(Lifecycle.State.STARTED)) return false
            if (!isFragmentShown(owner)) return false
        }
        return isComposeHostAttached(controller)
    }

    /**
     * In navigation-compose, `NavHost` leaves `NavController.lifecycleOwner` set to the Activity on dispose
     * (`DisposableEffect.onDispose {}` is empty), so entries stay `RESUMED` while the controller remains reachable
     * (e.g. hoisted per-tab controllers). However, `NavHost` collects `ComposeNavigator.backStack` (and `DialogHost`
     * collects `DialogNavigator.backStack`) via `collectAsState()`, whose subscription count drops to 0 as soon as
     * `NavHost` leaves composition and returns to >= 1 when it re-enters.
     */
    internal fun isComposeHostAttached(
        controller: NavController,
        matchesComposeNavigator: (Navigator<*>) -> Boolean = ::isComposeNavigator,
    ): Boolean {
        val navigators = try {
            controller.navigatorProvider.navigators.values
        } catch (_: Throwable) {
            return true
        }
        var inspected = 0
        for (navigator in navigators) {
            if (!matchesComposeNavigator(navigator) || !navigator.isAttached) continue
            val subscribers = navigatorBackStackSubscribers(navigator) ?: continue
            inspected++
            if (subscribers > 0) return true
        }
        return inspected == 0
    }

    internal fun navigatorBackStackSubscribers(navigator: Navigator<*>): Int? {
        val state = readCachedField(navigatorStateField, navigator) ?: readField(navigator, "_state") ?: return null
        val backStackFlow = readCachedField(navigatorBackStackField, state)
            ?: readField(state, "_backStack")
            ?: readField(state, "backStack")?.let(::unwrapStateFlow)
            ?: return null
        return subscriptionCountOf(backStackFlow)
    }

    internal fun readLifecycleOwner(controller: NavController): LifecycleOwner? {
        val direct = readCachedField(navControllerLifecycleOwnerField, controller) as? LifecycleOwner
        if (direct != null) return direct
        // Navigation 2.9+ KMP delegates state to `internal val impl: NavControllerImpl`.
        val impl = readCachedField(navControllerImplField, controller) ?: return null
        return readField(impl, "lifecycleOwner") as? LifecycleOwner
    }

    private fun isComposeNavigator(navigator: Navigator<*>): Boolean {
        var type: Class<*>? = navigator.javaClass
        while (type != null && type != Navigator::class.java && type != Any::class.java) {
            val name = type.name
            if (name == COMPOSE_NAVIGATOR || name == DIALOG_NAVIGATOR) return true
            type = type.superclass
        }
        return false
    }

    private fun unwrapStateFlow(flow: Any): Any = readField(flow, "\$\$delegate_0") ?: flow

    private fun subscriptionCountOf(flow: Any): Int? = try {
        val subscriptionCountFlow = invokeNoArg(flow, "getSubscriptionCount") ?: return null
        val value = invokeNoArg(subscriptionCountFlow, "getValue")
        (value as? Number)?.toInt()
    } catch (_: Throwable) {
        null
    }

    /** Invokes a zero-arg method, preferring a public interface/superclass declaration so package-private impls work. */
    private fun invokeNoArg(target: Any, name: String): Any? {
        val method = findPublicNoArgMethod(target.javaClass, name)
            ?: target.javaClass.getMethod(name).apply { isAccessible = true }
        return method.invoke(target)
    }

    private fun findPublicNoArgMethod(start: Class<*>, name: String): java.lang.reflect.Method? {
        var type: Class<*>? = start
        while (type != null && type != Any::class.java) {
            if (java.lang.reflect.Modifier.isPublic(type.modifiers)) {
                try {
                    return type.getMethod(name)
                } catch (_: NoSuchMethodException) {
                    // Continue searching interfaces / superclasses.
                }
            }
            for (iface in type.interfaces) {
                findPublicNoArgMethod(iface, name)?.let { return it }
            }
            type = type.superclass
        }
        return null
    }

    private fun findField(owner: Class<*>, name: String): Field? {
        var type: Class<*>? = owner
        while (type != null && type != Any::class.java) {
            try {
                return type.getDeclaredField(name).apply { isAccessible = true }
            } catch (_: NoSuchFieldException) {
                type = type.superclass
            } catch (_: Throwable) {
                return null
            }
        }
        return null
    }

    private fun readCachedField(field: Field?, target: Any): Any? = try {
        field?.get(target)
    } catch (_: Throwable) {
        null
    }

    private fun readField(target: Any, name: String): Any? = readCachedField(findField(target.javaClass, name), target)
}

/**
 * NavControllers passed to `Lionscope.trackNavigation`, each with the Activity its context belongs to. An Activity's
 * screen is the destination of its newest tracked controller whose current entry is at least started and whose host
 * is currently attached/shown, so a nested NavHost wins while shown and hoisted or disposed hosts never shadow the
 * active screen. Nothing is held strongly but the listener the controller itself holds. Main thread.
 */
internal class NavigationTracker(
    private val onChange: () -> Unit,
    private val isFragmentShown: (Any) -> Boolean = { true },
    private val isHostAttached: (NavController) -> Boolean = { NavHostAttachment.isAttached(it, isFragmentShown) },
) : DestinationScreens {
    enum class TrackResult {
        TRACKED,
        IGNORED,
        CAPACITY,
    }

    private class Tracked(controller: NavController, activity: Activity?, val order: Long) {
        val controller = WeakReference(controller)
        val activity = WeakReference(activity)

        @Volatile
        var screen: ScreenRef? = null
    }

    private val tracked = ArrayList<Tracked>()
    private var sequence = 0L

    /** Idempotent per controller; false when it cannot be tracked (non-Activity, destroyed, or cap reached). */
    fun track(controller: NavController): Boolean = trackResult(controller) == TrackResult.TRACKED

    /** Idempotent per controller; distinguishes permanent ignore from transient capacity rejection. */
    fun trackResult(controller: NavController): TrackResult {
        tracked.removeAll { entry ->
            val existing = entry.controller.get()
            val activity = entry.activity.get()
            existing == null || activity == null || activity.isDestroyed || isDestroyed(existing)
        }
        if (tracked.any { it.controller.get() === controller }) return TrackResult.TRACKED
        val activity = activityOf(controller.context)
        if (activity == null || activity.isDestroyed || isDestroyed(controller)) return TrackResult.IGNORED
        if (tracked.size >= MAX_CONTROLLERS) return TrackResult.CAPACITY
        val entry = Tracked(controller, activity, ++sequence)
        tracked += entry
        // Called right away with the current destination, if any, then on every change (main thread).
        controller.addOnDestinationChangedListener { _, destination, _ ->
            guarded {
                entry.screen = NavigationScreens.screenOf(destination)
                onChange()
            }
        }
        return TrackResult.TRACKED
    }

    override fun screenFor(activity: Any): ScreenRef? {
        var best: Tracked? = null
        for (entry in tracked) {
            if (entry.activity.get() !== activity || entry.screen == null || !isShown(entry)) continue
            if (best == null || entry.order > best.order) best = entry
        }
        return best?.screen
    }

    private fun isShown(entry: Tracked): Boolean {
        val controller = entry.controller.get() ?: return false
        val state = controller.currentBackStackEntry?.lifecycle?.currentState ?: return false
        if (!state.isAtLeast(Lifecycle.State.STARTED)) return false
        return isHostAttached(controller)
    }

    private fun isDestroyed(controller: NavController): Boolean =
        controller.currentBackStackEntry?.lifecycle?.currentState == Lifecycle.State.DESTROYED

    internal companion object {
        const val MAX_CONTROLLERS = 32
    }
}
