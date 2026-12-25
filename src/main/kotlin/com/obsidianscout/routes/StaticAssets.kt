package com.obsidianscout.routes

import java.io.File
import java.net.URI
import java.util.concurrent.ConcurrentHashMap

/**
 * Cuts the round trips a page needs before it can show anything, which is what hurts on a slow network:
 * - [bundledStylesheet]: app.css with its ~35 `@import`s inlined, one request instead of a chain.
 * - [injectModuleHints]: an import map and preload links, so the browser fetches every module at once (it otherwise
 *   discovers them one import level at a time) under versioned URLs it can keep until the next release.
 * - [etag]: lets an unchanged file cost a 304 instead of a full download.
 */
internal object StaticAssets {
    /**
     * Whether files only change together with the app version. False under `gradlew run` (resources served from a
     * plain directory), where files are edited in place and must not be kept or bundled.
     */
    val immutablePerVersion: Boolean by lazy {
        File("static").isDirectory ||
            Thread.currentThread().contextClassLoader.getResource("static/index.html")?.protocol.let { it != null && it != "file" }
    }

    private class Source(val stamp: Long, val read: () -> ByteArray)
    private class Stamped<T>(val stamp: Long, val value: T)

    private val etags = ConcurrentHashMap<String, Stamped<String>>()
    private val importsOf = ConcurrentHashMap<String, Stamped<List<String>>>()

    @Volatile
    private var stylesheet: Stamped<ByteArray>? = null

    // Plain site paths only: no percent-encoding, backslashes or drive letters, so nothing can point outside static/.
    private val SAFE_PATH = Regex("""(/[A-Za-z0-9_][A-Za-z0-9._-]*)+""")

    /** The file behind a site path, looked up the same way the static routes do: static/ folder first, else classpath. */
    private fun source(path: String): Source? {
        if (!SAFE_PATH.matches(path)) return null
        if (File("static").isDirectory) {
            val file = File("static$path")
            return if (file.isFile) Source(file.lastModified()) { file.readBytes() } else null
        }
        val url = Thread.currentThread().contextClassLoader.getResource("static$path") ?: return null
        if (url.protocol == "file") {
            val file = File(url.toURI())
            return if (file.isFile) Source(file.lastModified()) { file.readBytes() } else null
        }
        return Source(0L) { url.readBytes() }
    }

    internal fun text(path: String): String? = source(path)?.read()?.toString(Charsets.UTF_8)

    /** Weak, because the same tag covers the gzipped and the plain response. */
    private fun etagOf(bytes: ByteArray): String {
        val crc = java.util.zip.CRC32().apply { update(bytes) }
        return "W/\"${bytes.size.toString(16)}-${java.lang.Long.toHexString(crc.value)}\""
    }

    /** Validator for the static file at [path], or null when there is no such file (or it is served another way). */
    fun etag(path: String): String? {
        if (path.endsWith(".html") || path == "/sw.js") return null
        if (path == STYLESHEET && immutablePerVersion) return bundledStylesheet()?.let(::etagOf)
        val source = source(path) ?: return null
        etags[path]?.takeIf { it.stamp == source.stamp }?.let { return it.value }
        return etagOf(source.read()).also { etags[path] = Stamped(source.stamp, it) }
    }

    fun matches(ifNoneMatch: String?, etag: String): Boolean =
        ifNoneMatch != null && ifNoneMatch.split(',').any {
            it.trim() == "*" || it.trim().removePrefix("W/") == etag.removePrefix("W/")
        }

    // ---- Stylesheet -------------------------------------------------------------------------------------------------

    const val STYLESHEET = "/css/app.css"
    private val CSS_IMPORT = Regex("""@import\s+url\(\s*['"]?([^'")]+)['"]?\s*\)\s*;""")
    // Quoted form first: a quoted data: URL may itself contain "url(...)" or brackets.
    private val CSS_URL = Regex("""url\(\s*(?:"([^"]*)"|'([^']*)'|([^'")\s]+))\s*\)""")

    fun bundledStylesheet(): ByteArray? {
        val stamp = if (File("static").isDirectory) {
            File("static/css").walkTopDown().filter { it.isFile }.maxOfOrNull { it.lastModified() } ?: 0L
        } else 0L
        stylesheet?.takeIf { it.stamp == stamp }?.let { return it.value }
        val css = bundleCss(STYLESHEET, ::text) ?: return null
        return css.toByteArray().also { stylesheet = Stamped(stamp, it) }
    }

