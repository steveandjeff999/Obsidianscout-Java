package com.obsidianscout.guest

/**
 * What a guest may read. Every page has its own list, and a path that isn't on a list the link has answers 404, so a
 * new read route stays closed to guests until it is added here on purpose.
 */
object GuestPages {
    /** Every link: what the scouting forms load. */
    val FORM_PATHS = setOf("settings", "config", "pit-config", "qual-config", "events", "teams", "matches", "field-images")

    private val PAGE_PATHS: Map<String, Set<String>> = mapOf(
        "match-data" to setOf("scouting"),
        "pit-data" to setOf("pit-scouting"),
        "qual-data" to setOf("qual-scouting"),
        "all-data" to setOf("scouting", "pit-scouting", "qual-scouting"),
        "team" to setOf("scouting", "pit-scouting", "qual-scouting"),
        "graphs" to setOf("scouting", "stats/history"),
        "analytics" to setOf("analytics"),
        "compare" to setOf("analytics/compare"),
        "custom-analytics" to setOf("custom-analytics/dataset"),
        "rankings" to emptySet(),
        "projected-rankings" to setOf("matches/projected-rankings"),
        "predictor" to setOf("matches/predict"),
        "event-predictor" to setOf("matches/predict", "matches/predict-all")
    )

    /** Pages an ANALYTICS link opens, and the ones an admin picks from for a CUSTOM link. */
    val ALL: List<String> = PAGE_PATHS.keys.toList()

    fun pathsFor(pages: Collection<String>): Set<String> = FORM_PATHS + pages.flatMap { PAGE_PATHS[it].orEmpty() }
}
