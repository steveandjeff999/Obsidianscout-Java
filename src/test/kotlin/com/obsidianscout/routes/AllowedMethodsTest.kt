package com.obsidianscout.routes

import io.ktor.http.HttpMethod
import io.ktor.server.engine.applicationEnvironment
import io.ktor.server.routing.RootRouteSelector
import io.ktor.server.routing.RoutingNode
import io.ktor.server.routing.delete
import io.ktor.server.routing.get
import io.ktor.server.routing.post
import io.ktor.server.routing.put
import io.ktor.server.routing.route
import kotlin.test.Test
import kotlin.test.assertEquals

class AllowedMethodsTest {
    private val api: RoutingNode = run {
        val root = RoutingNode(null, RootRouteSelector(""), false, applicationEnvironment())
        root.route("/api") {
            route("/scouting") {
                get { }
                post { }
                put("/{id}") { }
                delete("/{id}") { }
            }
            get("/files/{...}") { }
            route("{...}") { handle { } }
        }
        root.children.single()
    }

    @Test
    fun listsTheMethodsAKnownPathAnswers() {
        assertEquals(setOf(HttpMethod.Get, HttpMethod.Post), allowedMethods(api, listOf("scouting")))
        assertEquals(setOf(HttpMethod.Put, HttpMethod.Delete), allowedMethods(api, listOf("scouting", "abc")))
        assertEquals(setOf(HttpMethod.Get), allowedMethods(api, listOf("files", "a", "b")))
    }

    @Test
    fun unknownPathsHaveNoneAndTheCatchAllDoesNotCount() {
        assertEquals(emptySet(), allowedMethods(api, listOf("nope")))
        assertEquals(emptySet(), allowedMethods(api, listOf("scouting", "abc", "extra")))
    }
}
