pluginManagement {
    buildscript {
        repositories { google() }
        dependencies {
            // The R8 bundled with AGP 8.11 predates Kotlin 2.4 metadata.
            classpath("com.android.tools:r8:9.1.57")
        }
    }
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

rootProject.name = "AtarasyAndroid"
include(":app")
