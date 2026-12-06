package io.github.risyadul.lionscope.hooks;

import android.app.Activity;
import android.view.LayoutInflater;
import android.view.View;
import android.view.ViewGroup;
import io.github.risyadul.lionscope.InflateSpanTracker;
import io.github.risyadul.lionscope.SemanticHookSupport;
import org.xmlpull.v1.XmlPullParser;

/**
 * Runtime ABI target for layout inflation call-site rewrites ({@code LayoutInflater.inflate} and
 * {@code Activity.setContentView}, ADR 0005, issue #82).
 *
 * <p>Delegates directly to the original platform method, preserves any exception the platform throws, and
 * contains all non-{@link VirtualMachineError} SDK failures so profiling can never crash layout inflation.
 */
public final class InflateHooks {

    private InflateHooks() {}

    /** Replaces {@code inflater.inflate(resource, root)} call sites. */
    public static View inflate(LayoutInflater inflater, int resource, ViewGroup root) {
        Object token = beginResSafely(inflater, resource);
        try {
            return inflater.inflate(resource, root);
        } finally {
            endSafely(token);
        }
    }

    /** Replaces {@code inflater.inflate(resource, root, attachToRoot)} call sites. */
    public static View inflate(LayoutInflater inflater, int resource, ViewGroup root, boolean attachToRoot) {
        Object token = beginResSafely(inflater, resource);
        try {
            return inflater.inflate(resource, root, attachToRoot);
        } finally {
            endSafely(token);
        }
    }

    /** Replaces {@code inflater.inflate(parser, root)} call sites. */
    public static View inflate(LayoutInflater inflater, XmlPullParser parser, ViewGroup root) {
        Object token = beginParserSafely(inflater, parser);
        try {
            return inflater.inflate(parser, root);
        } finally {
            endSafely(token);
        }
    }

    /** Replaces {@code inflater.inflate(parser, root, attachToRoot)} call sites. */
    public static View inflate(LayoutInflater inflater, XmlPullParser parser, ViewGroup root, boolean attachToRoot) {
        Object token = beginParserSafely(inflater, parser);
        try {
            return inflater.inflate(parser, root, attachToRoot);
        } finally {
            endSafely(token);
        }
    }

    /** Replaces {@code activity.setContentView(layoutResID)} call sites. */
    public static void setContentView(Activity activity, int layoutResID) {
        Object token = beginSetContentViewResSafely(activity, layoutResID);
        try {
            activity.setContentView(layoutResID);
        } finally {
            endSafely(token);
        }
    }

    /** Replaces {@code activity.setContentView(view)} call sites. */
    public static void setContentView(Activity activity, View view) {
        Object token = beginSetContentViewSafely(activity, view);
        try {
            activity.setContentView(view);
        } finally {
            endSafely(token);
        }
    }

    /** Replaces {@code activity.setContentView(view, params)} call sites. */
    public static void setContentView(Activity activity, View view, ViewGroup.LayoutParams params) {
        Object token = beginSetContentViewSafely(activity, view);
        try {
            activity.setContentView(view, params);
        } finally {
            endSafely(token);
        }
    }

    private static Object beginResSafely(LayoutInflater inflater, int resource) {
        try {
            return InflateSpanTracker.beginInflateRes(inflater, resource);
        } catch (VirtualMachineError e) {
            throw e;
        } catch (Throwable t) {
            SemanticHookSupport.logHookFailure("inflate-res", t);
            return null;
        }
    }

    private static Object beginParserSafely(LayoutInflater inflater, XmlPullParser parser) {
        try {
            return InflateSpanTracker.beginInflateParser(inflater, parser);
        } catch (VirtualMachineError e) {
            throw e;
        } catch (Throwable t) {
            SemanticHookSupport.logHookFailure("inflate-parser", t);
            return null;
        }
    }

    private static Object beginSetContentViewResSafely(Activity activity, int layoutResID) {
        try {
            return InflateSpanTracker.beginSetContentViewRes(activity, layoutResID);
        } catch (VirtualMachineError e) {
            throw e;
        } catch (Throwable t) {
            SemanticHookSupport.logHookFailure("set-content-view-res", t);
            return null;
        }
    }

    private static Object beginSetContentViewSafely(Activity activity, View view) {
        try {
            return InflateSpanTracker.beginSetContentView(activity, view);
        } catch (VirtualMachineError e) {
            throw e;
        } catch (Throwable t) {
            SemanticHookSupport.logHookFailure("set-content-view", t);
            return null;
        }
    }

    private static void endSafely(Object token) {
        if (token == null) {
            return;
        }
        try {
            InflateSpanTracker.end(token);
        } catch (VirtualMachineError e) {
            throw e;
        } catch (Throwable t) {
            SemanticHookSupport.logHookFailure("inflate-end", t);
        }
    }
}
