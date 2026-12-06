package io.github.risyadul.lionscope

import android.app.Activity
import android.content.Context
import android.content.ContextWrapper
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleOwner
import androidx.lifecycle.LifecycleRegistry
import androidx.navigation.NavBackStackEntry
import androidx.navigation.NavController
import androidx.navigation.NavDestination
import androidx.navigation.NavHostController
import androidx.navigation.Navigator
import androidx.navigation.NavigatorState
import io.github.risyadul.lionscope.hooks.NavHooks
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.lang.ref.WeakReference
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/**
 * JVM unit tests for automatic Navigation tracking via [NavHooks.created] (ADR 0005, issue #81):
 * - defers work off the calling thread so subclass constructors (`NavHostController`, custom subclasses) finish first;
 * - covers `NavController`, `NavHostController`, `NavHostFragment`-style controllers, and nested NavHosts;
 * - deduplicates with manual `Lionscope.trackNavigation(...)` in either order without duplicate listeners or ordering drift;
 * - ignores controllers created before SDK installation, non-Activity contexts, and never-shown controllers;
 * - keeps Fragment-based navigation precedence (app Fragment wins over destination);
 * - contains non-fatal failures while rethrowing [VirtualMachineError].
 */
class NavAutoTrackTest {

    private class TestActivity : Activity()
    private class NonActivityContext : ContextWrapper(null)
    private class WrappingContext(private val base: Context) : ContextWrapper(base) {
        override fun getBaseContext(): Context = base
    }

    /**
     * Real [NavHostController] subclass that simulates the bytecode constructor exit hook calling
     * [NavHooks.created] before subclass fields finish initializing, and records every
     * [addOnDestinationChangedListener] call so tests can assert dedupe and deferred execution.
     */
    private open class TestNavHostController(
        context: Context,
        fireHookInBaseCtor: Boolean = true,
    ) : NavHostController(context) {
        val listenerRegistrations = mutableListOf<OnDestinationChangedListener>()
        var currentDestinationForTest: NavDestination? = null
        var entryLifecycleState: Lifecycle.State = Lifecycle.State.RESUMED
        var subclassInitialized = false
        var touchedBeforeSubclassInit = false

        init {
            if (fireHookInBaseCtor) {
                // Simulates NavController.<init> exit hook firing before subclass initialization finishes.
                NavHooks.created(this)
            }
            subclassInitialized = true
        }

        override fun addOnDestinationChangedListener(listener: OnDestinationChangedListener) {
            if (!subclassInitialized) {
                touchedBeforeSubclassInit = true
            }
            listenerRegistrations += listener
            currentDestinationForTest?.let { dest ->
                listener.onDestinationChanged(this, dest, null)
            }
        }

        override val currentBackStackEntry: NavBackStackEntry?
            get() {
                if (!subclassInitialized) {
                    touchedBeforeSubclassInit = true
                }
                val dest = currentDestinationForTest ?: return null
                return backStackEntry(context, dest, entryLifecycleState)
            }

        fun navigateTo(route: String?, label: String? = null, dialog: Boolean = false) {
            val dest = destination(route, label, dialog)
            currentDestinationForTest = dest
            for (listener in listenerRegistrations.toList()) {
                listener.onDestinationChanged(this, dest, null)
            }
        }
    }

    /** Deeper subclass mirroring an app-defined `class CustomNavHostController : NavHostController`. */
    private class CustomNavHostController(context: Context) : TestNavHostController(context, fireHookInBaseCtor = false) {
        val customField: String

        init {
            // Base NavController.<init> has already exited; invoke hook before CustomNavHostController finishes init.
            NavHooks.created(this)
            customField = "initialized"
        }

        override fun addOnDestinationChangedListener(listener: OnDestinationChangedListener) {
            // Verify the subclass field is already initialized when NavigationTracker actually attaches.
            if (customField != "initialized") {
                touchedBeforeSubclassInit = true
            }
            super.addOnDestinationChangedListener(listener)
        }
    }

    private lateinit var link: FakeLink
    private lateinit var main: FakeScheduler
    private lateinit var screens: ScreenTracker
    private lateinit var activity: TestActivity

