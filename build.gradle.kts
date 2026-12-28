plugins {
    kotlin("jvm") version "2.5.0"
    kotlin("plugin.serialization") version "2.5.0"
    application
    id("com.gradleup.shadow") version "9.6.1"
    id("org.graalvm.buildtools.native") version "1.1.21"
    id("io.github.ben-manes.versions") version "0.67.0"
}

group = "com.obsidianscout"
version = "0.1.0"

repositories {
    mavenCentral()
}

val ktorVersion = "3.6.2"
val exposedVersion = "1.6.2"
val logbackVersion = "1.6.8"

dependencies {
    implementation("io.ktor:ktor-server-core-jvm:$ktorVersion")
    implementation("io.ktor:ktor-server-netty-jvm:$ktorVersion")
    implementation("io.netty:netty-tcnative-boringssl-static:2.0.87.Final")
    implementation("io.ktor:ktor-server-websockets-jvm:$ktorVersion")
    implementation("io.ktor:ktor-server-content-negotiation-jvm:$ktorVersion")
    implementation("io.ktor:ktor-serialization-kotlinx-json-jvm:$ktorVersion")
    implementation("io.ktor:ktor-server-sessions-jvm:$ktorVersion")
    implementation("io.ktor:ktor-server-status-pages-jvm:$ktorVersion")
    implementation("io.ktor:ktor-server-call-logging-jvm:$ktorVersion")
    implementation("io.ktor:ktor-server-default-headers-jvm:$ktorVersion")
    implementation("io.ktor:ktor-server-compression-jvm:$ktorVersion")
    implementation("io.ktor:ktor-server-caching-headers-jvm:$ktorVersion")
    implementation("io.ktor:ktor-server-double-receive-jvm:$ktorVersion")
    implementation("io.ktor:ktor-server-partial-content-jvm:$ktorVersion")
    implementation("io.ktor:ktor-server-auto-head-response-jvm:$ktorVersion")
    implementation("io.ktor:ktor-client-core-jvm:$ktorVersion")
    implementation("io.ktor:ktor-client-cio-jvm:$ktorVersion")
    implementation("io.ktor:ktor-client-java-jvm:$ktorVersion")
    implementation("io.ktor:ktor-client-websockets-jvm:$ktorVersion")
    implementation("io.ktor:ktor-client-content-negotiation-jvm:$ktorVersion")
    implementation("io.ktor:ktor-network-tls-certificates-jvm:$ktorVersion")

    implementation("org.jetbrains.exposed:exposed-core:$exposedVersion")
    implementation("org.jetbrains.exposed:exposed-dao:$exposedVersion")
    implementation("org.jetbrains.exposed:exposed-jdbc:$exposedVersion")
    implementation("org.jetbrains.exposed:exposed-java-time:$exposedVersion")

    implementation("com.zaxxer:HikariCP:7.1.0")
    implementation("org.xerial:sqlite-jdbc:3.55.0.0")
    implementation("org.postgresql:postgresql:42.7.15")

    implementation("org.jetbrains.kotlinx:kotlinx-serialization-json:1.13.0")
    implementation("at.favre.lib:bcrypt:0.10.2")
    implementation("com.auth0:java-jwt:4.6.2")

    implementation("ch.qos.logback:logback-classic:$logbackVersion")
    implementation("org.eclipse.angus:jakarta.mail:2.0.5")
    implementation("nl.martijndwars:web-push:5.1.2")
    implementation("com.google.firebase:firebase-admin:9.12.0")
    implementation("org.bouncycastle:bcprov-jdk18on:1.87")
    implementation("org.apache.httpcomponents:httpclient:4.5.14")
    implementation("com.webauthn4j:webauthn4j-core:0.32.1.RELEASE")
    implementation("org.jmdns:jmdns:3.6.5")
    implementation("redis.clients:jedis:8.1.0")
    // Schedule import (#65): text and positions from schedule PDFs.
    implementation("org.apache.pdfbox:pdfbox:3.0.8")
    testImplementation(kotlin("test"))
}

// Local AI assistant and live config editing tests run with Node; skipped when Node isn't installed.
val jsTest = tasks.register<Exec>("jsTest") {
    description = "Runs the JavaScript tests (node --test)."
    group = "verification"
    val nodeAvailable = runCatching { ProcessBuilder("node", "--version").start().waitFor() == 0 }.getOrDefault(false)
    onlyIf { nodeAvailable }
    commandLine("node", "--test", "src/test/js/ai-assistant.test.mjs", "src/test/js/config-collab.test.mjs", "src/test/js/battery-rotation.test.mjs", "src/test/js/battery-rooms.test.mjs", "src/test/js/media-compression.test.mjs", "src/test/js/banner-sanitizer.test.mjs", "src/test/js/low-bandwidth.test.mjs", "src/test/js/offline-reliability.test.mjs", "src/test/js/guest-mode.test.mjs", "src/test/js/live-refresh.test.mjs", "src/test/js/load-profile.test.mjs", "src/test/js/security-pow.test.mjs", "src/test/js/theme-mode.test.mjs", "src/test/js/frosted-ui.test.mjs", "src/test/js/match-search.test.mjs", "src/test/js/tool-groups.test.mjs", "src/test/js/app-engine.test.mjs", "src/test/js/debug-config.test.mjs", "src/test/js/view-scope.test.mjs", "src/test/js/page-requests.test.mjs", "src/test/js/service-worker.test.mjs")
}
tasks.named("check") { dependsOn(jsTest) }

// Installs the browser driver for the workflow tests the first time they run.
val workflowTestSetup = tasks.register<Exec>("workflowTestSetup") {
    val installed = file("src/test/workflow/node_modules/playwright-core/package.json")
    onlyIf { !installed.exists() }
    val npm = if (System.getProperty("os.name").startsWith("Windows")) "npm.cmd" else "npm"
    commandLine(npm, "ci", "--prefix", "src/test/workflow")
}

// Browser tests of whole workflows against real, throwaway servers. Slow, so not part of "check". See
// src/test/workflow/README.md. One desktop configuration: gradlew runlivetest
tasks.register<Exec>("workflowTest") {
    group = "verification"
    description = "Runs the browser workflow tests under every configuration."
    dependsOn("shadowJar", workflowTestSetup)
    val config = providers.gradleProperty("workflowConfig").orNull
    commandLine(listOf("node", "src/test/workflow/run.mjs") + if (config != null) listOf("--config", config) else emptyList())
}

tasks.register<Exec>("runlivetest") {
    group = "verification"
    description = "Runs the browser workflow tests under one configuration: FRC on a desktop browser."
    dependsOn("shadowJar", workflowTestSetup)
    commandLine("node", "src/test/workflow/run.mjs", "--config", "frc-http-desktop")
}

tasks.test {
    useJUnit()
    // Tests read and write relative paths (config/, data/, update markers, server binaries), so run
    // them in a throwaway copy under build/ instead of the project directory.
    val testWorkDir = layout.buildDirectory.dir("test-workdir").get().asFile
    val projectConfigDir = file("config")
    workingDir = testWorkDir
    systemProperty("obsidianscout.projectDir", projectDir.absolutePath)
    doFirst {
        testWorkDir.deleteRecursively()
        testWorkDir.mkdirs()
        // Secrets and keystores are never copied; tests generate their own.
        projectConfigDir.walkTopDown()
            .filter { it.isFile && !it.name.startsWith("secrets.json") && !it.name.endsWith(".jks") }
            .forEach { it.copyTo(File(testWorkDir, "config/" + it.relativeTo(projectConfigDir).invariantSeparatorsPath), overwrite = true) }
    }
    jvmArgs(
        "--add-opens=java.base/java.lang=ALL-UNNAMED",
        "--add-opens=java.base/java.io=ALL-UNNAMED",
        "--enable-native-access=ALL-UNNAMED",
        "--sun-misc-unsafe-memory-access=allow"
    )
}

application {
    mainClass.set("com.obsidianscout.AppKt")
    applicationDefaultJvmArgs = listOf(
        "-Djava.awt.headless=true",
        "--add-opens=java.base/java.lang=ALL-UNNAMED",
        "--add-opens=java.base/java.lang.reflect=ALL-UNNAMED",
        "--add-opens=java.base/java.io=ALL-UNNAMED",
        "--add-opens=java.base/java.nio=ALL-UNNAMED",
        "--add-opens=java.base/sun.nio.ch=ALL-UNNAMED",
        "--add-opens=java.base/java.util=ALL-UNNAMED",
        "--add-opens=java.base/java.util.concurrent=ALL-UNNAMED",
        "--add-opens=jdk.unsupported/sun.misc=ALL-UNNAMED",
        "--enable-native-access=ALL-UNNAMED",
        "--sun-misc-unsafe-memory-access=allow",
        "-Xms256m",
        "-Xmx2048m",
        "-XX:+AlwaysPreTouch",
        "-XX:+UseStringDeduplication",
        "-XX:InitiatingHeapOccupancyPercent=35",
        "-XX:G1HeapWastePercent=5",
        "-XX:SoftRefLRUPolicyMSPerMB=0",
        "-XX:MaxMetaspaceSize=256m",
        "-Xss256k",
        "-Dio.netty.allocator.maxOrder=8",
        "-XX:MaxDirectMemorySize=128m"
    )
}

java {
    toolchain {
        languageVersion.set(JavaLanguageVersion.of(25))
    }
    sourceCompatibility = JavaVersion.VERSION_21
    targetCompatibility = JavaVersion.VERSION_21
}


tasks.withType<org.jetbrains.kotlin.gradle.tasks.KotlinCompile>().configureEach {
    compilerOptions {
        jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_21)
    }
}

tasks.named<com.github.jengelman.gradle.plugins.shadow.tasks.ShadowJar>("shadowJar") {
    archiveBaseName.set("obsidianscout-server")
    archiveClassifier.set("")
    archiveVersion.set("")
    mergeServiceFiles()
}

