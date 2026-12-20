package com.obsidianscout.routes

import io.ktor.http.HttpMethod
import io.ktor.server.routing.HttpMethodRouteSelector
import io.ktor.server.routing.PathSegmentConstantRouteSelector
import io.ktor.server.routing.PathSegmentOptionalParameterRouteSelector
import io.ktor.server.routing.PathSegmentParameterRouteSelector
import io.ktor.server.routing.PathSegmentTailcardRouteSelector
import io.ktor.server.routing.PathSegmentWildcardRouteSelector
import io.ktor.server.routing.RoutingNode
import io.ktor.server.routing.TrailingSlashRouteSelector

/**
 * The HTTP methods some route under [node] answers for the path [segments] (relative to [node]).
 *
 * Used by the /api catch-all to tell "no such path" (404) from "path exists, wrong method" (405). Selectors that
 * don't consume a path segment (authentication, headers, ...) are walked through as if they matched.
 */
internal fun allowedMethods(node: RoutingNode, segments: List<String>): Set<HttpMethod> {
    val found = linkedSetOf<HttpMethod>()
    collect(node, segments, 0, found)
    return found
}

private fun collect(node: RoutingNode, segments: List<String>, index: Int, found: MutableSet<HttpMethod>) {
    for (child in node.children) {
        when (val selector = child.selector) {
            is PathSegmentConstantRouteSelector ->
                if (index < segments.size && segments[index] == selector.value) collect(child, segments, index + 1, found)
            is PathSegmentParameterRouteSelector -> {
                val segment = segments.getOrNull(index)
                if (segment != null &&
                    segment.startsWith(selector.prefix ?: "") && segment.endsWith(selector.suffix ?: "")
                ) collect(child, segments, index + 1, found)
            }
            is PathSegmentOptionalParameterRouteSelector -> {
                collect(child, segments, index, found)
                if (index < segments.size) collect(child, segments, index + 1, found)
            }
            is PathSegmentWildcardRouteSelector ->
                if (index < segments.size) collect(child, segments, index + 1, found)
            // A tailcard swallows the rest; one with a method below it (get("{...}")) is a real route. The /api
            // catch-all itself has no method selector, so it never counts.
            is PathSegmentTailcardRouteSelector -> collect(child, segments, segments.size, found)
            is HttpMethodRouteSelector ->
                if (index >= segments.size && (child.hasHandler() || child.children.isNotEmpty())) found += selector.method
            is TrailingSlashRouteSelector -> collect(child, segments, index, found)
            else -> collect(child, segments, index, found)
        }
    }
}