    @Before
    fun setUp() {
        LionscopeRuntime.resetForTesting()
        link = FakeLink()
        main = FakeScheduler()
        screens = ScreenTracker(
            link = link,
            main = main,
            hooksFactory = { null },
            clock = { 100L },
            ownership = AppOwnership("com.example.shop"),
        )
        activity = TestActivity()
    }

    @After
    fun tearDown() {
        LionscopeRuntime.resetForTesting()
    }

    private fun installRuntime() {
        LionscopeRuntime.installNavigationForTesting(screens, main)
    }

    private fun launch(target: Activity = activity) {
        screens.onActivityCreated(target, null)
        screens.onActivityStarted(target)
        screens.onActivityResumed(target)
        main.runPosted()
    }

    @Test
    fun hookDefersToMainThreadSoSubclassConstructorFinishesBeforeControllerIsTouched() {
        installRuntime()
        launch()

        val controller = CustomNavHostController(activity)
        // Hook posted to mainScheduler; nothing touched synchronously during constructor execution.
        assertEquals(0, controller.listenerRegistrations.size)
        assertTrue(!controller.touchedBeforeSubclassInit)
        assertEquals(1, main.pendingCount)

        // Drain main queue: listener attaches after CustomNavHostController.<init> finished.
        main.runPosted()
        assertEquals(1, controller.listenerRegistrations.size)
        assertTrue(!controller.touchedBeforeSubclassInit)

        controller.navigateTo("product/{id}")
        main.runPosted()
        assertEquals(ScreenRef("product/{id}", "product/{id}", ScreenKind.DESTINATION), link.screens.last())
    }

    @Test
    fun tracksPlainNavControllerNavHostControllerAndWrappedContextAutomatically() {
        installRuntime()
        launch()

        // Direct NavController instance (not a subclass) is tracked without error and deduplicated with manual call.
        val plain = NavController(activity)
        NavHooks.created(plain)
        main.runPosted()
        Lionscope.trackNavigation(plain)
        assertEquals("Manual trackNavigation after NavHooks.created hits lastTracked fast path", 0, main.pendingCount)

        // ContextWrapper around Activity (as rememberNavController / NavHostFragment provide via ContextThemeWrapper).
        val wrappedContext = WrappingContext(activity)
        val controller = TestNavHostController(wrappedContext)
        controller.navigateTo("catalog")
        main.runPosted()
        // Immediate destination callback fires when listener attaches on the posted turn.
        main.runPosted()
        assertEquals(ScreenRef("catalog", "catalog", ScreenKind.DESTINATION), link.screens.last())

        controller.navigateTo("com.example.shop.ProductDetail/{id}?tab={tab}")
        main.runPosted()
        assertEquals(
            ScreenRef("ProductDetail", "com.example.shop.ProductDetail/{id}?tab={tab}", ScreenKind.DESTINATION),
            link.screens.last(),
        )

        controller.navigateTo("promo", dialog = true)
        main.runPosted()
        assertEquals(ScreenRef("promo", "promo", ScreenKind.DIALOG), link.screens.last())
    }

    @Test
    fun nestedNavHostsLetInnermostShownControllerWinAndFallBackWhenHidden() {
        installRuntime()
        launch()

        val outer = TestNavHostController(activity)
        outer.navigateTo("home")
        main.runPosted()
        main.runPosted()
        assertEquals(ScreenRef("home", "home", ScreenKind.DESTINATION), link.screens.last())

        // Nested NavHost constructed inside the same Activity.
        val inner = TestNavHostController(activity)
        inner.navigateTo("nested_overview")
        main.runPosted()
        main.runPosted()
        assertEquals(ScreenRef("nested_overview", "nested_overview", ScreenKind.DESTINATION), link.screens.last())

        inner.navigateTo("nested_detail/{id}")
        main.runPosted()
        assertEquals(ScreenRef("nested_detail/{id}", "nested_detail/{id}", ScreenKind.DESTINATION), link.screens.last())

        // Nested NavHost leaves composition / drops below STARTED -> outer destination returns.
        inner.entryLifecycleState = Lifecycle.State.CREATED
        outer.navigateTo("settings")
        main.runPosted()
        assertEquals(ScreenRef("settings", "settings", ScreenKind.DESTINATION), link.screens.last())
    }