val buildBundle = tasks.register<Copy>("buildbundle") {
    group = "distribution"
    description = "Assembles a complete distribution bundle folder with the fat JAR, config files, and run scripts."
    
    dependsOn("shadowJar", "regenerateConfigs", "bumpVersion")
    mustRunAfter("bumpVersion")
    
    from(tasks.named("shadowJar")) {
        into(".")
    }
    
    from(file("config")) {
        into("config")
        exclude("secrets.json*", "*.jks", "*.bak", "app-config.old-format.json")
    }

    // docs/ lives inside this project; "../docs" pointed outside the repo, and Gradle silently copies nothing for a missing dir.
    from(file("docs")) {
        into("docs")
        exclude("dev/**")
    }

    from(file("scripts/update.sh")) { into(".") }
    from(file("scripts/update.bat")) { into(".") }
    from(file("scripts/configure_ntp.sh")) { into(".") }
    from(file("scripts/configure_ntp.ps1")) { into(".") }
    from(file("scripts/add-cron-job.sh")) { into(".") }
    from(file("scripts/install-graal.sh")) { into(".") }
    from(file("scripts/install-graal.bat")) { into(".") }
    from(file("scripts/install-graal.ps1")) { into(".") }
    from(file("scripts/log-viewer.bat")) { into(".") }
    from(file("scripts/log-viewer.ps1")) { into(".") }

    into(rootProject.layout.buildDirectory.dir("bundle"))
    
    doLast {
        val bundleDir = rootProject.layout.buildDirectory.dir("bundle").get().asFile

        val runBat = File(bundleDir, "run.bat")
        runBat.writeText(
            "@echo off\r\n" +
            "setlocal enabledelayedexpansion\r\n" +
            "if \"%LOW_RAM%\"==\"1\" set IS_LOW_RAM=1\r\n" +
            "if \"%1\"==\"--low-ram\" set IS_LOW_RAM=1\r\n" +
            ":loop\r\n" +
            "set JAVA_OPTS=\r\n" +
            "if \"!IS_LOW_RAM!\"==\"1\" (\r\n" +
            "    set HEAP_SIZE=512m\r\n" +
            "    if exist .oom_occurred (\r\n" +
            "        del /q .oom_occurred >nul 2>&1\r\n" +
            "        set HEAP_SIZE=768m\r\n" +
            // No literal "!" in echo text: with delayed expansion on, cmd treats it as a variable delimiter and eats it.
            "        echo [OOM-Recovery] Low-RAM OutOfMemoryError detected. Capping max heap at 768m to protect Pi 4B physical RAM...\r\n" +
            "    ) else (\r\n" +
            "        echo [ObsidianScout] Low-RAM/Low-CPU mode enabled. Dynamic heap ^(256m to 512m^)...\r\n" +
            "    )\r\n" +
            "    set JAVA_OPTS=-Djava.awt.headless=true --add-opens=java.base/java.lang=ALL-UNNAMED --add-opens=java.base/java.lang.reflect=ALL-UNNAMED --add-opens=java.base/java.io=ALL-UNNAMED --add-opens=java.base/java.nio=ALL-UNNAMED --add-opens=java.base/sun.nio.ch=ALL-UNNAMED --add-opens=java.base/java.util=ALL-UNNAMED --add-opens=java.base/java.util.concurrent=ALL-UNNAMED --add-opens=jdk.unsupported/sun.misc=ALL-UNNAMED --enable-native-access=ALL-UNNAMED --sun-misc-unsafe-memory-access=allow -XX:+UseSerialGC -XX:TieredStopAtLevel=1 -XX:CICompilerCount=2 -XX:CompileThreshold=1500 -Xms256m -Xmx!HEAP_SIZE! -XX:+AlwaysPreTouch -XX:+ExitOnOutOfMemoryError -XX:+UseStringDeduplication -XX:SoftRefLRUPolicyMSPerMB=0 -XX:GCTimeRatio=4 -XX:MaxMetaspaceSize=128m -Xss256k -Dio.netty.allocator.type=pooled -Dio.netty.allocator.maxOrder=5 -Dio.netty.eventLoopThreads=2 -XX:MaxDirectMemorySize=32m\r\n" +
            ") else (\r\n" +
            "    if \"%HEAP_SIZE%\"==\"\" set HEAP_SIZE=2048m\r\n" +
            "    if exist .oom_occurred (\r\n" +
            "        del /q .oom_occurred >nul 2>&1\r\n" +
            // Largest size first: each line sees the value the previous one just set (delayed expansion),
            // so ascending order would climb all the way to 4096m on one OOM. This way it steps once, like run.sh.
            "        if \"!HEAP_SIZE!\"==\"3072m\" set HEAP_SIZE=4096m\r\n" +
            "        if \"!HEAP_SIZE!\"==\"2048m\" set HEAP_SIZE=3072m\r\n" +
            "        if \"!HEAP_SIZE!\"==\"1536m\" set HEAP_SIZE=2048m\r\n" +
            "        if \"!HEAP_SIZE!\"==\"1024m\" set HEAP_SIZE=1536m\r\n" +
            "        echo [OOM-Recovery] Auto-escalating max heap RAM to !HEAP_SIZE! with thorough GC protections...\r\n" +
            "        set JAVA_OPTS=-Djava.awt.headless=true --add-opens=java.base/java.lang=ALL-UNNAMED --add-opens=java.base/java.lang.reflect=ALL-UNNAMED --add-opens=java.base/java.io=ALL-UNNAMED --add-opens=java.base/java.nio=ALL-UNNAMED --add-opens=java.base/sun.nio.ch=ALL-UNNAMED --add-opens=java.base/java.util=ALL-UNNAMED --add-opens=java.base/java.util.concurrent=ALL-UNNAMED --add-opens=jdk.unsupported/sun.misc=ALL-UNNAMED --enable-native-access=ALL-UNNAMED --sun-misc-unsafe-memory-access=allow -XX:+UseSerialGC -XX:TieredStopAtLevel=1 -XX:CICompilerCount=2 -XX:CompileThreshold=1500 -Xms256m -Xmx!HEAP_SIZE! -XX:+AlwaysPreTouch -XX:+ExitOnOutOfMemoryError -XX:+UseStringDeduplication -XX:SoftRefLRUPolicyMSPerMB=0 -XX:GCTimeRatio=4 -XX:MaxMetaspaceSize=192m -Xss256k -Dio.netty.allocator.type=pooled -Dio.netty.allocator.maxOrder=6 -Dio.netty.eventLoopThreads=2 -XX:MaxDirectMemorySize=64m\r\n" +
            "    ) else if \"%USE_ZGC%\"==\"1\" (\r\n" +
            "        echo [ObsidianScout] Standard mode. Ultra-low latency Generational ZGC ^(512m to !HEAP_SIZE!^)...\r\n" +
            "        set JAVA_OPTS=-Djava.awt.headless=true --add-opens=java.base/java.lang=ALL-UNNAMED --add-opens=java.base/java.lang.reflect=ALL-UNNAMED --add-opens=java.base/java.io=ALL-UNNAMED --add-opens=java.base/java.nio=ALL-UNNAMED --add-opens=java.base/sun.nio.ch=ALL-UNNAMED --add-opens=java.base/java.util=ALL-UNNAMED --add-opens=java.base/java.util.concurrent=ALL-UNNAMED --add-opens=jdk.unsupported/sun.misc=ALL-UNNAMED --enable-native-access=ALL-UNNAMED --sun-misc-unsafe-memory-access=allow -XX:+UseZGC -XX:+ZGenerational -Xms512m -Xmx!HEAP_SIZE! -XX:+AlwaysPreTouch -XX:+ExitOnOutOfMemoryError -XX:+UseStringDeduplication -XX:SoftRefLRUPolicyMSPerMB=0 -XX:MaxMetaspaceSize=256m -Xss256k -Dio.netty.allocator.type=pooled -Dio.netty.allocator.maxOrder=8 -XX:MaxDirectMemorySize=128m\r\n" +
            "    ) else (\r\n" +
            "        echo [ObsidianScout] Standard mode. Dynamic heap ^(512m to !HEAP_SIZE!^) with thorough G1GC...\r\n" +
            "        set JAVA_OPTS=-Djava.awt.headless=true --add-opens=java.base/java.lang=ALL-UNNAMED --add-opens=java.base/java.lang.reflect=ALL-UNNAMED --add-opens=java.base/java.io=ALL-UNNAMED --add-opens=java.base/java.nio=ALL-UNNAMED --add-opens=java.base/sun.nio.ch=ALL-UNNAMED --add-opens=java.base/java.util=ALL-UNNAMED --add-opens=java.base/java.util.concurrent=ALL-UNNAMED --add-opens=jdk.unsupported/sun.misc=ALL-UNNAMED --enable-native-access=ALL-UNNAMED --sun-misc-unsafe-memory-access=allow -Xms512m -Xmx!HEAP_SIZE! -XX:+AlwaysPreTouch -XX:+ExitOnOutOfMemoryError -XX:+UseStringDeduplication -XX:InitiatingHeapOccupancyPercent=35 -XX:G1HeapWastePercent=5 -XX:SoftRefLRUPolicyMSPerMB=0 -XX:MaxMetaspaceSize=256m -Xss256k -Dio.netty.allocator.type=pooled -Dio.netty.allocator.maxOrder=8 -XX:MaxDirectMemorySize=128m\r\n" +
            "    )\r\n" +
            ")\r\n" +
            "set EXEC_CMD=\r\n" +
            // Local programs get an explicit .\ so they still start where NoDefaultCurrentDirectoryInExePath is set
            // (cmd then stops looking in the current folder for bare names).
            "if exist obsidianscout-server-native-windows-x86_64.exe set EXEC_CMD=.\\obsidianscout-server-native-windows-x86_64.exe -Xmx1536m\r\n" +
            "if exist obsidianscout-server-native.exe set EXEC_CMD=.\\obsidianscout-server-native.exe -Xmx1536m\r\n" +
            "if defined EXEC_CMD (\r\n" +
            "    if not exist logs mkdir logs\r\n" +
            "    echo [ObsidianScout] Native executable detected, running native binary: !EXEC_CMD!\r\n" +
            "    !EXEC_CMD! 2>>logs\\native-stderr.log\r\n" +
            ") else (\r\n" +
            "    set JAVA_EXEC=java\r\n" +
            "    set GRAAL_JAVA=%USERPROFILE%\\.graalvm\\graalvm-jdk-25\\bin\\java.exe\r\n" +
            "    if not exist \"!GRAAL_JAVA!\" (\r\n" +
            "        if defined GRAALVM_HOME if exist \"%GRAALVM_HOME%\\bin\\java.exe\" set GRAAL_JAVA=%GRAALVM_HOME%\\bin\\java.exe\r\n" +
            "    )\r\n" +
            "    if not exist \"!GRAAL_JAVA!\" (\r\n" +
            "        echo [ObsidianScout] GraalVM JDK 25 not detected. Auto-installing GraalVM for high-performance execution...\r\n" +
            "        if exist install-graal.bat call .\\install-graal.bat\r\n" +
            "        if exist \"%USERPROFILE%\\.graalvm\\graalvm-jdk-25\\bin\\java.exe\" set GRAAL_JAVA=%USERPROFILE%\\.graalvm\\graalvm-jdk-25\\bin\\java.exe\r\n" +
            "    )\r\n" +
            "    if exist \"!GRAAL_JAVA!\" (\r\n" +
            "        echo [ObsidianScout] Using GraalVM High-Performance JVM: !GRAAL_JAVA!\r\n" +
            "        set JAVA_EXEC=\"!GRAAL_JAVA!\"\r\n" +
            "    )\r\n" +
            "    !JAVA_EXEC! !JAVA_OPTS! -jar obsidianscout-server.jar\r\n" +
            ")\r\n" +
            "set EXIT_CODE=%ERRORLEVEL%\r\n" +
            // The next start copies this into logs\ (see ConsoleLogFile), so a crash's exit code is on record.
            // Redirection first: "echo 3>file" would treat a one-digit code as a stream number.
            "if not exist logs mkdir logs\r\n" +
            ">logs\\last-exit-code.txt echo !EXIT_CODE!\r\n" +
            "if \"%EXIT_CODE%\"==\"3\" echo 1 > .oom_occurred\r\n" +
            "if \"%EXIT_CODE%\"==\"137\" echo 1 > .oom_occurred\r\n" +
            // ping, not timeout: timeout returns at once without a console (service wrappers, Task Scheduler),
            // which turns a crash on boot into a tight restart loop. -n 4 waits about 3 seconds, -n 3 about 2.
            "ping -n 4 127.0.0.1 >nul 2>&1\r\n" +
            "if exist .update_pending (\r\n" +
            "    echo [Updater] FAULTY INSTALLATION DETECTED. Server exited with code !EXIT_CODE! while update was pending testing.\r\n" +
            "    echo [Updater] Initiating automatic rollback to previous working version...\r\n" +
            "    if exist .backup\\obsidianscout-server.jar (\r\n" +
            "        !JAVA_EXEC! --add-opens=java.base/java.lang=ALL-UNNAMED --add-opens=java.base/java.io=ALL-UNNAMED --enable-native-access=ALL-UNNAMED --sun-misc-unsafe-memory-access=allow -cp .backup\\obsidianscout-server.jar com.obsidianscout.utils.UpdateRecoveryManagerKt --check-and-rollback !EXIT_CODE! >nul 2>&1\r\n" +
            "    )\r\n" +
            "    if exist .backup\\obsidianscout-server.jar copy /y \".backup\\obsidianscout-server.jar\" \".\" >nul\r\n" +
            "    del /q obsidianscout-server-native* >nul 2>&1\r\n" +
            "    if exist .backup\\obsidianscout-server-native* copy /y \".backup\\obsidianscout-server-native*\" \".\" >nul\r\n" +
            "    if exist .backup\\*.dll copy /y \".backup\\*.dll\" \".\" >nul 2>&1\r\n" +
            "    if exist .backup\\config\\app-config.json (\r\n" +
            "        if not exist config mkdir config\r\n" +
            "        copy /y \".backup\\config\\app-config.json\" \"config\\\" >nul\r\n" +
            "    )\r\n" +
            "    for %%s in (run.sh run.bat update.sh update.bat reset-superadmin.sh reset-superadmin.bat install-graal.sh install-graal.bat install-graal.ps1 add-cron-job.sh) do (\r\n" +
            "        if exist \".backup\\%%s\" copy /y \".backup\\%%s\" \".\" >nul\r\n" +
            "    )\r\n" +
            "    echo [Updater] Rollback successful. Restored previous working version from .backup.\r\n" +
            "    del /q .update_pending >nul 2>&1\r\n" +
            "    del /q .update_result >nul 2>&1\r\n" +
            "    goto loop\r\n" +
            ")\r\n" +
            "if exist .update_result (\r\n" +
            "    set /p SRC_ROOT=<.update_result\r\n" +
            "    del /q .update_result\r\n" +
            "    if exist \"!SRC_ROOT!\" (\r\n" +
            "        echo [Updater] Backing up current installation before applying update...\r\n" +
            "        if not exist .backup mkdir .backup\r\n" +
            "        if exist obsidianscout-server.jar copy /y \"obsidianscout-server.jar\" \".backup\\\" >nul\r\n" +
            "        del /q .backup\\obsidianscout-server-native* >nul 2>&1\r\n" +
            "        if exist obsidianscout-server-native* copy /y \"obsidianscout-server-native*\" \".backup\\\" >nul\r\n" +
            "        if exist *.dll copy /y \"*.dll\" \".backup\\\" >nul 2>&1\r\n" +
            "        if exist config\\app-config.json (\r\n" +
            "            if not exist .backup\\config mkdir .backup\\config\r\n" +
            "            copy /y \"config\\app-config.json\" \".backup\\config\\\" >nul\r\n" +
            "        )\r\n" +
            "        for %%s in (run.sh run.bat update.sh update.bat reset-superadmin.sh reset-superadmin.bat install-graal.sh install-graal.bat install-graal.ps1 add-cron-job.sh) do (\r\n" +
            "            if exist \"%%s\" copy /y \"%%s\" \".backup\\\" >nul\r\n" +
            "        )\r\n" +
            "        echo [Updater] Applying update from !SRC_ROOT!...\r\n" +
            "        del /q obsidianscout-server-native* >nul 2>&1\r\n" +
            "        if exist config\\app-config.json (\r\n" +
            "            if not exist .update_tmp_cfg mkdir .update_tmp_cfg\r\n" +
            "            copy /y \"config\\app-config.json\" \".update_tmp_cfg\\app-config.json\" >nul\r\n" +
            "        )\r\n" +
            "        ping -n 4 127.0.0.1 >nul 2>&1\r\n" +
            "        set COPY_ATTEMPTS=0\r\n" +
            "        :copy_loop_std\r\n" +
            "        set /a COPY_ATTEMPTS+=1\r\n" +
            "        xcopy /e /y /h /i /r /k /c \"!SRC_ROOT!\\*\" \".\" <nul >nul\r\n" +
            "        if errorlevel 1 (\r\n" +
            "            if !COPY_ATTEMPTS! LSS 5 (\r\n" +
            "                ping -n 3 127.0.0.1 >nul 2>&1\r\n" +
            "                goto copy_loop_std\r\n" +
            "            )\r\n" +
            "        )\r\n" +
            "        if exist .update_tmp_cfg\\app-config.json (\r\n" +
            "            if not exist config mkdir config\r\n" +
            "            copy /y \".update_tmp_cfg\\app-config.json\" \"config\\app-config.json\" >nul\r\n" +
            "            rd /s /q .update_tmp_cfg >nul 2>&1\r\n" +
            "        )\r\n" +
            "        for %%i in (\"!SRC_ROOT!\\..\") do set TEMP_DIR=%%~fi\r\n" +
            "        rd /s /q \"!TEMP_DIR!\" >nul 2>&1\r\n" +
            "        if exist .update_tmp rd /s /q .update_tmp >nul 2>&1\r\n" +
            "        echo pending > .update_pending\r\n" +
            "        echo [Updater] Update applied. Restarting to test boot...\r\n" +
            "        cmd /c \"%~f0\" %*\r\n" +
            "        exit /b 0\r\n" +
            "    )\r\n" +
            ")\r\n" +
            "goto loop\r\n"
        )

        val runSh = File(bundleDir, "run.sh")
        runSh.writeText(
            "#!/bin/sh\n" +
            "if [ \"\$LOW_RAM\" = \"1\" ] || [ \"\$LOW_MEM\" = \"1\" ] || [ \"\$1\" = \"--low-ram\" ]; then\n" +
            "    IS_LOW_RAM=1\n" +
            "fi\n" +
            "if grep -q zram /proc/swaps 2>/dev/null; then\n" +
            "    echo \"[zRAM] Ultra-fast compressed RAM swap detected & active!\"\n" +
            "elif [ \"\$IS_LOW_RAM\" = \"1\" ] && [ -f ./setup-zram.sh ]; then\n" +
            "    if [ \"\$(id -u)\" -eq 0 ]; then\n" +
            "        echo \"[zRAM] Auto-configuring 1024MB compressed RAM device...\"\n" +
            "        ./setup-zram.sh\n" +
            "    elif command -v sudo >/dev/null 2>&1; then\n" +
            "        echo \"[zRAM] Auto-configuring compressed RAM swap via sudo...\"\n" +
            "        sudo ./setup-zram.sh 2>/dev/null || echo \"[zRAM] Tip: Run 'sudo ./setup-zram.sh' manually to activate zRAM.\"\n" +
            "    fi\n" +
            "fi\n" +
            "while true; do\n" +
            "    JAVA_OPTS=\"\"\n" +
            "    if [ \"\$IS_LOW_RAM\" = \"1\" ]; then\n" +
            "        HEAP_SIZE=\"512m\"\n" +
            "        if [ -f .oom_occurred ]; then\n" +
            "            rm -f .oom_occurred\n" +
            "            HEAP_SIZE=\"768m\"\n" +
            "            echo \"[OOM-Recovery] Low-RAM OutOfMemoryError detected! Capping max heap at 768m to protect Pi 4B physical RAM...\"\n" +
            "        else\n" +
            "            echo \"[ObsidianScout] Low-RAM/Low-CPU mode enabled. Dynamic heap (256m to 512m)...\"\n" +
            "        fi\n" +
            "        JAVA_OPTS=\"-Djava.awt.headless=true --add-opens=java.base/java.lang=ALL-UNNAMED --add-opens=java.base/java.lang.reflect=ALL-UNNAMED --add-opens=java.base/java.io=ALL-UNNAMED --add-opens=java.base/java.nio=ALL-UNNAMED --add-opens=java.base/sun.nio.ch=ALL-UNNAMED --add-opens=java.base/java.util=ALL-UNNAMED --add-opens=java.base/java.util.concurrent=ALL-UNNAMED --add-opens=jdk.unsupported/sun.misc=ALL-UNNAMED --enable-native-access=ALL-UNNAMED --sun-misc-unsafe-memory-access=allow -XX:+UseSerialGC -XX:TieredStopAtLevel=1 -XX:CICompilerCount=2 -XX:CompileThreshold=1500 -Xms256m -Xmx\$HEAP_SIZE -XX:+AlwaysPreTouch -XX:+ExitOnOutOfMemoryError -XX:+UseStringDeduplication -XX:SoftRefLRUPolicyMSPerMB=0 -XX:GCTimeRatio=4 -XX:MaxMetaspaceSize=128m -Xss256k -Dio.netty.allocator.type=pooled -Dio.netty.allocator.maxOrder=5 -Dio.netty.eventLoopThreads=2 -XX:MaxDirectMemorySize=32m\"\n" +
            "    else\n" +
            "        HEAP_SIZE=\"\${HEAP_SIZE:-2048m}\"\n" +
            "        if [ -f .oom_occurred ]; then\n" +
            "            rm -f .oom_occurred\n" +
            "            case \"\$HEAP_SIZE\" in\n" +
            "                \"1024m\") HEAP_SIZE=\"1536m\" ;;\n" +
            "                \"1536m\") HEAP_SIZE=\"2048m\" ;;\n" +
            "                \"2048m\") HEAP_SIZE=\"3072m\" ;;\n" +
            "                \"3072m\") HEAP_SIZE=\"4096m\" ;;\n" +
            "                *) HEAP_SIZE=\"2048m\" ;;\n" +
            "            esac\n" +
            "            echo \"[OOM-Recovery] Auto-escalating max heap RAM to \$HEAP_SIZE with thorough GC protections...\"\n" +
            "            JAVA_OPTS=\"-Djava.awt.headless=true --add-opens=java.base/java.lang=ALL-UNNAMED --add-opens=java.base/java.lang.reflect=ALL-UNNAMED --add-opens=java.base/java.io=ALL-UNNAMED --add-opens=java.base/java.nio=ALL-UNNAMED --add-opens=java.base/sun.nio.ch=ALL-UNNAMED --add-opens=java.base/java.util=ALL-UNNAMED --add-opens=java.base/java.util.concurrent=ALL-UNNAMED --add-opens=jdk.unsupported/sun.misc=ALL-UNNAMED --enable-native-access=ALL-UNNAMED --sun-misc-unsafe-memory-access=allow -XX:+UseSerialGC -XX:TieredStopAtLevel=1 -XX:CICompilerCount=2 -XX:CompileThreshold=1500 -Xms256m -Xmx\$HEAP_SIZE -XX:+AlwaysPreTouch -XX:+ExitOnOutOfMemoryError -XX:+UseStringDeduplication -XX:SoftRefLRUPolicyMSPerMB=0 -XX:GCTimeRatio=4 -XX:MaxMetaspaceSize=192m -Xss256k -Dio.netty.allocator.type=pooled -Dio.netty.allocator.maxOrder=6 -Dio.netty.eventLoopThreads=2 -XX:MaxDirectMemorySize=64m\"\n" +
            "        elif [ \"\$USE_ZGC\" = \"1\" ]; then\n" +
            "            echo \"[ObsidianScout] Standard mode. Ultra-low latency Generational ZGC (512m to \$HEAP_SIZE)...\"\n" +
            "            JAVA_OPTS=\"-Djava.awt.headless=true --add-opens=java.base/java.lang=ALL-UNNAMED --add-opens=java.base/java.lang.reflect=ALL-UNNAMED --add-opens=java.base/java.io=ALL-UNNAMED --add-opens=java.base/java.nio=ALL-UNNAMED --add-opens=java.base/sun.nio.ch=ALL-UNNAMED --add-opens=java.base/java.util=ALL-UNNAMED --add-opens=java.base/java.util.concurrent=ALL-UNNAMED --add-opens=jdk.unsupported/sun.misc=ALL-UNNAMED --enable-native-access=ALL-UNNAMED --sun-misc-unsafe-memory-access=allow -XX:+UseZGC -XX:+ZGenerational -Xms512m -Xmx\$HEAP_SIZE -XX:+AlwaysPreTouch -XX:+ExitOnOutOfMemoryError -XX:+UseStringDeduplication -XX:SoftRefLRUPolicyMSPerMB=0 -XX:MaxMetaspaceSize=256m -Xss256k -Dio.netty.allocator.type=pooled -Dio.netty.allocator.maxOrder=8 -XX:MaxDirectMemorySize=128m\"\n" +
            "        else\n" +
            "            echo \"[ObsidianScout] Standard mode. Dynamic heap (512m to \$HEAP_SIZE) with thorough G1GC...\"\n" +
            "            JAVA_OPTS=\"-Djava.awt.headless=true --add-opens=java.base/java.lang=ALL-UNNAMED --add-opens=java.base/java.lang.reflect=ALL-UNNAMED --add-opens=java.base/java.io=ALL-UNNAMED --add-opens=java.base/java.nio=ALL-UNNAMED --add-opens=java.base/sun.nio.ch=ALL-UNNAMED --add-opens=java.base/java.util=ALL-UNNAMED --add-opens=java.base/java.util.concurrent=ALL-UNNAMED --add-opens=jdk.unsupported/sun.misc=ALL-UNNAMED --enable-native-access=ALL-UNNAMED --sun-misc-unsafe-memory-access=allow -Xms512m -Xmx\$HEAP_SIZE -XX:+AlwaysPreTouch -XX:+ExitOnOutOfMemoryError -XX:+UseStringDeduplication -XX:InitiatingHeapOccupancyPercent=35 -XX:G1HeapWastePercent=5 -XX:SoftRefLRUPolicyMSPerMB=0 -XX:MaxMetaspaceSize=256m -Xss256k -Dio.netty.allocator.type=pooled -Dio.netty.allocator.maxOrder=8 -XX:MaxDirectMemorySize=128m\"\n" +
            "        fi\n" +
            "    fi\n" +
            "    chmod +x ./*native* ./*.sh 2>/dev/null || true\n" +
            "    EXEC_CMD=\"\"\n" +
            "    if [ -f ./obsidianscout-server-native-linux-x86_64 ]; then\n" +
            "        EXEC_CMD=\"./obsidianscout-server-native-linux-x86_64 -Xmx1536m\"\n" +
            "    elif [ -f ./obsidianscout-server-native-linux-arm64 ]; then\n" +
            "        EXEC_CMD=\"./obsidianscout-server-native-linux-arm64 -Xmx1536m\"\n" +
            "    elif [ -f ./obsidianscout-server-native-arm64 ]; then\n" +
            "        EXEC_CMD=\"./obsidianscout-server-native-arm64 -Xmx1536m\"\n" +
            "    elif [ -f ./obsidianscout-server-native ]; then\n" +
            "        EXEC_CMD=\"./obsidianscout-server-native -Xmx1536m\"\n" +
            "    fi\n" +
            "    if [ -n \"\$EXEC_CMD\" ]; then\n" +
            "        echo \"[ObsidianScout] Native executable detected, running native binary: \$EXEC_CMD\"\n" +
            "        \$EXEC_CMD\n" +
            "        EXIT_CODE=\$?\n" +
            "    else\n" +
            "        GRAAL_JAVA=\"\$HOME/.graalvm/graalvm-jdk-25/bin/java\"\n" +
            "        if [ ! -x \"\$GRAAL_JAVA\" ] && [ -n \"\$GRAALVM_HOME\" ] && [ -x \"\$GRAALVM_HOME/bin/java\" ]; then\n" +
            "            GRAAL_JAVA=\"\$GRAALVM_HOME/bin/java\"\n" +
            "        fi\n" +
            "        if [ ! -x \"\$GRAAL_JAVA\" ]; then\n" +
            "            echo \"[ObsidianScout] GraalVM JDK 25 not detected. Auto-installing GraalVM for high-performance execution...\"\n" +
            "            if [ -x ./install-graal.sh ]; then\n" +
            "                ./install-graal.sh\n" +
            "            elif [ -x ./scripts/install-graal.sh ]; then\n" +
            "                ./scripts/install-graal.sh\n" +
            "            fi\n" +
            "            if [ -x \"\$HOME/.graalvm/graalvm-jdk-25/bin/java\" ]; then\n" +
            "                GRAAL_JAVA=\"\$HOME/.graalvm/graalvm-jdk-25/bin/java\"\n" +
            "            fi\n" +
            "        fi\n" +
            "        if [ -x \"\$GRAAL_JAVA\" ]; then\n" +
            "            echo \"[ObsidianScout] Using GraalVM High-Performance JVM: \$GRAAL_JAVA\"\n" +
            "            JAVA_EXEC=\"\$GRAAL_JAVA\"\n" +
            "        else\n" +
            "            echo \"[ObsidianScout] Falling back to system default Java...\"\n" +
            "            JAVA_EXEC=\"java\"\n" +
            "        fi\n" +
            "        \"\$JAVA_EXEC\" \$JAVA_OPTS -jar obsidianscout-server.jar\n" +
            "        EXIT_CODE=\$?\n" +
            "    fi\n" +
            "    mkdir -p logs 2>/dev/null && echo \"\$EXIT_CODE\" > logs/last-exit-code.txt\n" +
            "    if [ \$EXIT_CODE -eq 3 ] || [ \$EXIT_CODE -eq 137 ]; then\n" +
            "        touch .oom_occurred\n" +
            "    fi\n" +
            "    sleep 3\n" +
            "    if [ -f .update_pending ]; then\n" +
            "        echo \"[Updater] FAULTY INSTALLATION DETECTED! Server exited with code \$EXIT_CODE while update was pending testing.\"\n" +
            "        echo \"[Updater] Initiating automatic rollback to previous working version...\"\n" +
            "        if [ -f .backup/obsidianscout-server.jar ]; then\n" +
            "            \"\$JAVA_EXEC\" --add-opens=java.base/java.lang=ALL-UNNAMED --add-opens=java.base/java.io=ALL-UNNAMED --enable-native-access=ALL-UNNAMED --sun-misc-unsafe-memory-access=allow -cp .backup/obsidianscout-server.jar com.obsidianscout.utils.UpdateRecoveryManagerKt --check-and-rollback \$EXIT_CODE >/dev/null 2>&1 || true\n" +
            "        fi\n" +
            "        if [ -f .backup/obsidianscout-server.jar ]; then cp .backup/obsidianscout-server.jar ./; fi\n" +
            "        rm -f obsidianscout-server-native*\n" +
            "        for nfile in .backup/obsidianscout-server-native*;\n" +
            "        do if [ -f \"\$nfile\" ]; then cp \"\$nfile\" ./; fi; done\n" +
            "        for lib in .backup/*.so .backup/*.dylib .backup/*.dll;\n" +
            "        do if [ -f \"\$lib\" ]; then cp \"\$lib\" ./; fi; done\n" +
            "        if [ -f .backup/config/app-config.json ]; then\n" +
            "            mkdir -p config\n" +
            "            cp .backup/config/app-config.json config/\n" +
            "        fi\n" +
            "        for script in run.sh run.bat update.sh update.bat reset-superadmin.sh reset-superadmin.bat install-graal.sh install-graal.bat install-graal.ps1 add-cron-job.sh; do\n" +
            "            if [ -f \".backup/\$script\" ]; then\n" +
            "                cp \".backup/\$script\" ./\n" +
            "                chmod +x \"./\$script\" 2>/dev/null || true\n" +
            "            fi\n" +
            "        done\n" +
            "        echo \"[Updater] Rollback successful. Restored previous working version from .backup.\"\n" +
            "        rm -f .update_pending .update_result\n" +
            "        continue\n" +
            "    fi\n" +
            "    if [ -f .update_result ]; then\n" +
            "        SRC_ROOT=\$(cat .update_result)\n" +
            "        rm -f .update_result\n" +
            "        if [ -d \"\$SRC_ROOT\" ]; then\n" +
            "            echo \"[Updater] Backing up current installation before applying update...\"\n" +
            "            mkdir -p .backup .backup/config\n" +
            "            if [ -f obsidianscout-server.jar ]; then cp obsidianscout-server.jar .backup/; fi\n" +
            "            rm -f .backup/obsidianscout-server-native*\n" +
            "            for nfile in obsidianscout-server-native*;\n" +
            "            do if [ -f \"\$nfile\" ]; then cp \"\$nfile\" .backup/; fi; done\n" +
            "            for lib in *.so *.dylib *.dll;\n" +
            "            do if [ -f \"\$lib\" ]; then cp \"\$lib\" .backup/; fi; done\n" +
            "            if [ -f config/app-config.json ]; then cp config/app-config.json .backup/config/; fi\n" +
            "            for script in run.sh run.bat update.sh update.bat reset-superadmin.sh reset-superadmin.bat install-graal.sh install-graal.bat install-graal.ps1 add-cron-job.sh; do\n" +
            "                if [ -f \"\$script\" ]; then cp \"\$script\" .backup/; fi\n" +
            "            done\n" +
            "            echo \"[Updater] Applying update from \$SRC_ROOT...\"\n" +
            "            rm -f obsidianscout-server-native*\n" +
            "            if [ -f config/app-config.json ]; then\n" +
            "                mkdir -p .update_tmp_cfg\n" +
            "                cp config/app-config.json .update_tmp_cfg/app-config.json\n" +
            "            fi\n" +
            "            cp -R \"\$SRC_ROOT\"/* ./\n" +
            "            if [ -f .update_tmp_cfg/app-config.json ]; then\n" +
            "                mkdir -p config\n" +
            "                cp .update_tmp_cfg/app-config.json config/app-config.json\n" +
            "                rm -rf .update_tmp_cfg\n" +
            "            fi\n" +
            "            chmod +x ./*.sh 2>/dev/null || true\n" +
            "            TEMP_DIR=\$(dirname \"\$SRC_ROOT\")\n" +
            "            rm -rf \"\$TEMP_DIR\"\n" +
            "            rm -rf .update_tmp 2>/dev/null || true\n" +
            "            echo pending > .update_pending\n" +
            "            echo \"[Updater] Update applied. Restarting to test boot...\"\n" +
            "        fi\n" +
            "    fi\n" +
            "done\n"
        )
        runSh.setExecutable(true, false)

        val resetBat = File(bundleDir, "reset-superadmin.bat")
        resetBat.writeText(
            "@echo off\r\n" +
            "setlocal enabledelayedexpansion\r\n" +
            "set NATIVE_EXEC=\r\n" +
            "for %%f in (obsidianscout-server-native*.exe obsidianscout-server-native*) do (\r\n" +
            "    if exist \"%%f\" set NATIVE_EXEC=%%f\r\n" +
            ")\r\n" +
            "if defined NATIVE_EXEC (\r\n" +
            "    .\\!NATIVE_EXEC! --reset-superadmin %*\r\n" +
            "    exit /b %ERRORLEVEL%\r\n" +
            ")\r\n" +
            "java --add-opens=java.base/java.lang=ALL-UNNAMED --add-opens=java.base/java.io=ALL-UNNAMED --enable-native-access=ALL-UNNAMED --sun-misc-unsafe-memory-access=allow -cp obsidianscout-server.jar com.obsidianscout.utils.ResetSuperAdminKt %*\r\n" +
            "pause\r\n"
        )

        val resetSh = File(bundleDir, "reset-superadmin.sh")
        resetSh.writeText(
            "#!/bin/sh\n" +
            "HAS_LOCAL_NATIVE=\"\"\n" +
            "for native_bin in ./obsidianscout-server-native*; do\n" +
            "    if [ -x \"\$native_bin\" ] && [ -f \"\$native_bin\" ]; then\n" +
            "        HAS_LOCAL_NATIVE=\"\$native_bin\"\n" +
            "        break\n" +
            "    fi\n" +
            "done\n" +
            "if [ -n \"\$HAS_LOCAL_NATIVE\" ]; then\n" +
            "    exec \"\$HAS_LOCAL_NATIVE\" --reset-superadmin \"\$@\"\n" +
            "fi\n" +
            "java --add-opens=java.base/java.lang=ALL-UNNAMED --add-opens=java.base/java.io=ALL-UNNAMED --enable-native-access=ALL-UNNAMED --sun-misc-unsafe-memory-access=allow -cp obsidianscout-server.jar com.obsidianscout.utils.ResetSuperAdminKt \"\$@\"\n"
        )
        resetSh.setExecutable(true, false)

        bundleDir.walkTopDown()
            .filter { it.isFile && it.name.endsWith(".sh") }
            .forEach { shFile ->
                val text = shFile.readText().replace("\r\n", "\n")
                shFile.writeText(text)
                shFile.setExecutable(true, false)
            }

        val configFile = File(bundleDir, "config/app-config.json")
        if (configFile.exists()) {
            var text = configFile.readText()
            val secretFields = listOf(
                "sessionSecret",
                "keystorePassword",
                "adminPassword"
            )
            for (field in secretFields) {
                text = text.replace(
                    Regex("(\"$field\"\\s*:\\s*)\"[^\"]*\""),
                    "\$1\"changeme\""
                )
            }
            // Blank means "no password" or "generate one" here; a placeholder would be taken for a real password.
            for (field in listOf("password", "google_sheet_password")) {
                text = text.replace(Regex("(\"$field\"\\s*:\\s*)\"[^\"]*\""), "\$1\"\"")
            }
            text = text.replace(
                Regex("(\"type\"\\s*:\\s*)\"[^\"]*\""),
                "\$1\"sqlite\""
            )
            configFile.writeText(text)
            println("Sanitized secrets in bundle config: ${configFile.absolutePath}")
        }
    }
}

