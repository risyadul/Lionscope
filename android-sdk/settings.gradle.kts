pluginManagement {
    includeBuild("lionscope-gradle-plugin")
    repositories {
        google()
        mavenCentral()
        gradlePluginPortal()
    }
}

dependencyResolutionManagement {
    repositoriesMode.set(RepositoriesMode.FAIL_ON_PROJECT_REPOS)
    repositories {
        google()
        mavenCentral()
    }
}

rootProject.name = "lionscope-android"

include(":lionscope", ":lionscope-noop", ":sample", ":ui-helper")