    /** [path] with its local imports inlined in place, and relative url()s rewritten to work from any folder. */
    fun bundleCss(path: String, read: (String) -> String?): String? {
        val css = read(path)?.removePrefix("\uFEFF") ?: return null
        val out = StringBuilder()
        var from = 0
        for (match in CSS_IMPORT.findAll(css)) {
            out.append(absoluteUrls(css.substring(from, match.range.first), path))
            val target = match.groupValues[1]
            val inlined = if (isRelativeOrRooted(target)) bundleCss(resolve(path, target), read) else null
            // A file that can't be inlined stays an import; it only works at the top, so say so in the log.
            if (inlined == null) System.err.println("[StaticAssets] Could not inline $target from $path")
            out.append(inlined ?: match.value)
            from = match.range.last + 1
        }
        out.append(absoluteUrls(css.substring(from), path))
        return out.toString()
    }

    private fun isRelativeOrRooted(url: String) =
        !url.startsWith("//") && !url.startsWith("#") && !url.startsWith("%23") && !Regex("^[a-zA-Z][a-zA-Z0-9+.-]*:").containsMatchIn(url)

    private fun absoluteUrls(css: String, path: String) = CSS_URL.replace(css) { match ->
        val url = match.groupValues.drop(1).firstOrNull { it.isNotEmpty() }
        if (url == null || !isRelativeOrRooted(url)) match.value else "url('${resolve(path, url)}')"
    }

    private fun resolve(base: String, target: String): String = URI(base).resolve(target).toString()

    // ---- JavaScript modules -----------------------------------------------------------------------------------------

    private val STATIC_IMPORT = Regex("""^\s*(?:import|export)\b[^;'"]*?['"]((?:\.{1,2})?/[^'"]+\.js)['"]""", RegexOption.MULTILINE)
    private val MODULE_SCRIPT = Regex("""<script\b(?=[^>]*\btype=["']module["'])[^>]*\bsrc=["'](/js/[^"'?]+\.js)""", RegexOption.IGNORE_CASE)
    private val HEAD_OPEN = Regex("""<head(\s[^>]*)?>""", RegexOption.IGNORE_CASE)

    private fun importsOf(path: String): List<String> {
        val source = source(path) ?: return emptyList()
        importsOf[path]?.takeIf { it.stamp == source.stamp }?.let { return it.value }
        val imports = STATIC_IMPORT.findAll(source.read().toString(Charsets.UTF_8))
            .map { resolve(path, it.groupValues[1]) }
            .filter { source(it) != null }
            .distinct().toList()
        importsOf[path] = Stamped(source.stamp, imports)
        return imports
    }

    /** Every module [html]'s module scripts load, nearest first, the scripts themselves included. */
    fun moduleGraph(html: String): Set<String> {
        val seen = LinkedHashSet<String>()
        val pending = ArrayDeque(MODULE_SCRIPT.findAll(html).map { it.groupValues[1] }.toList())
        while (pending.isNotEmpty()) {
            val path = pending.removeFirst()
            if (seen.add(path)) pending.addAll(importsOf(path))
        }
        return seen
    }

    /**
     * The import map gives modules the same `?v=` URLs as script tags. It has to come before any module script or
     * preload. The preloads are low priority: at the default they take the bandwidth from the stylesheet, and the first
     * paint comes seconds later on a slow link. Browsers too old for import maps ignore it, and those also ignore the preload links.
     *
     * [mapped]: modules that pages opened later in the same document will load, for the map only.
     */
    fun injectModuleHints(html: String, version: String, mapped: Set<String> = emptySet()): String {
        if (version.isBlank()) return html
        val head = HEAD_OPEN.find(html) ?: return html
        val headEnd = html.indexOf("</head>", head.range.last, ignoreCase = true)
        if (headEnd < 0) return html
        val graph = moduleGraph(html)
        if (graph.isEmpty()) return html
        val query = "?v=$version" // Exactly as injectAssetVersioning writes it, or a module would load twice.
        val map = (graph + mapped).joinToString(",", """<script type="importmap">{"imports":{""", "}}</script>") { "\"$it\":\"$it$query\"" }
        val preloads = graph.joinToString("") { """<link rel="modulepreload" href="$it$query" fetchpriority="low">""" }
        return html.substring(0, head.range.last + 1) + map +
            html.substring(head.range.last + 1, headEnd) + preloads + html.substring(headEnd)
    }
}