tasks.register("buildjar") {
    group = "build"
    description = "Assembles the server fat jar and configuration bundle."
    dependsOn(buildBundle)
    doLast {
        println("=========================================================================")
        println("BUILD SUCCESSFUL")
        println("Fat JAR and Configuration bundle assembled successfully!")
        println("Location: " + rootProject.layout.buildDirectory.dir("bundle").get().asFile.absolutePath)
        println("=========================================================================")
    }
}

fun incrementVersion(version: String): String {
    val parts = version.split(".").mapNotNull { it.toIntOrNull() }.toMutableList()
    while (parts.size < 4) parts.add(0)

    var carry = 1
    for (i in parts.size - 1 downTo 0) {
        val sum = parts[i] + carry
        parts[i] = sum % 10
        carry = sum / 10
        if (carry == 0) break
    }
    return parts.joinToString(".")
}

tasks.register("bumpVersion") {
    group = "publishing"
    description = "Auto-increments current_version in config/app-config.json and AppConfig.kt before bundling."
    dependsOn("regenerateConfigs")
    onlyIf { !project.hasProperty("skipBump") }
    doLast {
        val configFile = file("config/app-config.json")
        val appConfigKt = file("src/main/kotlin/com/obsidianscout/config/AppConfig.kt")
        val outerConfigFile = file("../config/app-config.json")

        val versionRegex = Regex("\"current_version\"\\s*:\\s*\"([^\"]+)\"")
        val configText = configFile.readText()
        val match = versionRegex.find(configText)
            ?: error("[bumpVersion] Could not find \"current_version\" in ${configFile.absolutePath}")

        val oldVersion = match.groupValues[1]
        val newVersion = incrementVersion(oldVersion)
        println("[bumpVersion] $oldVersion -> $newVersion")

        configFile.writeText(
            configText.replace(match.value, "\"current_version\": \"$newVersion\"")
        )
        println("[bumpVersion] Updated ${configFile.absolutePath}")

        if (outerConfigFile.exists()) {
            val outerText = outerConfigFile.readText()
            val outerMatch = versionRegex.find(outerText)
            if (outerMatch != null) {
                outerConfigFile.writeText(
                    outerText.replace(outerMatch.value, "\"current_version\": \"$newVersion\"")
                )
                println("[bumpVersion] Updated ${outerConfigFile.absolutePath}")
            }
        }

        val ktText = appConfigKt.readText()
        val ktRegex = Regex("(val current_version: String = \")[^\"]+(\")")
        val patchedKt = ktRegex.replace(ktText) { matchResult ->
            matchResult.groupValues[1] + newVersion + matchResult.groupValues[2]
        }
        if (patchedKt != ktText) {
            appConfigKt.writeText(patchedKt)
            println("[bumpVersion] Updated default in ${appConfigKt.absolutePath}")
        }

        val swFile = file("src/main/resources/static/sw.js")
        if (swFile.exists()) {
            val swText = swFile.readText()
            val swRegex = Regex("const CACHE_NAME = ['\"][^'\"]+['\"];")
            val sanitizedVer = newVersion.replace(".", "-")
            val newCacheConst = "const CACHE_NAME = 'obsidianscout-shell-v$sanitizedVer';"
            val patchedSw = swRegex.replace(swText, newCacheConst)
            if (patchedSw != swText) {
                swFile.writeText(patchedSw)
                println("[bumpVersion] Updated CACHE_NAME in ${swFile.absolutePath} to obsidianscout-shell-v$sanitizedVer")
            }
        }
        val outerSwFile = file("../static/sw.js")
        if (outerSwFile.exists() && outerSwFile.canonicalPath != swFile.canonicalPath) {
            val swText = outerSwFile.readText()
            val swRegex = Regex("const CACHE_NAME = ['\"][^'\"]+['\"];")
            val sanitizedVer = newVersion.replace(".", "-")
            val newCacheConst = "const CACHE_NAME = 'obsidianscout-shell-v$sanitizedVer';"
            val patchedSw = swRegex.replace(swText, newCacheConst)
            if (patchedSw != swText) {
                outerSwFile.writeText(patchedSw)
                println("[bumpVersion] Updated CACHE_NAME in ${outerSwFile.absolutePath} to obsidianscout-shell-v$sanitizedVer")
            }
        }
    }
}

