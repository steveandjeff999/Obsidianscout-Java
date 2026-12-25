package com.obsidianscout.routes

import java.net.URI
import java.util.concurrent.ConcurrentHashMap

/**
 * Smooth navigation (feature flag `soft_navigation`): pages that js/layout/router.js can swap into the open document.
 *
 * Page scripts are written for a document of their own: they share global names, start on DOMContentLoaded and never
 * remove their listeners or timers. So a page's own scripts, inline ones included, are served as one function that
 * takes `document`, `window`, `setInterval` and so on as parameters. js/layout/view-scope.js passes stand-ins that
 * remember what the page started, and clean it up when the page is left. The scripts themselves stay as they are, and
 * without the flag every page is served exactly as written.
 *
 * Shared scripts (common.js, /vendor/, and modules that export something) stay normal scripts and load once.
 */
internal object PageViews {
    /** Set by common.js while the flag is on for the signed-in user's team. */
    const val COOKIE = "os_soft_nav"

    /** What a page's scripts get their own version of. Must match `env` in js/layout/view-scope.js. */
    private const val SCOPED_NAMES = "document, window, self, globalThis, location, history, navigator, Obsidianscout, " +
        "addEventListener, removeEventListener, setTimeout, clearTimeout, setInterval, clearInterval, " +
        "requestAnimationFrame, cancelAnimationFrame, requestIdleCallback, cancelIdleCallback, " +
        "MutationObserver, ResizeObserver, IntersectionObserver, WebSocket, EventSource, BroadcastChannel"

    private val SCRIPT = Regex("""<script\b([^>]*)>(.*?)</script\s*>""", setOf(RegexOption.DOT_MATCHES_ALL, RegexOption.IGNORE_CASE))
    private val SRC = Regex("""\bsrc\s*=\s*["']([^"'?]+)[^"']*["']""", RegexOption.IGNORE_CASE)
    private val TYPE = Regex("""\btype\s*=\s*["']([^"']*)["']""", RegexOption.IGNORE_CASE)
    private val DEFER = Regex("""\bdefer\b""", RegexOption.IGNORE_CASE)
    private val BODY = Regex("""<body\b""", RegexOption.IGNORE_CASE)
    private val EXPORT = Regex("""^export\b""", RegexOption.MULTILINE)
    private val IMPORT = Regex("""^[ \t]*import\b(?!\s*\()[^;'"]*['"]([^'"]+)['"][ \t]*;?""", RegexOption.MULTILINE)
    private val RELATIVE_DYNAMIC_IMPORT = Regex("""\bimport\(\s*(['"])(\.{1,2}/[^'"]+)\1\s*\)""")
    private val SHELL_SCRIPTS = setOf("/js/common.js", "/js/boot-theme.js")

    /** [html] loads [classic] and [modules] (as /views/ files) instead of the page's own scripts. */
    class View(val html: String, val classic: String, val modules: List<String>)

    private class Source(val path: String, val code: String)

    /** Only pages with the shared sidebar can be swapped; sign-in, public, shared and error pages can't. */
    fun isView(html: String): Boolean = html.contains("""<aside class="sidebar">""") && BODY.containsMatchIn(html)

