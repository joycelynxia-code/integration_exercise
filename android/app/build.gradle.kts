plugins {
    id("com.android.application")
}

android {
    namespace = "com.example.aprilwebview"
    compileSdk = 34

    defaultConfig {
        applicationId = "com.example.aprilwebview"
        minSdk = 26
        targetSdk = 34
        versionCode = 1
        versionName = "0.1"

        // april's filing app (sandbox). Matches APRIL_BASE_PATH in src/App.tsx.
        buildConfigField("String", "APRIL_BASE_URL", "\"https://tax-sandbox.getapril.com\"")
        // The Vite dev server, reached from the device via `adb reverse tcp:3000 tcp:3000`.
        // Its /api/user-auth-code proxy holds partnerSecret so it never ships in the app.
        buildConfigField("String", "DEV_SERVER_URL", "\"http://localhost:3000\"")
    }

    buildFeatures {
        buildConfig = true
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
}

dependencies {
    implementation("androidx.core:core-ktx:1.13.1")
    implementation("androidx.appcompat:appcompat:1.7.0")
    implementation("androidx.activity:activity-ktx:1.9.2")
}
