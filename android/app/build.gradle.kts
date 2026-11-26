plugins {
    id("com.android.application")
}

android {
    namespace = "com.fold8.wallpapers"
    compileSdk = 35

    defaultConfig {
        applicationId = "com.fold8.wallpapers"
        minSdk = 30
        targetSdk = 35
        versionCode = 1
        versionName = "1.0"
    }

    // O app web (../../www) é empacotado como assets do APK
    sourceSets["main"].assets.srcDirs("../../www")

    buildTypes {
        release {
            isMinifyEnabled = false
            // Assinado com a chave de debug para instalar direto (sideload)
            signingConfig = signingConfigs.getByName("debug")
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    androidResources {
        // não comprimir pesos dos modelos de IA
        noCompress += listOf("bin")
    }
}
