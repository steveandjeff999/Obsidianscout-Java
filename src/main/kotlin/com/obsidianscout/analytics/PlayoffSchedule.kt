package com.obsidianscout.analytics

import com.obsidianscout.integrations.MatchCanonical
import com.obsidianscout.routes.MatchRecord

/**
 * Reads the playoff bracket out of the synced playoff matches: who the alliances are, their seeds, who has gone through,
 * and when the open matches are.
 *
 * FRC (2026 manual, 10.6): one bracket (figure 10-2), with byes for alliances that don't exist; TBA calls its matches sf1
 * to sf13. District championships with four divisions use a four-alliance bracket. Ties go to tiebreakers.
 * FTC (manual 13.7): a different bracket for 2, 4, 6 and 8 alliances (tables 13-3 to 13-6). Ties are replayed.
 * In both, the higher seed is red in round one and the figures fix the colours after that.
 */
internal object PlayoffSchedule {
    data class Alliance(val seed: Int, /** Everyone who has played for it. */ val teams: List<Int>, /** Its robots in its latest match. */ val lineup: List<Int>)
    data class Bracket(
        /** Which official bracket is played: 2, 4, 6 or 8 alliances. FRC plays the 8 one even with byes. */
        val size: Int,
        val alliances: List<Alliance>,
        /** Bracket match id to the seed that went on, for matches whose next match is already published. */
        val winners: Map<String, Int>,
        /** Bracket match id to start time, for matches without a result. */
        val times: Map<String, Long>
    )

    private val playoffLevels = setOf("qf", "sf", "f", "ef", "playoff")
    fun isPlayoff(match: MatchRecord) = MatchCanonical.normalizeCompLevel(match.compLevel) in playoffLevels

    /** FRC and FTC number the second round of a four-alliance bracket the opposite way round. */
    private val frcFour = mapOf(1 to "3", 2 to "3", 3 to "F", 4 to "5", 5 to "F")

    /** Where the winner of each match goes, by number of alliances. */
    private val winnerTo = mapOf(
        4 to mapOf(1 to "4", 2 to "4", 3 to "5", 4 to "F", 5 to "F"),
        6 to mapOf(1 to "3", 2 to "4", 3 to "7", 4 to "7", 5 to "8", 6 to "8", 7 to "F", 8 to "9", 9 to "F"),
        8 to mapOf(
            1 to "7", 2 to "7", 3 to "8", 4 to "8", 5 to "10", 6 to "9", 7 to "11", 8 to "11", 9 to "12", 10 to "12",
            11 to "F", 12 to "13", 13 to "F"
        )
    )

    private class Entry(match: MatchRecord) {
        val isFinal = MatchCanonical.normalizeCompLevel(match.compLevel) == "f"
        val id = if (isFinal) "F" else (match.setNumber ?: 1).toString()
        val set = match.setNumber ?: 1
        val number = match.matchNumber ?: 1
        val time = match.actualTime ?: match.predictedTime ?: match.scheduledTime
        val red = match.redTeams.mapNotNull(RankingProjectionService::teamNumberFromKey)
        val blue = match.blueTeams.mapNotNull(RankingProjectionService::teamNumberFromKey)
        val hasTeams = red.isNotEmpty() && blue.isNotEmpty()
        val redScore = match.redScore?.takeIf { it >= 0 }
        val blueScore = match.blueScore?.takeIf { it >= 0 }
        val played = redScore != null && blueScore != null
    }

    /** Groups robots into alliances: robots that ever played on the same side are together, so substitutes join theirs. */
    internal fun groupAlliances(sides: List<List<Int>>): List<Set<Int>> {
        val groups = mutableListOf<MutableSet<Int>>()
        for (side in sides.filter { it.isNotEmpty() }) {
            val joined = groups.filter { group -> side.any { it in group } }
            groups.removeAll(joined)
            groups += joined.flatMapTo(side.toMutableSet()) { it }
        }
        return groups
    }

    /**
     * The number of alliances in an FTC bracket, from its first three series: series 3 is a rematch of robots already
     * seen with four alliances, and brings in one new alliance with six and two with eight. Null until that is known.
     */
    internal fun ftcBracketSize(sidesBySeries: Map<Int, List<List<Int>>>): Int? {
        if ((1..3).any { series -> sidesBySeries[series].orEmpty().none { it.isNotEmpty() } }) return null
        return when (groupAlliances((1..3).flatMap { sidesBySeries.getValue(it) }).size) {
            2 -> 2
            4 -> 4
            5 -> 6
            6 -> 8
            else -> null
        }
    }

