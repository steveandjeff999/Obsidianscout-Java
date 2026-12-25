package com.obsidianscout.routes

import kotlin.test.Test
import kotlin.test.assertContains
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

class PageViewsTest {
    private val files = mapOf(
        "/js/a.js" to "let shared = 1;\ndocument.addEventListener('DOMContentLoaded', () => import(\"./components/x.js\"));",
        "/js/b.js" to "function early() {}",
        "/js/mod.js" to "import One, {\n    two\n} from \"./lib/one.js\";\nimport '/js/lib/side.js';\nOne(two);",
        "/js/library.js" to "export function used() {}"
    )

    private fun page(scripts: String) =
        """<!doctype html><html><head><title>T</title></head><body data-page="p"><div class="app-shell"><aside class="sidebar"></aside><main></main></div>$scripts</body></html>"""

    private fun convert(scripts: String) = PageViews.convert("p", page(scripts), files::get)

    @Test
    fun `page scripts become one function and shared scripts stay`() {
        val view = assertNotNull(convert(
            """<script src="/js/boot-theme.js"></script><script type="module" src="/js/common.js"></script>
               <script defer src="/vendor/plotly.js"></script><script type="module" src="/js/library.js"></script>
               <script defer src="/js/a.js"></script><script src="/js/b.js"></script><script>inline();</script>"""
        ))
        for (kept in listOf("/js/boot-theme.js", "/js/common.js", "/vendor/plotly.js", "/js/library.js")) assertContains(view.html, "src=\"$kept\"")
        assertFalse(view.html.contains("/js/a.js") || view.html.contains("/js/b.js") || view.html.contains("inline()"))
        assertContains(view.html, """<body data-soft-view="p" data-page="p">""")
        assertContains(view.html, """<script defer src="/views/p.js"></script>""")
        // As in the browser: scripts without defer run first.
        assertTrue(view.classic.indexOf("inline();") in view.classic.indexOf("function early")..view.classic.indexOf("let shared"))
        assertContains(view.classic, "import(\"/js/components/x.js\")")
    }

    @Test
    fun `module imports stay at the top with absolute addresses`() {
        val view = assertNotNull(convert("""<script type="module" src="/js/mod.js"></script>"""))
        val module = view.modules.single()
        assertTrue(module.startsWith("import One, {\n    two\n} from \"/js/lib/one.js\";\nimport '/js/lib/side.js';\nexport default async function"), module)
        assertEquals(2, Regex("""^import\b""", RegexOption.MULTILINE).findAll(module).count())
        assertContains(view.classic, "{ modules: 1,")
    }

    @Test
    fun `the guard against native form submits stays in the page as well`() {
        val view = assertNotNull(convert("""<script>document.addEventListener("submit", function(e) { e.preventDefault(); }, true);</script>"""))
        assertContains(view.html, "e.preventDefault()")
        assertContains(view.classic, "e.preventDefault()")
    }

    @Test
    fun `pages without the sidebar are not views`() {
        assertNull(PageViews.convert("login", "<html><body><main></main></body></html>", files::get))
        assertNull(PageViews.script("login.js"))
        assertNull(PageViews.script("../secrets.js"))
        assertNull(PageViews.script("rankings.m0.js"))
    }

    @Test
    fun `every page with the sidebar can be converted`() {
        val static = java.io.File(PageViewsTest::class.java.getResource("/static/sw.js")!!.toURI()).parentFile
        val pages = static.listFiles { file -> file.extension == "html" && file.name != "base.html" && PageViews.isView(file.readText()) }!!
        assertTrue(pages.size > 60, "found ${pages.size}")
        for (file in pages) {
            val name = file.nameWithoutExtension
            val view = assertNotNull(PageViews.view(name), name)
            // What is left must be shared: a page script outside its function would run only once.
            val own = Regex("""<script[^>]*src="(/js/[^"]+)"""").findAll(view.html).map { it.groupValues[1] }
                .filter { it !in setOf("/js/common.js", "/js/boot-theme.js", "/js/layout/router.js", "/js/layout/view-parts.js", "/js/ai/ai-features.js") }
            assertEquals(emptyList(), own.toList(), name)
        }
    }

    @Test
    fun `the scope names match what the browser provides`() {
        val scope = PageViewsTest::class.java.getResource("/static/js/layout/view-scope.js")!!.readText()
        val names = Regex("""const \{ ([^}]+) \} = __env""").find(assertNotNull(convert("")).classic)!!.groupValues[1].split(", ")
        for (name in names) assertTrue(Regex("""\b${Regex.escape(name)}\b""").containsMatchIn(scope), "$name is missing from view-scope.js")
    }
}
