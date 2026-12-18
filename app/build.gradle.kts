plugins {
    alias(libs.plugins.android.application)
    alias(libs.plugins.kotlin.android)
}

// Android 分发：v7 / v8 分开打包（见 AGENTS.md「Android 分发：v7 / v8 分开打包」）。
// 默认只打 v8（arm64-v8a，测试常用）；需要 v7 包时传 -PlifeboardAbi=armeabi-v7a，
// 多 ABI 用逗号分隔（如 -PlifeboardAbi=arm64-v8a,armeabi-v7a）。
val configuredAbis: List<String> =
    (findProperty("lifeboardAbi") as String?)
        ?.split(",")
        ?.map { it.trim() }
        ?.filter { it.isNotEmpty() }
        ?.takeIf { it.isNotEmpty() }
        ?: listOf("arm64-v8a")

android {
    namespace = "com.lifeboard.app"
    compileSdk = 36

    defaultConfig {
        applicationId = "com.lifeboard.app"
        minSdk = 29
        targetSdk = 36
        // 版本号规则（别再手工维护 versionCode）：
        //
        // - versionName 由人决定，改功能时手动提升，用来在设备上认出「装的是哪一版」
        // - versionCode 由构建时间自动生成，**每次构建必然递增**
        //
        // 为什么不让 versionCode 也手工写：忘了加就会覆盖安装失败
        // （adb 报 INSTALL_FAILED_VERSION_DOWNGRADE），而且从 APK 上看不出差别；
        // 自动递增后「有新代码就一定装得上」，不需要任何人记得这件事。
        //
        // 取分钟计数而不是秒：同一分钟内重复构建不撞号，数值也不会长到没法看。
        // 不再对 10000 取模：取模约每 7 天回绕一次，回绕后新包会小于已装包的
        // versionCode，导致 INSTALL_FAILED_VERSION_DOWNGRADE（无法降级安装）。
        // 当前 epoch 分钟约 2.9e7，远低于 Android 上限 2.1e9，可长期单调递增。
        val buildStamp = (System.currentTimeMillis() / 60_000L).toInt()
        versionCode = 10_000 + buildStamp
        versionName = "0.5.0"
        // 原 :server 的 androidTest 已并入本模块（M3-3.6）。
        // CredentialVault 依赖 Android Keystore / GCM，JVM 单测覆盖不到，只能真机跑。
        testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"
        // jniLibs.srcDir 会打包 build/rust-jni 下所有 ABI 目录：本机试编过模拟器用的
        // x86_64 时，APK 会凭空多出约 30MB。这里只保留 configuredAbis（默认 v8），
        // 防止模拟器产物或其他 ABI 混进分发包。
        ndk {
            abiFilters += configuredAbis
        }
    }

    // 内测分发用的签名：复用 AGP 自带的 debug 证书，这样 release 包也能直接安装，
    // 且与 debug 包的签名一致——同一个设备上换装不需要先卸载。
    //
    // 请注意这不是生产签名。密钥库在 ~/.android/debug.keystore，口令公开为 android，
    // 任何人拿到它都能签出「同签名」的包。等项目要正式发布时必须换成自己的密钥库，
    // 并去掉这里的 signingConfigs.release。
    signingConfigs {
        create("release") {
            initWith(getByName("debug"))
        }
    }

    // LSPosed 加载 Legacy 模块入口时走 LspModuleClassLoader（ByteBufferDexClassLoader），
    // 加载的是 APK 内全部 dex，入口类在哪个 classesN.dex 都能正常加载。
    // 详见 docs/postmortem_lsposed_injection.md：曾误判"入口必须在 classes.dex"，
    // 据此写的 main-dex-list / 重排 dex 均为无效负债，已删除，不要重新引入。
    //
    // 仍需避免的是引入体积大又非必需的依赖（典型 material-icons-extended 约 40MB）。

    buildTypes {
        release {
            isMinifyEnabled = false
            signingConfig = signingConfigs.getByName("release")
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro",
            )
        }
        debug {
            isMinifyEnabled = false
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    kotlin {
        compilerOptions {
            jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17)
        }
    }

    buildFeatures {
        buildConfig = true
    }

    packaging {
        resources {
            excludes += "/META-INF/{AL2.0,LGPL2.1}"
            // 注意：不可排除 /META-INF/xposed/*，LSPosed 模块元数据就在此目录下
            merges += "/META-INF/xposed/*"
        }
    }
}