    @Test
    fun deduplicatesAutomaticHookWithManualTrackNavigationInEitherOrder() {
        installRuntime()
        launch()

        // Case 1: NavHooks.created (during ctor) followed immediately by manual Lionscope.trackNavigation
        // BEFORE the main queue drains (matches ComposeShopActivity calling rememberNavController() + trackNavigation).
        val first = TestNavHostController(activity)
        Lionscope.trackNavigation(first)
        main.runPosted()
        assertEquals("Expected single listener when hook + manual run before drain", 1, first.listenerRegistrations.size)

        // Calling manual trackNavigation again on recomposition is a free no-op.
        Lionscope.trackNavigation(first)
        assertEquals("Expected lastTracked fast path to avoid reposting", 0, main.pendingCount)
        assertEquals(1, first.listenerRegistrations.size)

        first.navigateTo("catalog")
        main.runPosted()
        assertEquals(ScreenRef("catalog", "catalog", ScreenKind.DESTINATION), link.screens.last())

        // Case 2: Nested controller followed by outer recomposition calling manual trackNavigation
        // must NOT duplicate outer's listener and must NOT steal priority from inner.
        val inner = TestNavHostController(activity)
        inner.navigateTo("inner_tab")
        main.runPosted()
        main.runPosted()
        assertEquals(ScreenRef("inner_tab", "inner_tab", ScreenKind.DESTINATION), link.screens.last())

        Lionscope.trackNavigation(first)
        main.runPosted()
        assertEquals(1, first.listenerRegistrations.size)
        screens.requestResolve()
        main.runPosted()
        assertEquals(
            "Manual recomposition call on outer controller must preserve nested inner precedence",
            ScreenRef("inner_tab", "inner_tab", ScreenKind.DESTINATION),
            link.screens.last(),
        )

        // Case 3: Manual trackNavigation runs first, then NavHooks.created arrives -> still one listener.
        val second = TestNavHostController(activity, fireHookInBaseCtor = false)
        Lionscope.trackNavigation(second)
        main.runPosted()
        NavHooks.created(second)
        main.runPosted()
        assertEquals("Expected single listener when manual precedes hook", 1, second.listenerRegistrations.size)
    }

    @Test
    fun fragmentBasedNavigationLetsAppFragmentWinOverTrackedDestination() {
        installRuntime()
        launch()

        // NavHostFragment's NavHostController is created with the Activity context and emits a destination.
        val navHostController = TestNavHostController(activity)
        navHostController.navigateTo(route = null, label = "CheckoutGraph")
        main.runPosted()
        main.runPosted()
        // While no app Fragment is on top (only library NavHostFragment), the tracked destination names the screen.
        assertEquals(ScreenRef("CheckoutGraph", "CheckoutGraph", ScreenKind.DESTINATION), link.screens.last())

        // Once an app Fragment resumes inside NavHostFragment, the app Fragment wins (ADR 0005).
        val appFragment = object {
            override fun toString(): String = "AppFragment"
        }
        val appScreenTracker = ScreenTracker(
            link = link,
            main = main,
            hooksFactory = { null },
            clock = { 100L },
            ownership = AppOwnership(appFragment.javaClass.`package`!!.name),
        )
        LionscopeRuntime.installNavigationForTesting(appScreenTracker, main)
        appScreenTracker.onActivityCreated(activity, null)
        appScreenTracker.onActivityStarted(activity)
        appScreenTracker.onActivityResumed(activity)
        main.runPosted()

        val fragNavController = TestNavHostController(activity)
        fragNavController.navigateTo("checkout_step")
        main.runPosted()
        main.runPosted()
        assertEquals(ScreenRef("checkout_step", "checkout_step", ScreenKind.DESTINATION), link.screens.last())

        appScreenTracker.onFragmentResumed(appFragment, activity, parent = null, kind = ScreenKind.FRAGMENT)
        main.runPosted()
        assertEquals(ScreenKind.FRAGMENT, link.screens.last()?.kind)

        // When the app Fragment pauses/leaves, the tracked destination names the screen again.
        appScreenTracker.onFragmentGone(appFragment)
        main.runPosted()
        assertEquals(ScreenRef("checkout_step", "checkout_step", ScreenKind.DESTINATION), link.screens.last())
    }

