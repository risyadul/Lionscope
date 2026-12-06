package io.github.risyadul.lionscope.hooks;

import android.app.Activity;
import android.view.LayoutInflater;
import android.view.View;
import android.view.ViewGroup;
import org.xmlpull.v1.XmlPullParser;

/** Release no-op ABI stub for layout inflation call-site hooks; delegates directly to the original method. */
public final class InflateHooks {

    private InflateHooks() {}

    /** Delegates directly to {@link LayoutInflater#inflate(int, ViewGroup)}. */
    public static View inflate(LayoutInflater inflater, int resource, ViewGroup root) {
        return inflater.inflate(resource, root);
    }

    /** Delegates directly to {@link LayoutInflater#inflate(int, ViewGroup, boolean)}. */
    public static View inflate(LayoutInflater inflater, int resource, ViewGroup root, boolean attachToRoot) {
        return inflater.inflate(resource, root, attachToRoot);
    }

    /** Delegates directly to {@link LayoutInflater#inflate(XmlPullParser, ViewGroup)}. */
    public static View inflate(LayoutInflater inflater, XmlPullParser parser, ViewGroup root) {
        return inflater.inflate(parser, root);
    }

    /** Delegates directly to {@link LayoutInflater#inflate(XmlPullParser, ViewGroup, boolean)}. */
    public static View inflate(LayoutInflater inflater, XmlPullParser parser, ViewGroup root, boolean attachToRoot) {
        return inflater.inflate(parser, root, attachToRoot);
    }

    /** Delegates directly to {@link Activity#setContentView(int)}. */
    public static void setContentView(Activity activity, int layoutResID) {
        activity.setContentView(layoutResID);
    }

    /** Delegates directly to {@link Activity#setContentView(View)}. */
    public static void setContentView(Activity activity, View view) {
        activity.setContentView(view);
    }

    /** Delegates directly to {@link Activity#setContentView(View, ViewGroup.LayoutParams)}. */
    public static void setContentView(Activity activity, View view, ViewGroup.LayoutParams params) {
        activity.setContentView(view, params);
    }
}