tasks.register("publish") {
    group = "publishing"
    description = "Bumps the version, assembles the server fat jar and configuration bundle for publishing/shipping."
    dependsOn("bumpVersion", "buildjar")
}

// Developer utilities (src/tools/kotlin) are built against the server code but are not
// shipped in the server jar or native binary.
val toolsSourceSet = sourceSets.create("tools") {
    compileClasspath += sourceSets["main"].output + sourceSets["main"].compileClasspath
    runtimeClasspath += sourceSets["main"].output + sourceSets["main"].runtimeClasspath
}
// Lets the tools use `internal` server code, the same way tests can.
kotlin.target.compilations.getByName("tools").associateWith(kotlin.target.compilations.getByName("main"))

tasks.register<JavaExec>("verifyMobile") {
    group = "verification"
    description = "Runs the mobile API verification script."
    classpath = toolsSourceSet.runtimeClasspath
    mainClass.set("com.obsidianscout.utils.VerifyMobileApiKt")
}

tasks.register<JavaExec>("dumpSettings") {
    group = "verification"
    description = "Dumps app settings from database."
    classpath = toolsSourceSet.runtimeClasspath
    mainClass.set("com.obsidianscout.utils.DumpSettingsKt")
}

tasks.register<JavaExec>("regenerateConfigs") {
    group = "build"
    description = "Regenerates all default configuration files from updated defaults in the code."
    classpath = toolsSourceSet.runtimeClasspath
    mainClass.set("com.obsidianscout.utils.RegenerateConfigsKt")
}