    @Test
    fun ignoresPreInstallControllersNonActivityControllersNeverShownControllersAndInvalidObjects() {
        // Before install: completely ignored, does not touch controller or throw.
        val early = TestNavHostController(activity)
        assertEquals(0, main.pendingCount)
        assertEquals(0, early.listenerRegistrations.size)

        installRuntime()
        launch()

        // Null and non-NavController inputs never throw and never install NavigationTracker.
        NavHooks.created(null)
        NavHooks.created("not-a-controller")
        NavHooks.created(Any())
        main.runPosted()
        assertNull("Invalid objects must not install DestinationScreens", screens.destinations)

        // Controller created with non-Activity context (e.g. preview / headless test) is harmless.
        val nonActivity = TestNavHostController(NonActivityContext())
        nonActivity.navigateTo("preview_only")
        main.runPosted()
        assertEquals("Non-Activity controller must not attach listener", 0, nonActivity.listenerRegistrations.size)
        assertEquals(ScreenKind.ACTIVITY, link.screens.last()?.kind)

        // Controller created for the Activity but never navigated / shown is harmless.
        val neverShown = TestNavHostController(activity)
        main.runPosted()
        assertEquals(1, neverShown.listenerRegistrations.size)
        assertEquals(ScreenKind.ACTIVITY, link.screens.last()?.kind)

        // Controller with destination in CREATED (not STARTED) state does not name the screen.
        neverShown.entryLifecycleState = Lifecycle.State.CREATED
        neverShown.navigateTo("hidden_route")
        main.runPosted()
        assertEquals(ScreenKind.ACTIVITY, link.screens.last()?.kind)
    }

    @Test
    fun hoistedPerTabControllersOnlyNameScreenWhileHostIsAttached() {
        // Hoisted per-tab controllers stay strongly reachable and keep RESUMED entries after their NavHost leaves composition.
        val attached = HashSet<NavController>()
        val tracker = NavigationTracker(
            onChange = {},
            isHostAttached = { it in attached },
        )

        val tab0 = TestNavHostController(activity, fireHookInBaseCtor = false)
        val tab1 = TestNavHostController(activity, fireHookInBaseCtor = false)
        assertTrue(tracker.track(tab0))
        assertTrue(tracker.track(tab1))
        tab0.navigateTo("tab_home")
        tab1.navigateTo("tab_search")

        // Tab 0 is shown first.
        attached.add(tab0)
        assertEquals(ScreenRef("tab_home", "tab_home", ScreenKind.DESTINATION), tracker.screenFor(activity))

        // User switches to tab 1 (higher construction order).
        attached.clear()
        attached.add(tab1)
        assertEquals(ScreenRef("tab_search", "tab_search", ScreenKind.DESTINATION), tracker.screenFor(activity))

        // User switches back to tab 0: tab 1 is still strongly reachable with RESUMED entry, but detached -> tab 0 wins again.
        attached.clear()
        attached.add(tab0)
        assertEquals(ScreenRef("tab_home", "tab_home", ScreenKind.DESTINATION), tracker.screenFor(activity))
    }

    @Test
    fun detachedHigherOrderControllerDoesNotShadowOuterOnDetailAndBack() {
        val attached = HashSet<NavController>()
        val tracker = NavigationTracker(
            onChange = {},
            isHostAttached = { it in attached },
        )

        val outer = TestNavHostController(activity, fireHookInBaseCtor = false)
        val custom = TestNavHostController(activity, fireHookInBaseCtor = false)
        assertTrue(tracker.track(outer))
        assertTrue(tracker.track(custom))
        outer.navigateTo("auto_catalog")
        custom.navigateTo("custom_sub_home")

        // custom_subclass shown: higher-order custom controller wins.
        attached.add(custom)
        assertEquals(ScreenRef("custom_sub_home", "custom_sub_home", ScreenKind.DESTINATION), tracker.screenFor(activity))

        // custom_subclass -> detail: custom NavHost leaves composition (custom remains reachable & RESUMED), outer wins.
        attached.clear()
        attached.add(outer)
        outer.navigateTo("auto_product/{id}")
        assertEquals(ScreenRef("auto_product/{id}", "auto_product/{id}", ScreenKind.DESTINATION), tracker.screenFor(activity))

        // detail -> back: outer pops back to auto_catalog.
        outer.navigateTo("auto_catalog")
        assertEquals(ScreenRef("auto_catalog", "auto_catalog", ScreenKind.DESTINATION), tracker.screenFor(activity))
    }

