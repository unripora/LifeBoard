// M0 可行性验证骨架：仅用于证明 CMP + Kotlin 2.3.21 + AGP 8.12.3 可协同构建
// 正式实现见 docs/tasks/refactor_desktop_support/P_plan.md
plugins {
    alias(libs.plugins.kotlin.multiplatform)
    alias(libs.plugins.android.library)
    alias(libs.plugins.sqldelight)
    alias(libs.plugins.kotlin.serialization)
}

kotlin {
    androidTarget {
        compilerOptions {
            jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17)
        }
    }
    jvm("desktop")

    sourceSets {
        // JVM 公共源集：JS 插件运行时（桥接层、加载器）依赖 java.io / java.security /
        // OkHttp 等纯 JVM API，但 commonMain 是 KMP 公共层，不能出现 java.*。
        // Android 与 desktop 都跑在 JVM 上，能力完全一致，所以放中间层写**一份**，
        // 避免几百行桥接代码在两个源集里各维护一遍（那必然漂移）。
        val jvmMain by creating {
            dependsOn(commonMain.get())
        }
        androidMain.get().dependsOn(jvmMain)
        getByName("desktopMain").dependsOn(jvmMain)

        commonMain.dependencies {
            // 一套 SQL：commonMain 里的 .sq 由 SQLDelight 双端生成
            implementation(libs.sqldelight.runtime)
            implementation(libs.sqldelight.coroutines)
            // 图表卡等配置的 JSON 编解码要在两端跑同一份代码：
            // Android 框架的 org.json 在桌面端不存在，必须用 KMP 可用的库
            implementation(libs.kotlinx.serialization.json)
            // 领域模型（TaskConfig / DailyRecord / MetricRecord / ScheduleRule …）与
            // 数据源引用（SourceRef）都已经在这两个 KMP 模块的 commonMain 里，
            // Repository 契约直接复用它们，不再另造一套平行 DTO——
            // 同一概念两份定义必然漂移，且会把强类型（ScheduleRule）退化成手拼字符串。
            api(project(":core"))
            api(project(":plugin-api"))
        }
        jvmMain.dependencies {
            // JS 插件运行时要调引擎：桥接层（ctx.* / http / crypto）全在 JVM 公共层
            implementation(project(":js-engine"))
            // 插件脚本发起 HTTP 请求。OkHttp 是纯 JVM 实现，不依赖 Android
            implementation(libs.okhttp)
        }
        androidMain.dependencies {
            implementation(libs.sqldelight.android.driver)
        }
        // 命名目标（jvm("desktop")）没有类型安全的访问器，按名查找
        getByName("desktopMain").dependencies {
            implementation(libs.sqldelight.sqlite.driver)
            // 固定版本，避免桌面 SQLite 行为随 JDK / 系统漂移
            implementation(libs.sqlite.jdbc)
        }
        getByName("desktopTest").dependencies {
            implementation(kotlin("test"))
            // WebSocket 桥测试需要真的 WS 服务端。手写 ServerSocket 做握手与帧编解码，
            // 会把「测试自己的 bug」混进断言里；用 OkHttp 官方的 mock 服务端更可信。
            implementation("com.squareup.okhttp3:mockwebserver:4.12.0")
        }
    }
}

sqldelight {
    databases {
        create("LifeBoardDb") {
            // 生成 com.lifeboard.shared.db.LifeBoardDb
            packageName.set("com.lifeboard.shared.db")
            // 迁移文件目录（M0 暂无迁移，预留结构）
            srcDirs.setFrom("src/commonMain/sqldelight")
        }
    }
}

// compose 依赖已随 Compose 回滚壳一并删除（见 feature_qcbooklog_plugin 的 M5）：
// shared 现在只提供业务/桥接/插件运行时，UI 完全由 Web 前端承担。

android {
    namespace = "com.lifeboard.shared"
    compileSdk = 36
    defaultConfig {
        minSdk = 29
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
}

// `JsHostFunctionContractTest` 会读取仓库里的 `js-plugins/types/ctx.d.ts`，
// 校验 TS 声明与宿主实际注入的 `ctx.*` 函数集一致。
//
// 那个文件不在 Gradle 的任何 sourceSet 里，默认不参与任务输入计算，
// 于是出现「改了 ctx.d.ts，测试却显示 UP-TO-DATE 不重跑」——
// 测试看着是绿的，实际根本没执行，这条防线等于不存在。
// 所以必须显式声明为输入。
tasks.matching { it.name == "desktopTest" }.configureEach {
    inputs.file(rootProject.file("js-plugins/types/ctx.d.ts"))
        .withPropertyName("jsPluginCtxTypeDeclaration")
        .withPathSensitivity(PathSensitivity.RELATIVE)

    // 契约类型也参与测试：`DshPluginBundleTest` / `MiHealthBundleSmokeTest`
    // 断言的是插件产物里的节点结构，而结构由这份声明约束。不声明成输入的话，
    // 改了契约却不会重跑测试。
    inputs.file(rootProject.file("js-plugins/types/plugin-contract.d.ts"))
        .withPropertyName("jsPluginContractTypeDeclaration")
        .withPathSensitivity(PathSensitivity.RELATIVE)

    // 两个插件的构建产物都必须在输入里：它们不在任何 sourceSet 中，
    // 不显式声明就会出现「改了产物但测试显示 UP-TO-DATE」——绿得没有意义。
    val bundle = rootProject.file("js-plugins/mihealth/main.js")
    inputs.files(files(bundle))
        .withPropertyName("miHealthJsBundle")
        .withPathSensitivity(PathSensitivity.RELATIVE)
        .optional()

    val dshBundle = rootProject.file("js-plugins/dsh/main.js")
    inputs.files(files(dshBundle))
        .withPropertyName("dshJsBundle")
        .withPathSensitivity(PathSensitivity.RELATIVE)
        .optional()
}