tasks.register<JavaExec>("updateReflections") {
    group = "build"
    description = "Scans all classes and automatically updates reflect-config.json for GraalVM native image."
    classpath = sourceSets["main"].runtimeClasspath
    mainClass.set("com.obsidianscout.utils.UpdateReflectionsKt")
}

// A native image only finds serializers for classes listed in reflect-config.json, so a new @Serializable class
// that isn't listed fails at runtime ("Serializer for class ... is not found"). Refresh the list before every
// native build instead of relying on someone remembering to run updateReflections.
tasks.matching { it.name == "nativeCompile" }.configureEach {
    dependsOn("updateReflections")
}

val javaToolchains = project.extensions.getByType<JavaToolchainService>()

graalvmNative {
    toolchainDetection.set(true)
    binaries {
        named("main") {
            imageName.set("obsidianscout-server-native")
            mainClass.set("com.obsidianscout.AppKt")
            javaLauncher.set(
                javaToolchains.launcherFor {
                    languageVersion.set(JavaLanguageVersion.of(25))
                }
            )
            buildArgs.addAll(
                // Target baseline CPU features (ARMv8.0-A / x86-64) so binaries run on Raspberry Pi 4B (Cortex-A72, no LSE) and older CPUs.
                "-march=compatibility",
                "-H:+UnlockExperimentalVMOptions",
                "-H:+ReportExceptionStackTraces",
                "-H:EnableURLProtocols=http,https",
                "-H:ReflectionConfigurationFiles=${projectDir}/src/main/resources/META-INF/native-image/com.obsidianscout/obsidianscout-server/reflect-config.json",
                "-H:ResourceConfigurationFiles=${projectDir}/src/main/resources/META-INF/native-image/com.obsidianscout/obsidianscout-server/resource-config.json",
                "--no-fallback",
                "-Djava.awt.headless=true",
                // Build-time initialization for libraries with safe static initializers only
                "--initialize-at-build-time=kotlin.",
                "--initialize-at-build-time=kotlin.reflect.",
                "--initialize-at-build-time=kotlinx.datetime.",
                "--initialize-at-build-time=kotlinx.",
                "--initialize-at-build-time=org.jetbrains.exposed.",
                "--initialize-at-build-time=ch.qos.logback.",
                "--initialize-at-build-time=org.slf4j.",
                "--initialize-at-build-time=org.sqlite.util.",
                "--initialize-at-build-time=org.sqlite.util.ProcessRunner",
                "--initialize-at-build-time=org.xml.sax.",
                "--initialize-at-build-time=org.xml.sax.helpers.LocatorImpl",
                // Runtime initialization overrides for classes with random state or runtime-specific seeds
                "--initialize-at-run-time=kotlin.uuid.",
                "--initialize-at-run-time=kotlin.random.",
                "--initialize-at-run-time=java.security.SecureRandom"
            )
        }
    }
}