    @Test
    fun navHostAttachmentChecksLifecycleOwnerFragmentVisibilityAndComposeSubscribers() {
        val controller = TestNavHostController(activity, fireHookInBaseCtor = false)

        // 1. LifecycleOwner check (covers NavHostFragment lifecycle + FragmentTransaction.hide via isFragmentShown).
        val owner = object : LifecycleOwner {
            val registry = LifecycleRegistry.createUnsafe(this)
            override val lifecycle: Lifecycle get() = registry
        }
        owner.registry.currentState = Lifecycle.State.CREATED
        controller.setLifecycleOwner(owner)
        assertFalse("CREATED host LifecycleOwner must count as detached", NavHostAttachment.isAttached(controller) { true })

        owner.registry.currentState = Lifecycle.State.RESUMED
        assertTrue("RESUMED visible host LifecycleOwner must count as attached", NavHostAttachment.isAttached(controller) { true })
        assertFalse("Hidden NavHostFragment must count as detached even while RESUMED", NavHostAttachment.isAttached(controller) { false })

        // 2. Compose NavHost attachment via NavigatorState._backStack subscriptionCount.
        val fakeComposeNavigator = FakeComposeLikeNavigator()
        val state = FakeNavigatorState()
        controller.navigatorProvider.addNavigator(fakeComposeNavigator)
        fakeComposeNavigator.onAttach(state)

        // Attached navigator with zero collectors (NavHost left composition) -> detached.
        assertEquals(0, NavHostAttachment.navigatorBackStackSubscribers(fakeComposeNavigator))
        assertFalse(
            "Compose navigator with 0 backStack subscribers must count as detached",
            NavHostAttachment.isComposeHostAttached(controller) { it === fakeComposeNavigator },
        )

        // Active collector (NavHost in composition calling collectAsState) -> attached.
        val subscribed = CountDownLatch(1)
        val job: Job = CoroutineScope(Dispatchers.Default).launch {
            state.backStack.collect { subscribed.countDown() }
        }
        try {
            assertTrue("Collector did not start in time", subscribed.await(5, TimeUnit.SECONDS))
            assertEquals(1, NavHostAttachment.navigatorBackStackSubscribers(fakeComposeNavigator))
            assertTrue(
                "Compose navigator with active backStack subscriber must count as attached",
                NavHostAttachment.isComposeHostAttached(controller) { it === fakeComposeNavigator },
            )
        } finally {
            job.cancel()
        }

        // Wait briefly for coroutine cancellation to decrement subscriptionCount back to 0.
        val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(5)
        while (NavHostAttachment.navigatorBackStackSubscribers(fakeComposeNavigator) != 0 && System.nanoTime() < deadline) {
            Thread.sleep(5)
        }
        assertEquals(0, NavHostAttachment.navigatorBackStackSubscribers(fakeComposeNavigator))
        assertFalse(
            "Compose navigator after collector cancellation must count as detached again",
            NavHostAttachment.isComposeHostAttached(controller) { it === fakeComposeNavigator },
        )
    }

    @Test
    fun prunesDestroyedControllersBeforeApplyingCapacityCap() {
        installRuntime()
        launch()

        // Fill all 32 slots and keep every controller strongly referenced (so GC cannot collect them).
        val held = ArrayList<TestNavHostController>(NavigationTracker.MAX_CONTROLLERS)
        for (i in 0 until NavigationTracker.MAX_CONTROLLERS) {
            val c = TestNavHostController(activity)
            c.navigateTo("live_$i")
            held += c
        }
        main.runPosted()
        main.runPosted()
        assertEquals(ScreenRef("live_31", "live_31", ScreenKind.DESTINATION), link.screens.last())

        // While all 32 are live, a 33rd controller hits capacity and is NOT cached as permanently ignored.
        val overflow = TestNavHostController(activity)
        overflow.navigateTo("overflow_screen")
        main.runPosted()
        assertEquals("Overflow controller must not attach while 32 live controllers exist", 0, overflow.listenerRegistrations.size)

        // Once one of the strongly-held controllers reaches DESTROYED, pruning frees a slot without needing GC.
        held[0].entryLifecycleState = Lifecycle.State.DESTROYED
        Lionscope.trackNavigation(overflow)
        main.runPosted()
        main.runPosted()
        assertEquals("Destroyed entry must be pruned so 33rd controller can be tracked", 1, overflow.listenerRegistrations.size)
        assertEquals(ScreenRef("overflow_screen", "overflow_screen", ScreenKind.DESTINATION), link.screens.last())

        // Re-tracking the destroyed controller must not attach a duplicate listener.
        Lionscope.trackNavigation(held[0])
        main.runPosted()
        assertEquals(1, held[0].listenerRegistrations.size)
        assertSame(held, held) // Keep all 32 controllers strongly reachable through the entire test.
    }

