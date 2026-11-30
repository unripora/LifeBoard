// M0 可行性验证骨架：Windows 桌面外壳
plugins {
    alias(libs.plugins.kotlin.multiplatform)
    alias(libs.plugins.compose.multiplatform)
    alias(libs.plugins.kotlin.compose)
}

kotlin {
    jvm("desktop") {
        compilerOptions {
            jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17)
        }
    }

    sourceSets {
        // 命名目标（jvm("desktop")）没有类型安全的访问器，按名查找
        getByName("desktopMain").dependencies {
            implementation(project(":shared"))
            implementation(compose.desktop.currentOs)
            implementation(compose.material3)
            // `DashboardViewModel` 继承 `androidx.lifecycle.ViewModel`。
            // 这里原本没显式依赖 lifecycle，编译 `Main.kt` 时只在
            // 「读取 ViewModel 的父类型」这一步报错，看不出是缺依赖——
            // 版本必须与 `shared` 里的 composeLifecycle 一致（2.9.6），
            // 否则同一个 ViewModel 类会被两份 lifecycle-common 认成不同类
            implementation(libs.compose.lifecycle.viewmodel)
            // `Dispatchers.Main` 在 JVM 上没有默认实现，`viewModelScope.launch { }`
            // （`DashboardViewModel`、`LogViewModel` 都在用）会抛
            // 「Module with the Main dispatcher is missing」。
            // 这个坐标把 Main 映射到 Swing 的 EDT，必须与 coroutines-core 同版本
            implementation(libs.kotlinx.coroutines.swing)
            // M4-4.3：DPAPI（CryptProtectData / CryptUnprotectData）走 JNA，
            // 让 Windows 依据当前登录用户派生密钥，应用不保存任何主密钥
            implementation(libs.jna)
            // M2：Web 桌面壳（JFrame + JCEF）。
            // jcefmaven 只带 Java 侧封装，原生库在下面单独声明
            implementation(libs.jcefmaven)
            // Windows x64 原生库随依赖分发：jcefmaven 优先从 classpath
            // 找 `jcef-natives-windows-amd64-<tag>.tar.gz`，找不到才去 GitHub 下载。
            // 走依赖是为了两件事：构建可复现、安装包自带原生库（首启不联网）
            runtimeOnly(libs.jcef.natives.windows.amd64)
            // 桥方法的入参/返回值是 `JsonElement`，它出现在 `ApplicationBridge`
            // 的公开签名里。`shared` 用 implementation 引的序列化，桌面端要自己声明
            implementation(libs.kotlinx.serialization.json)
        }

        // 桌面端自己的单测（M4）：DPAPI 加解密、进程内调度的行为都只有
        // 在真实桌面上跑才有意义（DPAPI 依赖当前 Windows 登录用户，
        // 用 mock 反而测不到「换账户后解不开」这条真正的约束）
        getByName("desktopTest").dependencies {
            implementation(kotlin("test"))
        }
    }
}

// 桌面端含少量 Java 源码（`org.cef.browser` 下的离屏浏览器，必须继承 JCEF 的
// 包级私有基类）。javac 默认按本机 JDK 编译，与上面 Kotlin 的 17 目标不一致会直接报
// 「Inconsistent JVM-target compatibility」，这里显式对齐
tasks.withType<JavaCompile>().configureEach {
    sourceCompatibility = JavaVersion.VERSION_17.toString()
    targetCompatibility = JavaVersion.VERSION_17.toString()
}

compose.desktop {    application {
        mainClass = "com.lifeboard.desktop.MainKt"
        nativeDistributions {
            targetFormats(org.jetbrains.compose.desktop.application.dsl.TargetFormat.Msi)
            packageName = "LifeBoard"
            packageVersion = "1.0.0"
        }
    }
}

// ───────── M2：前端产物进桌面资源 ─────────