val nativeArchs = listOf("arm64", "arm32", "x86", "x86_64", "riscv64", "ppc64le", "s390x")

val nativeBundleTasks = nativeArchs.map { arch ->
    val taskName = "buildNativeBundle${arch.replaceFirstChar { if (it.isLowerCase()) it.titlecase() else it.toString() }}"
    tasks.register<Copy>(taskName) {
        group = "distribution"
        description = "Assembles native binary distribution bundle folder for architecture: $arch"

        dependsOn("shadowJar", "regenerateConfigs", "bumpVersion")
        if (project.hasProperty("withNativeImage") || System.getenv("GRAALVM_HOME") != null) {
            tasks.findByName("nativeCompile")?.let { dependsOn(it) }
        }
        mustRunAfter("bumpVersion")

        from(layout.buildDirectory.dir("native/nativeCompile")) {
            into(".")
        }

        from(tasks.named("shadowJar")) {
            into(".")
        }

        from(file("config")) {
            into("config")
            exclude("secrets.json*", "*.jks", "*.bak", "app-config.old-format.json")
        }

        from(file("docs")) {
            into("docs")
            exclude("dev/**")
        }

        from(file("src/main/resources/static")) {
            into("static")
        }

        from(file("scripts/update.sh")) { into(".") }
        from(file("scripts/update.bat")) { into(".") }
        from(file("scripts/configure_ntp.sh")) { into(".") }
        from(file("scripts/configure_ntp.ps1")) { into(".") }
        from(file("scripts/add-cron-job.sh")) { into(".") }
        from(file("scripts/install-graal.sh")) { into(".") }
        from(file("scripts/install-graal.bat")) { into(".") }
        from(file("scripts/install-graal.ps1")) { into(".") }
        from(file("scripts/log-viewer.bat")) { into(".") }
        from(file("scripts/log-viewer.ps1")) { into(".") }

        into(rootProject.layout.buildDirectory.dir("bundle-native/$arch"))

        doLast {
            val bundleDir = rootProject.layout.buildDirectory.dir("bundle-native/$arch").get().asFile

            val nativeWin = File(bundleDir, "obsidianscout-server-native.exe")
            val nativeUnix = File(bundleDir, "obsidianscout-server-native")
            if (nativeWin.exists()) {
                val archWin = File(bundleDir, "obsidianscout-server-native-$arch.exe")
                if (!archWin.exists()) nativeWin.copyTo(archWin, overwrite = true)
            }
            if (nativeUnix.exists()) {
                val archUnix = File(bundleDir, "obsidianscout-server-native-$arch")
                if (!archUnix.exists()) nativeUnix.copyTo(archUnix, overwrite = true)
                archUnix.setExecutable(true, false)
            }

            val runBat = File(bundleDir, "run.bat")
            runBat.writeText(
                "@echo off\r\n" +
                "setlocal enabledelayedexpansion\r\n" +
                "set BINARY_NAME=obsidianscout-server-native-$arch.exe\r\n" +
                "if exist \"!BINARY_NAME!\" (\r\n" +
                "    set EXEC_CMD=.\\!BINARY_NAME!\r\n" +
                ") else if exist obsidianscout-server-native.exe (\r\n" +
                "    set EXEC_CMD=.\\obsidianscout-server-native.exe\r\n" +
                ") else if exist obsidianscout-server-native-$arch (\r\n" +
                "    set EXEC_CMD=.\\obsidianscout-server-native-$arch\r\n" +
                ") else (\r\n" +
                "    echo [ObsidianScout Native] Native binary not found, checking GraalVM JDK for high-performance JVM execution...\r\n" +
                "    set GRAAL_JAVA=%USERPROFILE%\\.graalvm\\graalvm-jdk-25\\bin\\java.exe\r\n" +
                "    if not exist \"!GRAAL_JAVA!\" (\r\n" +
                "        if defined GRAALVM_HOME if exist \"%GRAALVM_HOME%\\bin\\java.exe\" set GRAAL_JAVA=%GRAALVM_HOME%\\bin\\java.exe\r\n" +
                "    )\r\n" +
                "    if not exist \"!GRAAL_JAVA!\" (\r\n" +
                "        echo [ObsidianScout] Auto-installing GraalVM JDK 25 for high-performance execution...\r\n" +
                "        if exist install-graal.bat call .\\install-graal.bat\r\n" +
                "        if exist \"%USERPROFILE%\\.graalvm\\graalvm-jdk-25\\bin\\java.exe\" set GRAAL_JAVA=%USERPROFILE%\\.graalvm\\graalvm-jdk-25\\bin\\java.exe\r\n" +
                "    )\r\n" +
                "    if exist \"!GRAAL_JAVA!\" (\r\n" +
                "        echo [ObsidianScout] Using GraalVM High-Performance JVM: !GRAAL_JAVA!\r\n" +
                "        set EXEC_CMD=\"!GRAAL_JAVA!\" -Djava.awt.headless=true --add-opens=java.base/java.lang=ALL-UNNAMED --add-opens=java.base/java.lang.reflect=ALL-UNNAMED --add-opens=java.base/java.io=ALL-UNNAMED --add-opens=java.base/java.nio=ALL-UNNAMED --add-opens=java.base/sun.nio.ch=ALL-UNNAMED --add-opens=java.base/java.util=ALL-UNNAMED --add-opens=java.base/java.util.concurrent=ALL-UNNAMED --add-opens=jdk.unsupported/sun.misc=ALL-UNNAMED --enable-native-access=ALL-UNNAMED --sun-misc-unsafe-memory-access=allow -Xms256m -Xmx1024m -jar obsidianscout-server.jar\r\n" +
                "    ) else (\r\n" +
                "        set EXEC_CMD=java -Djava.awt.headless=true --add-opens=java.base/java.lang=ALL-UNNAMED --add-opens=java.base/java.lang.reflect=ALL-UNNAMED --add-opens=java.base/java.io=ALL-UNNAMED --add-opens=java.base/java.nio=ALL-UNNAMED --add-opens=java.base/sun.nio.ch=ALL-UNNAMED --add-opens=java.base/java.util=ALL-UNNAMED --add-opens=java.base/java.util.concurrent=ALL-UNNAMED --add-opens=jdk.unsupported/sun.misc=ALL-UNNAMED --enable-native-access=ALL-UNNAMED --sun-misc-unsafe-memory-access=allow -Xms256m -Xmx1024m -jar obsidianscout-server.jar\r\n" +
                "    )\r\n" +
                ")\r\n" +
                ":loop\r\n" +
                "if not exist logs mkdir logs\r\n" +
                "echo [ObsidianScout Native] Starting server ($arch native binary)...\r\n" +
                "%EXEC_CMD% 2>>logs\\native-stderr.log\r\n" +
                "set EXIT_CODE=%ERRORLEVEL%\r\n" +
                // For the next start's log (see run.bat above).
                "if not exist logs mkdir logs\r\n" +
                ">logs\\last-exit-code.txt echo !EXIT_CODE!\r\n" +
                // ping, not timeout: timeout returns at once without a console (see run.bat above).
                "ping -n 4 127.0.0.1 >nul 2>&1\r\n" +
                "if exist .update_pending (\r\n" +
                "    echo [Updater] Faulty installation detected. Server exited with code !EXIT_CODE! while update was pending testing.\r\n" +
                "    echo [Updater] Initiating automatic rollback...\r\n" +
                // --check-and-rollback exits 10 once it has rolled back (and blacklisted the version). Native-only
                // machines often have no java on PATH, so fall back to the backed-up native binary, which takes the same flag.
                "    set CHECK_RC=1\r\n" +
                "    if exist .backup\\obsidianscout-server.jar (\r\n" +
                "        java --add-opens=java.base/java.lang=ALL-UNNAMED --add-opens=java.base/java.io=ALL-UNNAMED --enable-native-access=ALL-UNNAMED --sun-misc-unsafe-memory-access=allow -cp .backup\\obsidianscout-server.jar com.obsidianscout.utils.UpdateRecoveryManagerKt --check-and-rollback !EXIT_CODE! >nul 2>&1\r\n" +
                "        set CHECK_RC=!ERRORLEVEL!\r\n" +
                "    )\r\n" +
                "    if not \"!CHECK_RC!\"==\"10\" (\r\n" +
                "        for %%f in (.backup\\obsidianscout-server-native*.exe) do (\r\n" +
                "            if not \"!CHECK_RC!\"==\"10\" (\r\n" +
                "                \"%%f\" --check-and-rollback !EXIT_CODE! >nul 2>&1\r\n" +
                "                set CHECK_RC=!ERRORLEVEL!\r\n" +
                "            )\r\n" +
                "        )\r\n" +
                "    )\r\n" +
                "    del /q obsidianscout-server-native* >nul 2>&1\r\n" +
                "    if exist .backup\\obsidianscout-server-native* copy /y \".backup\\obsidianscout-server-native*\" \".\" >nul\r\n" +
                "    if exist .backup\\obsidianscout-server.jar copy /y \".backup\\obsidianscout-server.jar\" \".\" >nul\r\n" +
                "    if exist .backup\\config\\app-config.json (\r\n" +
                "        if not exist config mkdir config\r\n" +
                "        copy /y \".backup\\config\\app-config.json\" \"config\\\" >nul\r\n" +
                "    )\r\n" +
                "    del /q .update_pending >nul 2>&1\r\n" +
                "    del /q .update_result >nul 2>&1\r\n" +
                "    cmd /c \"%~f0\" %*\r\n" +
                "    exit /b 0\r\n" +
                ")\r\n" +
                "if exist .update_result (\r\n" +
                "    set /p SRC_ROOT=<.update_result\r\n" +
                "    del /q .update_result\r\n" +
                "    if exist \"!SRC_ROOT!\" (\r\n" +
                "        echo [Updater] Backing up current native installation...\r\n" +
                "        if not exist .backup mkdir .backup\r\n" +
                "        del /q .backup\\obsidianscout-server-native* >nul 2>&1\r\n" +
                "        if exist obsidianscout-server-native* copy /y \"obsidianscout-server-native*\" \".backup\\\" >nul\r\n" +
                "        if exist obsidianscout-server.jar copy /y \"obsidianscout-server.jar\" \".backup\\\" >nul\r\n" +
                "        if exist *.dll copy /y \"*.dll\" \".backup\\\" >nul 2>&1\r\n" +
                "        echo [Updater] Applying update from !SRC_ROOT!...\r\n" +
                "        del /q obsidianscout-server-native* >nul 2>&1\r\n" +
                "        if exist config\\app-config.json (\r\n" +
                "            if not exist .update_tmp_cfg mkdir .update_tmp_cfg\r\n" +
                "            copy /y \"config\\app-config.json\" \".update_tmp_cfg\\app-config.json\" >nul\r\n" +
                "        )\r\n" +
                "        ping -n 4 127.0.0.1 >nul 2>&1\r\n" +
                "        set COPY_ATTEMPTS=0\r\n" +
                "        :copy_loop_native\r\n" +
                "        set /a COPY_ATTEMPTS+=1\r\n" +
                "        xcopy /e /y /h /i /r /k /c \"!SRC_ROOT!\\*\" \".\" <nul >nul\r\n" +
                "        if errorlevel 1 (\r\n" +
                "            if !COPY_ATTEMPTS! LSS 5 (\r\n" +
                "                ping -n 3 127.0.0.1 >nul 2>&1\r\n" +
                "                goto copy_loop_native\r\n" +
                "            )\r\n" +
                "        )\r\n" +
                "        if exist .update_tmp_cfg\\app-config.json (\r\n" +
                "            if not exist config mkdir config\r\n" +
                "            copy /y \".update_tmp_cfg\\app-config.json\" \"config\\app-config.json\" >nul\r\n" +
                "            rd /s /q .update_tmp_cfg >nul 2>&1\r\n" +
                "        )\r\n" +
                "        for %%i in (\"!SRC_ROOT!\") do set TEMP_DIR=%%~fi\\..\r\n" +
                "        rd /s /q \"!TEMP_DIR!\" >nul 2>&1\r\n" +
                "        if exist .update_tmp rd /s /q .update_tmp >nul 2>&1\r\n" +
                "        echo pending > .update_pending\r\n" +
                "        echo [Updater] Update applied. Restarting server...\r\n" +
                "        cmd /c \"%~f0\" %*\r\n" +
                "        exit /b 0\r\n" +
                "    )\r\n" +
                ")\r\n" +
                "goto loop\r\n"
            )

            val runSh = File(bundleDir, "run.sh")
            runSh.writeText(
                "#!/bin/sh\n" +
                "chmod +x ./*native* ./*.sh 2>/dev/null || true\n" +
                "USE_NATIVE=0\n" +
                "NATIVE_BIN=\"\"\n" +
                "NATIVE_FAST_FAILS=0\n" +
                "JAVA_EXEC=\"\"\n" +
                "JAVA_OPTS=\"\"\n" +
                "setup_jvm() {\n" +
                "    GRAAL_JAVA=\"\$HOME/.graalvm/graalvm-jdk-25/bin/java\"\n" +
                "    if [ ! -x \"\$GRAAL_JAVA\" ] && [ -n \"\$GRAALVM_HOME\" ] && [ -x \"\$GRAALVM_HOME/bin/java\" ]; then\n" +
                "        GRAAL_JAVA=\"\$GRAALVM_HOME/bin/java\"\n" +
                "    fi\n" +
                "    if [ ! -x \"\$GRAAL_JAVA\" ]; then\n" +
                "        echo \"[ObsidianScout] Auto-installing GraalVM JDK 25 for high-performance execution...\"\n" +
                "        if [ -x ./install-graal.sh ]; then\n" +
                "            ./install-graal.sh\n" +
                "        fi\n" +
                "        if [ -x \"\$HOME/.graalvm/graalvm-jdk-25/bin/java\" ]; then\n" +
                "            GRAAL_JAVA=\"\$HOME/.graalvm/graalvm-jdk-25/bin/java\"\n" +
                "        fi\n" +
                "    fi\n" +
                "    if [ -x \"\$GRAAL_JAVA\" ]; then\n" +
                "        echo \"[ObsidianScout] Using GraalVM High-Performance JVM: \$GRAAL_JAVA\"\n" +
                "        JAVA_EXEC=\"\$GRAAL_JAVA\"\n" +
                "    else\n" +
                "        echo \"[ObsidianScout] Falling back to system default Java...\"\n" +
                "        JAVA_EXEC=\"java\"\n" +
                "    fi\n" +
                "    JAVA_OPTS=\"-Djava.awt.headless=true --add-opens=java.base/java.lang=ALL-UNNAMED --add-opens=java.base/java.lang.reflect=ALL-UNNAMED --add-opens=java.base/java.io=ALL-UNNAMED --add-opens=java.base/java.nio=ALL-UNNAMED --add-opens=java.base/sun.nio.ch=ALL-UNNAMED --add-opens=java.base/java.util=ALL-UNNAMED --add-opens=java.base/java.util.concurrent=ALL-UNNAMED --add-opens=jdk.unsupported/sun.misc=ALL-UNNAMED --enable-native-access=ALL-UNNAMED --sun-misc-unsafe-memory-access=allow -Xms256m -Xmx1024m\"\n" +
                "}\n" +
                "BINARY_NAME=\"obsidianscout-server-native-$arch\"\n" +
                "if [ -f \"./\$BINARY_NAME\" ]; then\n" +
                "    chmod +x \"./\$BINARY_NAME\" 2>/dev/null || true\n" +
                "    NATIVE_BIN=\"./\$BINARY_NAME\"\n" +
                "    USE_NATIVE=1\n" +
                "elif [ -f \"./obsidianscout-server-native\" ]; then\n" +
                "    chmod +x \"./obsidianscout-server-native\" 2>/dev/null || true\n" +
                "    NATIVE_BIN=\"./obsidianscout-server-native\"\n" +
                "    USE_NATIVE=1\n" +
                "else\n" +
                "    echo \"[ObsidianScout Native] Native binary not found, checking GraalVM JDK for high-performance JVM execution...\"\n" +
                "    setup_jvm\n" +
                "fi\n" +
                "while true; do\n" +
                "    if [ \"\$USE_NATIVE\" = \"1\" ]; then\n" +
                "        echo \"[ObsidianScout Native] Starting server ($arch native binary)...\"\n" +
                "        START_TS=\$(date +%s 2>/dev/null || echo 0)\n" +
                "        \"\$NATIVE_BIN\"\n" +
                "        EXIT_CODE=\$?\n" +
                "        END_TS=\$(date +%s 2>/dev/null || echo 0)\n" +
                "        ELAPSED=\$((END_TS - START_TS))\n" +
                "        mkdir -p logs 2>/dev/null && echo \"\$EXIT_CODE\" > logs/last-exit-code.txt\n" +
                "        if [ ! -f .update_pending ] && [ ! -f .update_result ] && [ -f obsidianscout-server.jar ]; then\n" +
                "            case \"\$EXIT_CODE\" in\n" +
                "                126|127|132)\n" +
                "                    echo \"[ObsidianScout Native] Native binary cannot run on this machine (code \$EXIT_CODE). Falling back to JVM (obsidianscout-server.jar)...\"\n" +
                "                    USE_NATIVE=0\n" +
                "                    setup_jvm\n" +
                "                    sleep 1\n" +
                "                    continue\n" +
                "                    ;;\n" +
                "            esac\n" +
                "            if [ \"\$EXIT_CODE\" -ne 0 ] && [ \"\$ELAPSED\" -lt 5 ]; then\n" +
                "                NATIVE_FAST_FAILS=\$((NATIVE_FAST_FAILS + 1))\n" +
                "                if [ \"\$NATIVE_FAST_FAILS\" -ge 2 ]; then\n" +
                "                    echo \"[ObsidianScout Native] Native binary exited immediately (code \$EXIT_CODE) twice in a row. Falling back to JVM (obsidianscout-server.jar)...\"\n" +
                "                    USE_NATIVE=0\n" +
                "                    setup_jvm\n" +
                "                    sleep 1\n" +
                "                    continue\n" +
                "                fi\n" +
                "            else\n" +
                "                NATIVE_FAST_FAILS=0\n" +
                "            fi\n" +
                "        fi\n" +
                "    else\n" +
                "        [ -n \"\$JAVA_EXEC\" ] || setup_jvm\n" +
                "        echo \"[ObsidianScout] Starting server (JVM: \$JAVA_EXEC)...\"\n" +
                "        \"\$JAVA_EXEC\" \$JAVA_OPTS -jar obsidianscout-server.jar\n" +
                "        EXIT_CODE=\$?\n" +
                "        mkdir -p logs 2>/dev/null && echo \"\$EXIT_CODE\" > logs/last-exit-code.txt\n" +
                "    fi\n" +
                "    sleep 3\n" +
                "    if [ -f .update_pending ]; then\n" +
                "        echo \"[Updater] Faulty installation detected! Exited code \$EXIT_CODE while update was pending.\"\n" +
                "        echo \"[Updater] Restoring backup...\"\n" +
                // Blacklist the failed version and file the crash report (exit 10 = rolled back), as run.sh in the JVM
                // bundle does. Try java first, then the backed-up native binary for machines without java.
                "        CHECK_RC=1\n" +
                "        if [ -f .backup/obsidianscout-server.jar ] && command -v java >/dev/null 2>&1; then\n" +
                "            CHECK_RC=0\n" +
                "            java --add-opens=java.base/java.lang=ALL-UNNAMED --add-opens=java.base/java.io=ALL-UNNAMED --enable-native-access=ALL-UNNAMED --sun-misc-unsafe-memory-access=allow -cp .backup/obsidianscout-server.jar com.obsidianscout.utils.UpdateRecoveryManagerKt --check-and-rollback \$EXIT_CODE >/dev/null 2>&1 || CHECK_RC=\$?\n" +
                "        fi\n" +
                "        if [ \"\$CHECK_RC\" -ne 10 ]; then\n" +
                "            for rbin in .backup/obsidianscout-server-native*; do\n" +
                "                if [ -f \"\$rbin\" ] && [ \"\$CHECK_RC\" -ne 10 ]; then\n" +
                "                    chmod +x \"\$rbin\" 2>/dev/null || true\n" +
                "                    CHECK_RC=0\n" +
                "                    \"./\$rbin\" --check-and-rollback \$EXIT_CODE >/dev/null 2>&1 || CHECK_RC=\$?\n" +
                "                fi\n" +
                "            done\n" +
                "        fi\n" +
                "        # The rollback restores the launcher scripts, and the copy drops their executable bit\n" +
                "        chmod +x ./*.sh 2>/dev/null || true\n" +
                "        rm -f obsidianscout-server-native*\n" +
                "        for nfile in .backup/obsidianscout-server-native*; do\n" +
                "            if [ -f \"\$nfile\" ]; then cp \"\$nfile\" ./ && chmod +x \"./\$(basename \"\$nfile\")\"; fi\n" +
                "        done\n" +
                "        if [ -f .backup/obsidianscout-server.jar ]; then cp .backup/obsidianscout-server.jar ./; fi\n" +
                "        if [ -f .backup/config/app-config.json ]; then\n" +
                "            mkdir -p config\n" +
                "            cp .backup/config/app-config.json config/\n" +
                "        fi\n" +
                "        rm -f .update_pending .update_result\n" +
                "        exec \"\$0\" \"\$@\"\n" +
                "    fi\n" +
                "    if [ -f .update_result ]; then\n" +
                "        SRC_ROOT=\$(cat .update_result)\n" +
                "        rm -f .update_result\n" +
                "        if [ -d \"\$SRC_ROOT\" ]; then\n" +
                "            echo \"[Updater] Applying update from \$SRC_ROOT...\"\n" +
                "            rm -f obsidianscout-server-native*\n" +
                "            if [ -f config/app-config.json ]; then\n" +
                "                mkdir -p .update_tmp_cfg\n" +
                "                cp config/app-config.json .update_tmp_cfg/app-config.json\n" +
                "            fi\n" +
                "            cp -R \"\$SRC_ROOT\"/* ./\n" +
                "            if [ -f .update_tmp_cfg/app-config.json ]; then\n" +
                "                mkdir -p config\n" +
                "                cp .update_tmp_cfg/app-config.json config/app-config.json\n" +
                "                rm -rf .update_tmp_cfg\n" +
                "            fi\n" +
                "            echo pending > .update_pending\n" +
                "            echo \"[Updater] Update applied. Restarting server...\"\n" +
                "            exec \"\$0\" \"\$@\"\n" +
                "        fi\n" +
                "    fi\n" +
                "done\n"
            )
            runSh.setExecutable(true, false)

            val resetBat = File(bundleDir, "reset-superadmin.bat")
            resetBat.writeText(
                "@echo off\r\n" +
                "setlocal enabledelayedexpansion\r\n" +
                "set NATIVE_EXEC=\r\n" +
                "for %%f in (obsidianscout-server-native*.exe obsidianscout-server-native*) do (\r\n" +
                "    if exist \"%%f\" set NATIVE_EXEC=%%f\r\n" +
                ")\r\n" +
                "if defined NATIVE_EXEC (\r\n" +
                "    .\\!NATIVE_EXEC! --reset-superadmin %*\r\n" +
                "    exit /b %ERRORLEVEL%\r\n" +
                ")\r\n" +
                "java --add-opens=java.base/java.lang=ALL-UNNAMED --add-opens=java.base/java.io=ALL-UNNAMED --enable-native-access=ALL-UNNAMED --sun-misc-unsafe-memory-access=allow -cp obsidianscout-server.jar com.obsidianscout.utils.ResetSuperAdminKt %*\r\n" +
                "pause\r\n"
            )

            val resetSh = File(bundleDir, "reset-superadmin.sh")
            resetSh.writeText(
                "#!/bin/sh\n" +
                "HAS_LOCAL_NATIVE=\"\"\n" +
                "for native_bin in ./obsidianscout-server-native*; do\n" +
                "    if [ -x \"\$native_bin\" ] && [ -f \"\$native_bin\" ]; then\n" +
                "        HAS_LOCAL_NATIVE=\"\$native_bin\"\n" +
                "        break\n" +
                "    fi\n" +
                "done\n" +
                "if [ -n \"\$HAS_LOCAL_NATIVE\" ]; then\n" +
                "    exec \"\$HAS_LOCAL_NATIVE\" --reset-superadmin \"\$@\"\n" +
                "fi\n" +
                "java --add-opens=java.base/java.lang=ALL-UNNAMED --add-opens=java.base/java.io=ALL-UNNAMED --enable-native-access=ALL-UNNAMED --sun-misc-unsafe-memory-access=allow -cp obsidianscout-server.jar com.obsidianscout.utils.ResetSuperAdminKt \"\$@\"\n"
            )
            resetSh.setExecutable(true, false)

            bundleDir.walkTopDown()
                .filter { it.isFile && it.name.endsWith(".sh") }
                .forEach { shFile ->
                    val text = shFile.readText().replace("\r\n", "\n")
                    shFile.writeText(text)
                    shFile.setExecutable(true, false)
                }

            val configFile = File(bundleDir, "config/app-config.json")
            var currentVer = ""
            if (configFile.exists()) {
                var text = configFile.readText()
                val verMatch = Regex("\"current_version\"\\s*:\\s*\"([^\"]+)\"").find(text)
                if (verMatch != null) currentVer = verMatch.groupValues[1]

                val secretFields = listOf(
                    "sessionSecret",
                    "keystorePassword",
                    "adminPassword"
                )
                for (field in secretFields) {
                    text = text.replace(
                        Regex("(\"$field\"\\s*:\\s*)\"[^\"]*\""),
                        "\$1\"changeme\""
                    )
                }
                // Blank means "no password" or "generate one" here; a placeholder would be taken for a real password.
                for (field in listOf("password", "google_sheet_password")) {
                    text = text.replace(Regex("(\"$field\"\\s*:\\s*)\"[^\"]*\""), "\$1\"\"")
                }
                text = text.replace(
                    Regex("(\"type\"\\s*:\\s*)\"[^\"]*\""),
                    "\$1\"sqlite\""
                )
                configFile.writeText(text)
            }

            if (currentVer.isNotEmpty()) {
                val versionedDir = rootProject.layout.buildDirectory.dir("bundle-native/obsidianscout-v$currentVer-$arch").get().asFile
                bundleDir.copyRecursively(versionedDir, overwrite = true)
                println("[publishnative] Created versioned bundle folder: ${versionedDir.absolutePath}")
            }
        }
    }
}

