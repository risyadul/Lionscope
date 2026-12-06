package io.github.risyadul.lionscope.gradle;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import com.android.build.api.instrumentation.ClassContext;
import com.android.build.api.instrumentation.ClassData;
import io.github.risyadul.lionscope.gradle.hooks.HookConfig;
import io.github.risyadul.lionscope.gradle.hooks.InflateHook;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import org.junit.Test;
import org.objectweb.asm.Opcodes;

/**
 * Golden-bytecode, subtype-owner, {@code super.*} recursion-guard, and switch tests for {@link InflateHook}.
 */
public class InflateHookTest {

    private static final String XML_PARSER_STUB = """
            package org.xmlpull.v1;
            public interface XmlPullParser {}
            """;

    private static final String VIEW_STUB = """
            package android.view;
            public class View {}
            """;

    private static final String VIEW_GROUP_STUB = """
            package android.view;
            public class ViewGroup extends View {
                public static class LayoutParams {}
            }
            """;

    private static final String LAYOUT_INFLATER_STUB = """
            package android.view;
            import org.xmlpull.v1.XmlPullParser;
            public class LayoutInflater {
                public View inflate(int resource, ViewGroup root) { return new View(); }
                public View inflate(int resource, ViewGroup root, boolean attachToRoot) { return new View(); }
                public View inflate(XmlPullParser parser, ViewGroup root) { return new View(); }
                public View inflate(XmlPullParser parser, ViewGroup root, boolean attachToRoot) { return new View(); }
            }
            """;

    private static final String ACTIVITY_STUB = """
            package android.app;
            import android.view.View;
            import android.view.ViewGroup;
            public class Activity {
                public void setContentView(int layoutResID) {}
                public void setContentView(View view) {}
                public void setContentView(View view, ViewGroup.LayoutParams params) {}
            }
            """;

    private static final String DIALOG_STUB = """
            package android.app;
            public class Dialog {
                public void setContentView(int layoutResID) {}
            }
            """;

    private static final String INFLATE_HOOKS_STUB = """
            package io.github.risyadul.lionscope.hooks;
            import android.app.Activity;
            import android.view.LayoutInflater;
            import android.view.View;
            import android.view.ViewGroup;
            import java.util.ArrayList;
            import java.util.List;
            import org.xmlpull.v1.XmlPullParser;
            public final class InflateHooks {
                public static final List<String> LOG = new ArrayList<String>();
                public static View inflate(LayoutInflater inflater, int resource, ViewGroup root) {
                    LOG.add("inflate2:" + resource);
                    return inflater.inflate(resource, root);
                }
                public static View inflate(LayoutInflater inflater, int resource, ViewGroup root, boolean attachToRoot) {
                    LOG.add("inflate3:" + resource + ":" + attachToRoot);
                    return inflater.inflate(resource, root, attachToRoot);
                }
                public static View inflate(LayoutInflater inflater, XmlPullParser parser, ViewGroup root) {
                    LOG.add("inflateParser2");
                    return inflater.inflate(parser, root);
                }
                public static View inflate(LayoutInflater inflater, XmlPullParser parser, ViewGroup root, boolean attachToRoot) {
                    LOG.add("inflateParser3:" + attachToRoot);
                    return inflater.inflate(parser, root, attachToRoot);
                }
                public static void setContentView(Activity activity, int layoutResID) {
                    LOG.add("setContentViewRes:" + layoutResID);
                    activity.setContentView(layoutResID);
                }
                public static void setContentView(Activity activity, View view) {
                    LOG.add("setContentViewView");
                    activity.setContentView(view);
                }
                public static void setContentView(Activity activity, View view, ViewGroup.LayoutParams params) {
                    LOG.add("setContentViewViewParams");
                    activity.setContentView(view, params);
                }
            }
            """;

    private static final String SAMPLE_ACTIVITY_FIXTURE = """
            package fixture;
            import android.app.Activity;
            import android.app.Dialog;
            import android.view.LayoutInflater;
            import android.view.View;
            import android.view.ViewGroup;
            import org.xmlpull.v1.XmlPullParser;
            public class SampleActivity extends Activity {
                @Override
                public void setContentView(int layoutResID) {
                    // INVOKESPECIAL super.setContentView must NEVER be rewritten (prevents infinite recursion).
                    super.setContentView(layoutResID);
                }
                public void render(LayoutInflater inflater, XmlPullParser parser, Dialog dialog) {
                    setContentView(101);
                    View v = inflater.inflate(202, null);
                    inflater.inflate(203, null, false);
                    inflater.inflate(parser, null);
                    inflater.inflate(parser, null, true);
                    setContentView(v);
                    setContentView(v, new ViewGroup.LayoutParams());
                    // Non-Activity Dialog.setContentView must NOT be rewritten.
                    dialog.setContentView(303);
                }
            }
            """;

