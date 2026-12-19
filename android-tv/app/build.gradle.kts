plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

android {
    namespace = "com.maidong.ktv.tv"
    compileSdk = 35

    defaultConfig {
        applicationId = "com.maidong.ktv.tv"
        minSdk = 23
        targetSdk = 35
        // CI 通过 -PappVersionCode=... -PappVersionName=... 传入；本地构建用默认值
        versionCode = project.findProperty("appVersionCode")?.toString()?.toIntOrNull() ?: 1
        versionName = project.findProperty("appVersionName")?.toString() ?: "1.0.0"
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    kotlinOptions {
        jvmTarget = "17"
    }

    buildTypes {
        release {
            isMinifyEnabled = false
        }
    }
}

dependencies {
    implementation("androidx.core:core-ktx:1.13.1")
    implementation("androidx.appcompat:appcompat:1.7.0")
}
