import org.jetbrains.kotlin.gradle.dsl.JvmTarget
import org.jetbrains.kotlin.gradle.dsl.KotlinVersion

plugins {
    alias(libs.plugins.android.application)
    alias(libs.plugins.kotlin.android)
    alias(libs.plugins.kotlin.compose)
    alias(libs.plugins.ksp)
    id("io.github.risyadul.lionscope")
}

// Compose compatibility checks: `-PsampleComposeBom=2024.06.00 -PsampleNavigationCompose=2.7.7` (defaults: the catalog).
val composeBom = providers.gradleProperty("sampleComposeBom").getOrElse(libs.versions.composeBom.get())
val navigationCompose = providers.gradleProperty("sampleNavigationCompose").getOrElse(libs.versions.navigationCompose.get())
// Saved-state attribution checks against another androidx.fragment: `-PsampleFragment=1.6.2` (default: the catalog).
val sampleFragment = providers.gradleProperty("sampleFragment").orNull
// Release minification override for release-check verification: `-PsampleReleaseMinify=false` (default: true).
val sampleReleaseMinify = providers.gradleProperty("sampleReleaseMinify").map { it.toBoolean() }.getOrElse(true)

lionscope {
    // The sample consumes local project(:lionscope) / project(:lionscope-noop) modules rather than JitPack.
    addDependencies.set(false)
}

android {
    namespace = "io.github.risyadul.lionscope.sample"
    compileSdk = 36

    defaultConfig {
        applicationId = "io.github.risyadul.lionscope.sample"
        minSdk = 23
        targetSdk = 36
        versionCode = 1
        versionName = project.version.toString()
    }

    buildTypes {
        release {
            isMinifyEnabled = sampleReleaseMinify
            isDebuggable = false
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"))
            // Demo only: lets `assembleRelease` produce an installable APK without a release keystore.
            signingConfig = signingConfigs.getByName("debug")
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_1_8
        targetCompatibility = JavaVersion.VERSION_1_8
    }

    buildFeatures {
        compose = true
    }
}

kotlin {
    compilerOptions {
        jvmTarget.set(JvmTarget.JVM_1_8)
        // AGP 8.9's D8/R8 cannot parse Kotlin 2.2 metadata (warnings only); 2.0 matches the SDK modules.
        languageVersion.set(KotlinVersion.KOTLIN_2_0)
        apiVersion.set(KotlinVersion.KOTLIN_2_0)
    }
}

dependencies {
    implementation(libs.kotlin.stdlib.app)
    implementation(libs.androidx.appcompat)
    implementation(libs.androidx.fragment.ktx)
    sampleFragment?.let { implementation("androidx.fragment:fragment:$it") }
    implementation(libs.androidx.recyclerview)
    implementation(libs.androidx.viewpager)
    implementation(libs.androidx.asynclayoutinflater)
    implementation(libs.material)
    implementation(platform("androidx.compose:compose-bom:$composeBom"))
    implementation(libs.compose.ui)
    implementation(libs.compose.foundation)
    implementation(libs.compose.material3)
    implementation(libs.activity.compose)
    implementation("androidx.navigation:navigation-compose:$navigationCompose")
    // The network demo (NetworkActivity) only: the SDK itself does not bring OkHttp.
    implementation(libs.okhttp)
    // The Rx and coroutine stall demos (Home) only: the SDK itself brings neither.
    implementation(libs.rxjava2)
    implementation(libs.rxandroid2)
    implementation(libs.coroutines.android)
    // The storage inspector demo (StorageActivity): a Room database registered with Lionscope.trackDatabase.
    implementation(libs.room.runtime)
    implementation(libs.room.ktx)
    ksp(libs.room.compiler)

    debugImplementation(project(":lionscope"))
    releaseImplementation(project(":lionscope-noop"))
}