// Compose 回滚壳已删除（见 feature_qcbooklog_plugin 的 M5），
// 原先为压制 Vico 传递的 compose 1.12.1 而写的版本约束一并移除。

// ───────── M3：前端产物进 APK assets ─────────

/**
 * 把 `web/dist` 拷进 `assets/web/`，供 [com.lifeboard.app.WebShellActivity] 拦截加载。
 *
 * 前置：先在 `web/` 里 `npm run build`。缺产物不会让构建失败——
 * 壳会显示一页「前端资源缺失」的指引，比构建期报错更容易让使用者明白怎么做。
 */
// 用 Sync 而不是 Copy：Vite 每次构建都会换 hash 文件名，Copy 只增不删，
// 旧的 index-*.js 会一直留在 assets 里，既让 APK 膨胀，也让被缓存的旧入口页仍能加载旧代码。
val copyWebDistToAssets = tasks.register<Sync>("copyWebDistToAssets") {
    from(rootProject.layout.projectDirectory.dir("web/dist"))
    into(layout.buildDirectory.dir("generated/web-assets/web"))
}

android.sourceSets.getByName("main").assets.srcDir(
    layout.buildDirectory.dir("generated/web-assets"),
)

// 仅将双端共用的视口样本打入调试包，避免附带测试脚本和录屏。
val copyViewportSample = tasks.register<Sync>("copyViewportSample") {
    from(rootProject.layout.projectDirectory.file("web/tests/fixtures/immersive/viewport.html"))
    into(layout.buildDirectory.dir("generated/viewport-assets"))
}
android.sourceSets.getByName("debug").assets.srcDir(layout.buildDirectory.dir("generated/viewport-assets"))
tasks.matching { it.name == "mergeDebugAssets" || it.name.contains("Debug") && it.name.contains("lint", true) }.configureEach {
    dependsOn(copyViewportSample)
}

// ───────── Phase 6：Rust 核心产物 ─────────
//
// - `build/rust-jni/<abi>/liblifeboard_core.so`：由 `scripts/build-rust-android.ps1`
//   交叉编译，落在已忽略的 `build/`；目录不存在时 Gradle 忽略，未跑 Rust 构建
//   的机器仍可出包（灰度回滚前提）。
// - `app/src/uniffi/java/`：uniffi-bindgen 生成的 Kotlin 绑定，**随仓库提交**。
//   这样 Android 构建不依赖 Rust/NDK；绑定由脚本重新生成，禁止手改。
android.sourceSets.getByName("main").jniLibs.srcDir(
    rootProject.layout.projectDirectory.dir("build/rust-jni"),
)

android.sourceSets.getByName("main").java.srcDir(
    rootProject.layout.projectDirectory.dir("app/src/uniffi/java"),
)

tasks.matching { it.name.startsWith("merge") && it.name.endsWith("Assets") }.configureEach {
    dependsOn(copyWebDistToAssets)
}

// Lint 的模型/报告任务会读取 assets（包含上面 Sync 出来的 web-assets）。
// Gradle 8.14+ 会对「读取了未声明依赖的任务输出」直接报错，assembleRelease 里的
// lintVital 首当其冲：不显式声明就会构建失败，而不是只给个警告。
tasks.matching { it.name.startsWith("lint") || it.name.contains("Lint") }.configureEach {
    dependsOn(copyWebDistToAssets)
}

