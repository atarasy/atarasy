import com.android.build.api.variant.ResValue
import java.net.URI

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
    id("org.jetbrains.kotlin.plugin.compose")
}

android {
    namespace = "dev.atarasy.prototype"
    compileSdk = 36

    defaultConfig {
        applicationId = "dev.atarasy.prototype"
        minSdk = 28
        targetSdk = 36
        versionCode = 1
        versionName = "0.1.0"
        val leaveConfirmation = providers.gradleProperty("atarasyLeaveConfirmation").orElse("false").get()
        require(leaveConfirmation == "true" || leaveConfirmation == "false")
        resValue("bool", "atarasy_leave_confirmation", leaveConfirmation)
        val fencedHostMove = providers.gradleProperty("atarasyFencedHostMove").orElse("false").get()
        require(fencedHostMove == "true" || fencedHostMove == "false")
        resValue("bool", "atarasy_fenced_host_move", fencedHostMove)
        resValue("string", "atarasy_recovery_notice_channel", providers.gradleProperty("atarasyRecoveryNoticeChannel").orElse("").get())
        resValue("string", "atarasy_move_target_name", providers.gradleProperty("atarasyMoveTargetName").orElse("").get())
        resValue("string", "atarasy_move_target_origin", providers.gradleProperty("atarasyMoveTargetOrigin").orElse("").get())
        resValue("string", "google_app_id", providers.gradleProperty("atarasyFirebaseAppId").orElse("").get())
        resValue("string", "google_api_key", providers.gradleProperty("atarasyFirebaseApiKey").orElse("").get())
        resValue("string", "gcm_defaultSenderId", providers.gradleProperty("atarasyFirebaseSenderId").orElse("").get())
        resValue("string", "project_id", providers.gradleProperty("atarasyFirebaseProjectId").orElse("").get())
        testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"
    }

    buildFeatures { compose = true }
    packaging { resources.excludes += "/META-INF/{AL2.0,LGPL2.1}" }

    buildTypes {
        debug {
            resValue("string", "atarasy_production_member_origin", "")
        }
        release {
            isMinifyEnabled = true
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    testOptions { unitTests.isReturnDefaultValues = true }
    lint { disable += setOf("AndroidGradlePluginVersion", "GradleDependency", "NewerVersionAvailable") }
}

androidComponents {
    onVariants(selector().withBuildType("release")) { variant ->
        val moveOrigin = providers.gradleProperty("atarasyMoveTargetOrigin").orElse("").get()
        val moveName = providers.gradleProperty("atarasyMoveTargetName").orElse("").get()
        val fencedMove = providers.gradleProperty("atarasyFencedHostMove").orElse("false").get() == "true"
        val productionOrigin = providers.gradleProperty("atarasyProductionMemberOrigin").orElse("").map { configured ->
            val uri = runCatching { URI(configured) }.getOrNull()
            val host = uri?.host?.lowercase()?.trimEnd('.')
            require(uri != null && uri.scheme == "https" && !host.isNullOrEmpty() && host != "api-dev.vox.delivery" &&
                uri.userInfo == null && uri.query == null && uri.fragment == null &&
                (uri.path.isNullOrEmpty() || uri.path == "/") && (uri.port == -1 || uri.port in 1..65535)) {
                "Set atarasyProductionMemberOrigin to an approved HTTPS origin on a separate relying-party host."
            }
            require(moveOrigin.isNotBlank() == moveName.isNotBlank()) {
                "Provide both atarasyMoveTargetOrigin and atarasyMoveTargetName for a release move target."
            }
            require(fencedMove == moveOrigin.isNotBlank()) {
                "A release move target requires atarasyFencedHostMove=true, and the fenced protocol requires a target."
            }
            val port = if (uri.port == 443) -1 else uri.port
            ResValue(URI("https", null, host, port, null, null, null).toASCIIString())
        }
        variant.resValues.put(variant.makeResValueKey("string", "atarasy_production_member_origin"), productionOrigin)
    }
}

kotlin {
    compilerOptions {
        jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17)
    }
}

dependencyLocking {
    lockMode.set(LockMode.STRICT)
}

val lockedClasspaths = setOf(
    "debugCompileClasspath", "debugRuntimeClasspath",
    "releaseCompileClasspath", "releaseRuntimeClasspath",
    "debugUnitTestCompileClasspath", "debugUnitTestRuntimeClasspath",
    "releaseUnitTestCompileClasspath", "releaseUnitTestRuntimeClasspath",
    "debugAndroidTestCompileClasspath", "debugAndroidTestRuntimeClasspath",
)
configurations.matching { it.name in lockedClasspaths }.configureEach {
    resolutionStrategy.activateDependencyLocking()
}

dependencies {
    val composeBom = platform("androidx.compose:compose-bom:2025.03.01")
    implementation(composeBom)
    androidTestImplementation(composeBom)
    implementation("androidx.activity:activity-compose:1.10.1")
    implementation("androidx.compose.material3:material3")
    implementation("androidx.compose.ui:ui")
    implementation("androidx.compose.ui:ui-tooling-preview")
    implementation("androidx.credentials:credentials:1.6.0")
    implementation("androidx.credentials:credentials-play-services-auth:1.6.0")
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-core:1.9.0")
    implementation("org.jetbrains.kotlinx:kotlinx-serialization-json:1.7.3")
    implementation(platform("com.google.firebase:firebase-bom:34.19.0"))
    implementation("com.google.firebase:firebase-messaging")
    implementation("com.google.firebase:firebase-installations")
    debugImplementation("androidx.compose.ui:ui-tooling")
    testImplementation("junit:junit:4.13.2")
}
