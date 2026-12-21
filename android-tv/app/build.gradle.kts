plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

import java.io.File

// 正式签名凭据由 CI 从 GitHub Secrets 注入（见 .github/workflows/android-tv-apk.yml）：
//   ANDROID_KEYSTORE_FILE / ANDROID_KEYSTORE_PASSWORD / ANDROID_KEY_ALIAS / ANDROID_KEY_PASSWORD
// 未配置时回退到 debug 签名，保证 fork / 本地仍能直接编译安装。
val releaseKeystorePath = System.getenv("ANDROID_KEYSTORE_FILE")
val releaseKeystore: File? = releaseKeystorePath?.takeIf { it.isNotBlank() }?.let { File(it) }
val hasReleaseSigning = releaseKeystore != null && releaseKeystore!!.exists()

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

    signingConfigs {
        if (hasReleaseSigning) {
            create("release") {
                storeFile = releaseKeystore
                storePassword = System.getenv("ANDROID_KEYSTORE_PASSWORD")
                keyAlias = System.getenv("ANDROID_KEY_ALIAS")
                keyPassword = System.getenv("ANDROID_KEY_PASSWORD")
            }
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = false
            if (hasReleaseSigning) signingConfig = signingConfigs.getByName("release")
        }
    }
}

dependencies {
    implementation("androidx.core:core-ktx:1.13.1")
    implementation("androidx.appcompat:appcompat:1.7.0")
}
