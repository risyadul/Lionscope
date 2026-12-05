# androidx.startup instantiates the initializer reflectively from manifest meta-data.
-keep class io.github.risyadul.lionscope.LionscopeInitializer { <init>(); }

# Inflation tracking delegates to AppCompat by name and through these public methods. If a shrunk build renamed
# them, AppCompat activities would be mistaken for plain ones and lose AppCompat's widget substitution.
-keepnames class androidx.appcompat.app.AppCompatActivity
-keepnames class androidx.appcompat.app.AppCompatDelegate
-keepclassmembers class androidx.appcompat.app.AppCompatActivity {
    public androidx.appcompat.app.AppCompatDelegate getDelegate();
}
-keepclassmembers class androidx.appcompat.app.AppCompatDelegate {
    public android.view.View createView(android.view.View, java.lang.String, android.content.Context, android.util.AttributeSet);
}

# Startup TTFD tracking hooks androidx.activity's FullyDrawnReporter reflectively when present.
-dontwarn androidx.activity.**
-keepclassmembers class androidx.activity.ComponentActivity {
    public androidx.activity.FullyDrawnReporter getFullyDrawnReporter();
}
-keepclassmembers class androidx.activity.FullyDrawnReporter {
    public boolean isFullyDrawnReported();
    public void addOnReportDrawnListener(kotlin.jvm.functions.Function0);
}

# Plugin-generated build info and library table are read reflectively when the Gradle plugin is applied.
-dontwarn io.github.risyadul.lionscope.internal.**
-keep class io.github.risyadul.lionscope.internal.LionscopeBuildInfo { public static final java.lang.String *; }
-keep class io.github.risyadul.lionscope.internal.LionscopeLibraries { public static *; }

# OkHttp is compileOnly: only Lionscope.okHttpInterceptor() and its classes use it, so apps without OkHttp (which never
# call it) must still shrink without missing-class errors.
-dontwarn okhttp3.**
-dontwarn okio.**

# RxJava 2 is compileOnly: its hooks (RxJava2Hooks) are loaded only when the app has RxJava 2.
-dontwarn io.reactivex.**
-dontwarn org.reactivestreams.**
# The hooks find observeOn operators by class name, name operators by their classes and walk a chain through these
# fields: a shrunk debug build keeps those names (it still removes what is unused).
-keepnames class io.reactivex.internal.operators.**
-keepnames class io.reactivex.internal.observers.**
-keepnames class io.reactivex.internal.subscribers.**
-keepclassmembernames class io.reactivex.internal.** {
    *** downstream;
    *** actual;
    *** onNext;
    *** onSuccess;
    *** onComplete;
    *** onCallback;
}
