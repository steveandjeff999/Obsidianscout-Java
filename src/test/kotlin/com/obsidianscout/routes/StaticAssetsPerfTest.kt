package com.obsidianscout.routes

import com.obsidianscout.security.ContentSecurityPolicy
import java.io.File
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

class StaticAssetsPerfTest {
    private val static = File(StaticAssetsPerfTest::class.java.getResource("/static/sw.js")!!.toURI()).parentFile.canonicalFile
    private fun read(path: String) = File(static, path).takeIf { it.isFile }?.readText()

    @Test
    fun `the app stylesheet bundles into one file with every font still found`() {
        val css = assertNotNull(StaticAssets.bundleCss(StaticAssets.STYLESHEET, ::read))
        assertFalse(css.contains("@import"), "All imports should be inlined")
        val fonts = Regex("""url\('([^']+\.woff2)'\)""").findAll(css).map { it.groupValues[1] }.toList()
        assertTrue(fonts.size > 10)
        assertEquals(emptyList(), fonts.filterNot { it.startsWith("/vendor/fonts/") && File(static, it).isFile })
    }

    @Test
    fun `bundling keeps order and leaves data and fragment urls alone`() {
        val files = mapOf(
            "/css/app.css" to "@import url('./a/one.css');\n@import url(\"./two.css\");\nlast{}",
            "/css/a/one.css" to "one{b:url(../../x.png);c:url(\"data:image/svg+xml,<a f='url(#q)'/>\");d:url(#id)}",
            "/css/two.css" to "two{}"
        )
        val css = assertNotNull(StaticAssets.bundleCss("/css/app.css", files::get))
        assertEquals("one{b:url('/x.png');c:url(\"data:image/svg+xml,<a f='url(#q)'/>\");d:url(#id)}\ntwo{}\nlast{}", css)
    }

    @Test
    fun `no page waits for a stylesheet or script from another host`() {
        val external = Regex("""<(?:link[^>]*rel="stylesheet"[^>]*href|script[^>]*src)="https?://|@import url\('https?://""")
        val offenders = static.walkTopDown().onEnter { it.name != "vendor" }
            .filter { it.isFile && it.extension in setOf("html", "css") && external.containsMatchIn(it.readText()) }.map { it.name }.toList()
        assertEquals(emptyList(), offenders)
    }

    @Test
    fun `modules are mapped and preloaded under the script tag's url`() {
        val html = assertNotNull(read("dashboard.html"))
        val page = injectAssetVersioning(injectEarlyTheme(StaticAssets.injectModuleHints(html, "1.2.3")), "1.2.3")
        val graph = StaticAssets.moduleGraph(html)
        assertTrue(graph.size > 40, "Found ${graph.size} modules")
        graph.forEach {
            assertTrue(page.contains("\"$it\":\"$it?v=1.2.3\""), it)
            assertTrue(page.contains("""<link rel="modulepreload" href="$it?v=1.2.3" fetchpriority="low">"""), it)
        }
        assertTrue(page.contains("""src="/js/common.js?v=1.2.3""""))
        assertTrue(page.indexOf("importmap") < page.indexOf("modulepreload"))
        // The Content-Security-Policy only lets the import map through by its hash.
        val map = Regex("""<script type="importmap">(.*?)</script>""").find(page)!!.groupValues[1]
        assertTrue(ContentSecurityPolicy.hashSource(map) in ContentSecurityPolicy.forPage(page))
    }

    @Test
    fun `etags exist for static files only and match weakly`() {
        val etag = assertNotNull(StaticAssets.etag("/js/common.js"))
        assertTrue(StaticAssets.matches(etag, etag))
        assertTrue(StaticAssets.matches("\"x\", ${etag.removePrefix("W/")}", etag))
        assertFalse(StaticAssets.matches("\"x\"", etag))
        assertFalse(StaticAssets.matches(null, etag))
        listOf("/js/none.js", "/dashboard.html", "/sw.js", "/../app-config.json", "/js/../sw.js", "/js/%2e%2e/x", "/C:/x.js")
            .forEach { assertNull(StaticAssets.etag(it), it) }
    }
}