dependencies {
    // UniFFI 生成的 Kotlin 绑定依赖 JNA（打包 aar 才带 Android 的 libjnidispatch）
    implementation("net.java.dev.jna:jna:${libs.versions.jna.get()}@aar")

    implementation(project(":core")) {
        // :core 已改为 KMP 双目标，Android 侧必须显式取 androidJvm 变体
        attributes {
            attribute(
                org.jetbrains.kotlin.gradle.plugin.KotlinPlatformType.attribute,
                org.jetbrains.kotlin.gradle.plugin.KotlinPlatformType.androidJvm,
            )
        }
    }
    // 原 :server 已并入本模块（M3-3.6）：Android 平台实现不再单独成库。
    // 这么做不是为了少一个 Gradle 模块，而是因为「:server」这个名字已经名不副实——
    // 里面没有任何服务端逻辑，只有 Android 侧实现；而它与 :app 之间那条
    // implementation 边界从未被真正使用过（两者永远同时打包进同一个 APK）。
    // JS 插件运行时：提供 QuickJS 引擎，JS 插件适配器基于它实现 SourcePlugin
    implementation(project(":js-engine"))
    // 共享层：平台接口（RemindBackend 等）来自这里，M1 起 ViewModel 用构造注入而非 AndroidViewModel
    implementation(project(":shared")) {
        attributes {
            attribute(
                org.jetbrains.kotlin.gradle.plugin.KotlinPlatformType.attribute,
                org.jetbrains.kotlin.gradle.plugin.KotlinPlatformType.androidJvm,
            )
        }
    }

    implementation(libs.androidx.core.ktx)
    implementation(libs.androidx.lifecycle.runtime.ktx)
    // WebShellActivity 只需要 ComponentActivity / ActivityResult / OnBackPressed，
    // activity-ktx 就够了；activity-compose 随 Compose 壳一起删除
    implementation(libs.androidx.activity.ktx)
    // M4：沉浸页皮肤用 WebViewCompat 的 document-start 注入；
    // 只有这一处用到，不引入额外 UI 依赖
    implementation(libs.androidx.webkit)

    // 以下三项随原 :server 一并并进来：
    // - work-runtime-ktx：DailyAggregateWorker 等后台聚合
    // - okhttp：小米健康插件客户端与 JS 插件的 HTTP 桥
    // - org.json：插件清单与 JS 侧的数据交换
    implementation(libs.androidx.work.runtime.ktx)
    implementation(libs.okhttp)

    implementation(libs.kotlinx.coroutines.android)
    // 扫码入库（QCBookLog M1）：zxing-android-embedded 提供相机预览与条码解码，
    // 宿主只负责包一层 Activity 与桥方法
    implementation(libs.zxing.android.embedded)
    // 系统级后台音频（Media3）：ExoPlayer 作为 Android 播放真源，
    // MediaSessionService 负责前台服务、媒体会话与通知/锁屏控制
    implementation(libs.androidx.media3.exoplayer)
    implementation(libs.androidx.media3.session)
    // M3：Web 壳的 JS 接口要拼 `__lifeboardResolve` 的 JSON 字面量，
    // 用与桥/DTO 同一套 kotlinx.serialization（shared 里是 implementation，不外溢）
    implementation(libs.kotlinx.serialization.json)

    // 纯逻辑（页签名归一化、布局状态判定）在 JVM 单测里验证，
    // 不必为了跑几个纯函数上真机
    testImplementation(libs.junit)
    // 插件清单与 JS 桥的单测要解析 JSON
    testImplementation(libs.org.json)

    // 真机测试：CredentialVault 依赖 Android Keystore / GCM，JVM 单测无法覆盖
    androidTestImplementation(libs.androidx.test.junit)
    androidTestImplementation(libs.androidx.test.runner)

    // Legacy Xposed API 桩：compileOnly，运行时由 LSPosed 注入
    compileOnly(libs.legacy.xposed.api)
}