    @Test
    public void rewritesInflateAndActivitySetContentViewMatchesGoldenSkipsSuperAndDialog() throws Exception {
        Map<String, String> sources = new LinkedHashMap<>();
        sources.put("org/xmlpull/v1/XmlPullParser.java", XML_PARSER_STUB);
        sources.put("android/view/View.java", VIEW_STUB);
        sources.put("android/view/ViewGroup.java", VIEW_GROUP_STUB);
        sources.put("android/view/LayoutInflater.java", LAYOUT_INFLATER_STUB);
        sources.put("android/app/Activity.java", ACTIVITY_STUB);
        sources.put("android/app/Dialog.java", DIALOG_STUB);
        sources.put("io/github/risyadul/lionscope/hooks/InflateHooks.java", INFLATE_HOOKS_STUB);
        sources.put("fixture/SampleActivity.java", SAMPLE_ACTIVITY_FIXTURE);
        Map<String, byte[]> compiled = BytecodeGoldenHarness.compileJava8(sources);

        ClassContext ctx = stubClassContext(
                "fixture.SampleActivity",
                Map.of(
                        "fixture.SampleActivity", List.of("android.app.Activity", "java.lang.Object"),
                        "android.app.Dialog", List.of("java.lang.Object")));

        InflateHook hook = new InflateHook();
        HookConfig config = HookConfig.defaults(LibraryTable.empty());
        byte[] transformed = BytecodeGoldenHarness.transformAndVerify(
                compiled.get("fixture/SampleActivity"),
                cv -> hook.createClassVisitor(Opcodes.ASM9, cv, ctx, config),
                compiled);

        BytecodeGoldenHarness.assertMatchesGolden("inflate-call-site-hook", transformed);

        String disasm = BytecodeGoldenHarness.disassembleNormalized(transformed);
        assertTrue(disasm.contains("INVOKESPECIAL android/app/Activity.setContentView (I)V"));
        assertTrue(disasm.contains("INVOKEVIRTUAL android/app/Dialog.setContentView (I)V"));

        // Execute at runtime to verify every rewritten call invokes InflateHooks cleanly without recursion.
        Map<String, byte[]> runtime = new LinkedHashMap<>(compiled);
        runtime.put("fixture/SampleActivity", transformed);
        ClassLoader cl = BytecodeGoldenHarness.loadInMemory(runtime);

        Class<?> activityClass = cl.loadClass("fixture.SampleActivity");
        Class<?> inflaterClass = cl.loadClass("android.view.LayoutInflater");
        Class<?> parserClass = cl.loadClass("org.xmlpull.v1.XmlPullParser");
        Class<?> dialogClass = cl.loadClass("android.app.Dialog");
        Class<?> hooksClass = cl.loadClass("io.github.risyadul.lionscope.hooks.InflateHooks");

        Object activity = activityClass.getDeclaredConstructor().newInstance();
        Object inflater = inflaterClass.getDeclaredConstructor().newInstance();
        Object dialog = dialogClass.getDeclaredConstructor().newInstance();

        activityClass
                .getMethod("render", inflaterClass, parserClass, dialogClass)
                .invoke(activity, inflater, null, dialog);

        @SuppressWarnings("unchecked")
        List<String> log = (List<String>) hooksClass.getField("LOG").get(null);
        assertEquals(
                List.of(
                        "setContentViewRes:101",
                        "inflate2:202",
                        "inflate3:203:false",
                        "inflateParser2",
                        "inflateParser3:true",
                        "setContentViewView",
                        "setContentViewViewParams"),
                log);
    }

    @Test
    public void respectsSemanticInflateSwitch() {
        InflateHook hook = new InflateHook();
        HookConfig disabled = new HookConfig(
                true, true, true, true, true, Set.of(), Set.of(), true, true, true, false, true, LibraryTable.empty());
        assertFalse(hook.isEnabled(disabled));
        assertTrue(hook.isEnabled(HookConfig.defaults(LibraryTable.empty())));
    }

    private static ClassContext stubClassContext(String currentName, Map<String, List<String>> superClassesByDotName) {
        ClassData current = makeClassData(currentName, superClassesByDotName.getOrDefault(currentName, List.of()));
        return new ClassContext() {
            @Override
            public ClassData getCurrentClassData() {
                return current;
            }

            @Override
            public ClassData loadClassData(String className) {
                List<String> supers = superClassesByDotName.get(className);
                return supers == null ? null : makeClassData(className, supers);
            }
        };
    }

    private static ClassData makeClassData(String dotName, List<String> supers) {
        return new ClassData() {
            @Override
            public String getClassName() {
                return dotName;
            }

            @Override
            public List<String> getClassAnnotations() {
                return List.of();
            }

            @Override
            public List<String> getInterfaces() {
                return List.of();
            }

            @Override
            public List<String> getSuperClasses() {
                return supers;
            }
        };
    }
}