    /** The bracket, or null when the schedule isn't there yet, isn't complete enough to seed, or isn't double elimination. */
    fun read(matches: List<MatchRecord>, isFtc: Boolean, eventTeams: Int, expectedAlliances: Int = 0): Bracket? {
        val playoffs = matches.filter(::isPlayoff)
        // Quarterfinals and best-of-three semifinals belong to the older single-elimination playoffs.
        if (playoffs.any { MatchCanonical.normalizeCompLevel(it.compLevel) !in setOf("sf", "f") }) return null
        val entries = playoffs.map(::Entry).sortedWith(compareBy({ it.isFinal }, { it.set }, { it.number }))
        val known = entries.filter { it.hasTeams }
        if (known.isEmpty()) return null
        if (entries.filter { !it.isFinal }.groupBy { it.set }.values.any { set -> set.count { it.played && it.redScore != it.blueScore } > 1 }) {
            // Two alliances meeting in every match is a two-alliance event, which plays only a best-of-three final.
            if (!isFtc || groupAlliances(known.flatMap { listOf(it.red, it.blue) }).size != 2) return null
        }
        val groups = groupAlliances(known.flatMap { listOf(it.red, it.blue) })
        if (known.any { entry -> groups.any { it.containsAll(entry.red) && it.containsAll(entry.blue) } }) return null
        fun groupOf(side: List<Int>) = groups.first { side.first() in it }
        fun first(set: Int) = known.firstOrNull { !it.isFinal && it.set == set }

        val size = when {
            isFtc && groups.size == 2 && (known.size > 1 || known.first().isFinal) -> 2
            isFtc -> ftcBracketSize(known.filter { !it.isFinal }.groupBy({ it.set }, { listOf(it.red, it.blue) }).mapValues { it.value.flatten() })
                ?: if (groups.size == 4 && eventTeams in 11..20) 4 else null
            groups.size > 4 || entries.any { !it.isFinal && it.set > 5 } -> 8
            // Two matches could be the start of an eight-alliance round one, so wait for a rematch or a board that says four.
            groups.size == 4 && (first(3) != null || expectedAlliances == 4) -> 4
            else -> null
        } ?: return null

        val seeds = linkedMapOf<Int, Set<Int>>()
        fun seat(set: Int, red: Int, blue: Int) {
            val entry = first(set) ?: return
            seeds[red] = groupOf(entry.red)
            seeds[blue] = groupOf(entry.blue)
        }
        // A round one match that never appears is a bye: its seed walks into round two, on the colour that match feeds.
        fun bye(set: Int, seed: Int, next: Int, side: (Entry) -> List<Int>) {
            if (first(set) == null) first(next)?.let { seeds[seed] = groupOf(side(it)) }
        }
        when (size) {
            2 -> known.first().let { seeds[1] = groupOf(it.red); seeds[2] = groupOf(it.blue) }
            4 -> { seat(1, 1, 4); seat(2, 2, 3) }
            6 -> {
                seat(1, 4, 5); seat(2, 3, 6)
                first(3)?.let { seeds[1] = groupOf(it.red) }
                first(4)?.let { seeds[2] = groupOf(it.red) }
            }
            else -> {
                seat(1, 1, 8); seat(2, 4, 5); seat(3, 2, 7); seat(4, 3, 6)
                bye(1, 1, 7) { it.red }; bye(2, 4, 7) { it.blue }; bye(3, 2, 8) { it.red }; bye(4, 3, 8) { it.blue }
                if ((1..4).any { it !in seeds }) return null
            }
        }
        // Every alliance needs a seed of its own, or the bracket would be drawn wrongly.
        if (seeds.values.toSet().size != seeds.size || groups.any { it !in seeds.values }) return null
        val seedOf = seeds.entries.associate { (seed, group) -> group to seed }
        if (size != 2 && size != 8 && seeds.size != size) return null

        val winners = mutableMapOf<String, Int>()
        (if (size == 4 && !isFtc) frcFour else winnerTo[size])?.forEach { (set, next) ->
            val entry = first(set) ?: return@forEach
            val later = known.firstOrNull { it.id == next } ?: return@forEach
            val through = listOf(groupOf(entry.red), groupOf(entry.blue)).filter { it == groupOf(later.red) || it == groupOf(later.blue) }
            through.singleOrNull()?.let { winners[set.toString()] = seedOf.getValue(it) }
        }
        val times = entries.filter { !it.played }.mapNotNull { entry -> entry.time?.let { (if (size == 2) "F" else entry.id) to it } }
            .groupBy({ it.first }, { it.second }).mapValues { it.value.min() }
        // Matches without a time keep their bracket order, so the later one still comes first.
        val latestFirst = known.asReversed().sortedByDescending { it.time ?: 0 }
        val alliances = seeds.toSortedMap().map { (seed, group) ->
            val lineup = latestFirst.firstNotNullOf { e -> listOf(e.red, e.blue).firstOrNull { it.first() in group } }
            Alliance(seed, lineup + group.filter { it !in lineup }, lineup)
        }
        return Bracket(size, alliances, winners, times)
    }
}