/**
 * 把 `web/dist` 拷进桌面端资源目录下的 `web/`。
 *
 * 为什么拷而不是直接 `srcDir(rootProject/web/dist)`：
 * - 资源要落在 **`web/` 子目录**里，`WebAssets` 才有一个固定的根可以拼路径；
 *   直接当资源根会让 `index.html` 和 `icon.png` 混在同一层
 * - `web/dist` 在 `.gitignore` 里，构建产物不该被当成源码目录扫描
 *
 * 前置：先在 `web/` 里 `npm run build`。缺产物不会让构建失败——桌面壳会
 * 显示一页「前端资源缺失」的指引，比构建期报错更容易让使用者明白怎么做。
 */
val copyWebDist = tasks.register<Copy>("copyWebDist") {
    from(rootProject.layout.projectDirectory.dir("web/dist"))
    into(layout.buildDirectory.dir("generated/web-resources/web"))
}

kotlin.sourceSets.getByName("desktopMain").resources.srcDir(
    layout.buildDirectory.dir("generated/web-resources"),
)

// KMP 的 JVM 资源处理任务名随目标名变化（本模块目标名是 desktop）；
// 用 matching 而不是 named，目标名调整时不会在配置期直接失败
tasks.matching { it.name == "desktopProcessResources" }.configureEach {
    dependsOn(copyWebDist)
}

/**
 * 本地验证 Web 壳时把系统属性透传给应用 JVM。
 *
 * 用法：`gradlew :desktop:run -Plifeboard.ui=web`
 * 默认不设该属性 → 走 Compose 壳，行为与 M2 之前完全一致。
 */
tasks.withType<org.gradle.api.tasks.JavaExec>().configureEach {
    (project.findProperty("lifeboard.ui") as String?)?.let { systemProperty("lifeboard.ui", it) }
    (project.findProperty("lifeboard.selftest") as String?)?.let {
        systemProperty("lifeboard.shell.selftest", it)
    }
}

// ───────── Phase 1.2：核心启动准备（prepareCore） ─────────
//
// 新 Tauri 壳不在构建期依赖 Gradle：开发态由 Rust 直接 `java -cp <classpath>` 启动
// `CoreMain`，生产态用 jpackage 产物。这里把「编译产物 + 资源 + 运行期依赖」收成一份
// classpath 清单，Rust 只读清单，不知道 Gradle 的内部目录结构。
//
// 只输出清单（classpath.txt + core.json），不启动任何东西；Rust 侧据此拼命令行。

val desktopMainCompilation = kotlin.targets.getByName("desktop").compilations.getByName("main")

/** 启动核心所需的完整 classpath：本模块产物 + 运行期依赖 jar */
val coreRuntimeClasspath: org.gradle.api.file.FileCollection = files(
    desktopMainCompilation.output.allOutputs,
).plus(desktopMainCompilation.runtimeDependencyFiles ?: files())

val prepareCore = tasks.register("prepareCore") {
    group = "distribution"
    description = "生成 Kotlin 核心的 classpath 清单与入口元数据，供 Rust 壳直接启动"
    dependsOn("desktopMainClasses")
    val outputDir = layout.buildDirectory.dir("core")
    outputs.dir(outputDir)
    doLast {
        val dir = outputDir.get().asFile
        dir.mkdirs()
        val entries = coreRuntimeClasspath.files
            .filter { it.exists() }
            .map { it.absolutePath }
        File(dir, "classpath.txt")
            .writeText(entries.joinToString(File.pathSeparator), Charsets.UTF_8)
        File(dir, "core.json").writeText(
            """
            {
              "mainClass": "com.lifeboard.desktop.core.CoreMainKt",
              "classpathFile": "classpath.txt",
              "protocolVersion": 1
            }
            """.trimIndent(),
            Charsets.UTF_8,
        )
    }
}

/** 终端调试用：正确连接 stdin/stdout，可直接敲 NDJSON 观察协议 */
tasks.register<org.gradle.api.tasks.JavaExec>("runCore") {
    group = "application"
    description = "以终端标准流运行 Kotlin 核心（调试协议用）"
    dependsOn(prepareCore)
    classpath = coreRuntimeClasspath
    mainClass.set("com.lifeboard.desktop.core.CoreMainKt")
    standardInput = System.`in`
}