val buildNativeBundles = tasks.register("buildNativeBundles") {
    group = "distribution"
    description = "Assembles native binary distribution bundles for all architectures (" + nativeArchs.joinToString(", ") + ")."
    dependsOn(nativeBundleTasks)
}

tasks.register("publishnative") {
    group = "publishing"
    description = "Bumps version and builds native binary distribution bundles for target architectures."
    dependsOn("bumpVersion", buildNativeBundles)
    doLast {
        val configFile = file("config/app-config.json")
        val verMatch = if (configFile.exists()) Regex("\"current_version\"\\s*:\\s*\"([^\"]+)\"").find(configFile.readText()) else null
        val verStr = verMatch?.groupValues?.get(1) ?: ""

        println("=========================================================================")
        println("NATIVE PUBLISH SUCCESSFUL")
        if (verStr.isNotEmpty()) {
            println("Version: v$verStr")
        }
        println("Native binary distribution bundles assembled for target architectures:")
        nativeArchs.forEach { arch ->
            val folderName = if (verStr.isNotEmpty()) "obsidianscout-v$verStr-$arch" else arch
            println("  - %-8s: %s".format(arch, rootProject.layout.buildDirectory.dir("bundle-native/$folderName").get().asFile.absolutePath))
        }
        println("=========================================================================")
    }
}

