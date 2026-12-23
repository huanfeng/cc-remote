import java.net.URI
import java.security.MessageDigest
import org.jetbrains.kotlin.gradle.dsl.JvmTarget

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

// sherpa-onnx's Android library (JNI + Kotlin API, onnxruntime linked in).
// Not committed: downloaded once and checked against the release's SHA-256.
val sherpaVersion = "2.0.4"
val sherpaAar = "sherpa-onnx-static-link-onnxruntime-$sherpaVersion.aar"
val sherpaSha256 = "0a8a733aeec4da28f0a22375606ee1c7d8b9c7125babd707a9a0d4e3a3975087"

val fetchSherpa by tasks.registering {
    val out = layout.projectDirectory.file("libs/$sherpaAar")
    outputs.file(out)
    doLast {
        val file = out.asFile
        fun sha(f: File) = MessageDigest.getInstance("SHA-256").digest(f.readBytes()).joinToString("") { "%02x".format(it) }
        if (file.isFile && sha(file) == sherpaSha256) return@doLast
        file.parentFile.mkdirs()
        val url = "https://github.com/k2-fsa/sherpa-onnx/releases/download/v$sherpaVersion/$sherpaAar"
        logger.lifecycle("Downloading $url")
        val tmp = File(file.path + ".part")
        URI(url).toURL().openStream().use { input -> tmp.outputStream().use { input.copyTo(it) } }
        check(sha(tmp) == sherpaSha256) { "$sherpaAar: checksum mismatch" }
        tmp.renameTo(file)
    }
}
tasks.named("preBuild") { dependsOn(fetchSherpa) }

android {
    namespace = "io.github.huanfeng.voicelab"
    compileSdk = 37

    defaultConfig {
        applicationId = "io.github.huanfeng.voicelab"
        minSdk = 29
        targetSdk = 37
        versionCode = 2
        versionName = "0.2.0"
        ndk { abiFilters += listOf("arm64-v8a") }
    }

    buildTypes {
        release {
            isMinifyEnabled = false
            // A test build: sign with the debug key so it installs without setup.
            signingConfig = signingConfigs.getByName("debug")
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    packaging { jniLibs { useLegacyPackaging = true } }
}

kotlin { compilerOptions { jvmTarget.set(JvmTarget.JVM_17) } }

dependencies {
    implementation(files("libs/$sherpaAar"))
    testImplementation("junit:junit:4.13.2")
}