    @Test
    fun repeatedManualTrackNavigationOnNonActivityControllerIsFree() {
        installRuntime()
        launch()

        val active = TestNavHostController(activity)
        main.runPosted()
        assertEquals(1, active.listenerRegistrations.size)

        val nonActivity = TestNavHostController(NonActivityContext(), fireHookInBaseCtor = false)
        Lionscope.trackNavigation(nonActivity)
        assertEquals(1, main.pendingCount)
        main.runPosted()
        assertEquals(0, nonActivity.listenerRegistrations.size)

        // Subsequent recomposition calls on the same non-Activity controller must post zero work.
        repeat(5) {
            Lionscope.trackNavigation(nonActivity)
        }
        assertEquals("Repeated manual calls for non-Activity controller must be free", 0, main.pendingCount)

        // Remembering the ignored controller must not evict the last tracked Activity controller fast path.
        Lionscope.trackNavigation(active)
        assertEquals("Active controller fast path must stay warm", 0, main.pendingCount)
    }

    @Navigator.Name("fake_compose")
    private class FakeComposeLikeNavigator : Navigator<NavDestination>() {
        override fun createDestination(): NavDestination = NavDestination(this)
    }

    private class FakeNavigatorState : NavigatorState() {
        override fun createBackStackEntry(
            destination: NavDestination,
            arguments: android.os.Bundle?,
        ): NavBackStackEntry = NavBackStackEntry.create(
            context = null,
            destination = destination,
            arguments = arguments,
        )
    }

    @Test
    fun trackedControllersAreHeldWeakly() {
        installRuntime()
        launch()

        var controller: TestNavHostController? = TestNavHostController(activity)
        val weakRef = WeakReference(controller)
        main.runPosted()
        assertEquals(1, controller!!.listenerRegistrations.size)
        // Clear listener list (which holds our lambda referencing Tracked) and drop strong reference.
        controller.listenerRegistrations.clear()
        controller = null

        // Track another controller to trigger weak-reference sweep and ensure no strong retention in lastTracked.
        val second = TestNavHostController(activity)
        main.runPosted()
        assertSame(second, second) // Keep second alive.
        for (i in 0 until 10) {
            System.gc()
            if (weakRef.get() == null) break
            Thread.sleep(10)
        }
        assertNull("Expected NavigationTracker / LionscopeRuntime not to hold controller strongly", weakRef.get())
    }

    private companion object {
        fun destination(route: String?, label: String? = null, dialog: Boolean = false): NavDestination {
            val dest = NavDestination(if (dialog) "dialog" else "composable")
            if (route != null) dest.route = route
            if (label != null) dest.label = label
            return dest
        }

        fun backStackEntry(context: Context, destination: NavDestination, state: Lifecycle.State): NavBackStackEntry {
            val entry = NavBackStackEntry.create(
                context = context,
                destination = destination,
                arguments = null,
                hostLifecycleState = state,
            )
            // LifecycleRegistry(this) checks ArchTaskExecutor.isMainThread on JVM; createUnsafe avoids that in headless tests.
            val registry = LifecycleRegistry.createUnsafe(entry)
            if (state == Lifecycle.State.DESTROYED) {
                registry.currentState = Lifecycle.State.CREATED
            }
            registry.currentState = state
            val field = NavBackStackEntry::class.java.getDeclaredField("_lifecycle")
            field.isAccessible = true
            field.set(entry, registry)
            return entry
        }
    }
}