    /** [read] returns the text of a site path, or null when there is no such file. */
    fun convert(name: String, html: String, read: (String) -> String?): View? {
        if (!isView(html)) return null
        val early = mutableListOf<Source>()
        val deferred = mutableListOf<Source>()
        val modules = mutableListOf<Source>()
        val stripped = SCRIPT.replace(html) { match ->
            val attributes = match.groupValues[1]
            val src = SRC.find(attributes)?.groupValues?.get(1)
            val type = TYPE.find(attributes)?.groupValues?.get(1)?.lowercase().orEmpty()
            val isModule = type == "module"
            if (!isModule && type !in setOf("", "text/javascript", "application/javascript")) return@replace match.value
            if (src != null && (src in SHELL_SCRIPTS || !src.startsWith("/js/"))) return@replace match.value
            val code = if (src == null) match.groupValues[2] else read(src) ?: return@replace match.value
            if (isModule && EXPORT.containsMatchIn(code)) return@replace match.value
            val source = Source(src ?: "/$name", code.removePrefix("\uFEFF"))
            when {
                isModule -> modules += source
                src != null && DEFER.containsMatchIn(attributes) -> deferred += source
                else -> early += source
            }
            // A guard against native form submits has to be there before any script file has loaded, so it stays too.
            if (src == null && match.groupValues[2].length < 400 && "preventDefault" in match.groupValues[2]) match.value else ""
        }
        val end = stripped.lastIndexOf("</body>")
        if (end < 0) return null
        val page = stripped.substring(0, end) +
            """<script src="/js/layout/view-parts.js"></script><script defer src="/views/$name.js"></script>""" +
            """<script type="module" src="/js/layout/router.js"></script>""" + stripped.substring(end)
        return View(
            html = BODY.replaceFirst(page, """<body data-soft-view="$name""""),
            classic = classicBundle(name, early + deferred, modules.size),
            modules = modules.map(::moduleBundle)
        )
    }

    private fun classicBundle(name: String, sources: List<Source>, moduleCount: Int): String = buildString {
        append("(window.__obsidianViews = window.__obsidianViews || {})[\"").append(name).append("\"] = { modules: ")
            .append(moduleCount).append(", run(__env) {\nconst { ").append(SCOPED_NAMES).append(" } = __env;\n(function () {\n")
        for (source in sources) append("/* ").append(source.path).append(" */\n").append(absoluteImports(source)).append("\n;\n")
        append("}).call(window);\n} };\n")
    }

    /** Static imports have to stay at the top level; everything after them goes into the function. */
    private fun moduleBundle(source: Source): String = buildString {
        for (match in IMPORT.findAll(source.code)) {
            val specifier = match.groups[1]!!
            val offset = specifier.range.first - match.range.first
            append(match.value.substring(0, offset).trimStart()).append(resolve(source.path, specifier.value))
                .append(match.value.substring(offset + specifier.value.length)).append('\n')
        }
        append("export default async function (__env) {\nconst { ").append(SCOPED_NAMES).append(" } = __env;\nawait (async () => {\n")
        append("/* ").append(source.path).append(" */\n").append(IMPORT.replace(absoluteImports(source), "")).append("\n})();\n}\n")
    }

    private fun absoluteImports(source: Source) = RELATIVE_DYNAMIC_IMPORT.replace(source.code) { match ->
        "import(${match.groupValues[1]}${resolve(source.path, match.groupValues[2])}${match.groupValues[1]})"
    }

    private fun resolve(base: String, target: String) =
        if (target.startsWith(".")) URI(base).resolve(target).toString() else target

    // ---- Serving ----------------------------------------------------------------------------------------------------

    private val views = ConcurrentHashMap<String, View>()
    private val moduleMaps = ConcurrentHashMap<String, Set<String>>()

    fun view(name: String): View? {
        // Under `gradlew run` and with an editable static/ folder, files change in place.
        val keep = StaticAssets.immutablePerVersion && !java.io.File("static").isDirectory
        if (keep) views[name]?.let { return it }
        val html = StaticAssets.text("/$name.html") ?: return null
        return convert(name, html, StaticAssets::text)?.also { if (keep) views[name] = it }
    }

    /**
     * Every module any view loads. The import map can't grow once the document is open, and a module missing from it
     * would load a second time under its plain URL.
     */
    fun modulesOf(names: Collection<String>, version: String): Set<String> = moduleMaps.getOrPut(version) {
        val html = names.mapNotNull { StaticAssets.text("/$it.html") }.filter(::isView).joinToString("\n")
        StaticAssets.moduleGraph(html + """<script type="module" src="/js/layout/router.js"></script>""")
    }

    private val FILE = Regex("""([a-z0-9-]+)(?:\.m(\d))?\.js""")

    /** The script behind /views/[file]: `name.js`, or `name.m0.js` for the page's first module. */
    fun script(file: String): String? {
        val match = FILE.matchEntire(file) ?: return null
        val view = view(match.groupValues[1]) ?: return null
        val index = match.groupValues[2]
        return if (index.isEmpty()) view.classic else view.modules.getOrNull(index.toInt())
    }
}
