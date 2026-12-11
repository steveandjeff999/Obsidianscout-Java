package com.obsidianscout.integrations

import com.obsidianscout.config.JsonSupport
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue

class OfficialRankingsServiceTest {
    private fun parse(s: String) = JsonSupport.json.parseToJsonElement(s)

    @Test
    fun `TBA rankings give rank, record and the ranking score`() {
        val r = OfficialRankingsService.parseTba(parse("""
            {"rankings":[
              {"rank":1,"team_key":"frc254","record":{"wins":9,"losses":1,"ties":0},"sort_orders":[3.4,120.0]},
              {"rank":2,"team_key":"frc1678","record":{"wins":8,"losses":2,"ties":0},"sort_orders":[3.1,140.0]}
            ],
            "sort_order_info":[{"name":"Ranking Score","precision":2},{"name":"Avg Coop","precision":0}]}
        """))
        assertEquals(2, r.size)
        assertEquals(1, r[254]!!.rank)
        assertEquals(9, r[254]!!.wins)
        assertEquals(3.1, r[1678]!!.rankingScore)
    }

    @Test
    fun `TBA ranking score is left out when the first sort order is something else`() {
        val r = OfficialRankingsService.parseTba(parse("""
            {"rankings":[{"rank":1,"team_key":"frc254","record":null,"sort_orders":[12]}],
             "sort_order_info":[{"name":"Qual Points"}]}
        """))
        assertNull(r[254]!!.rankingScore)
        assertNull(r[254]!!.wins)
    }

    @Test
    fun `FIRST rankings parse for FRC and FTC spellings`() {
        val frc = OfficialRankingsService.parseFirst(parse("""{"Rankings":[{"rank":3,"teamNumber":118,"wins":7,"losses":3,"ties":0,"sortOrder1":2.8}]}"""))
        assertEquals(3, frc[118]!!.rank)
        assertEquals(2.8, frc[118]!!.rankingScore)
        val ftc = OfficialRankingsService.parseFirst(parse("""{"rankings":[{"rank":1,"teamNumber":16091,"wins":5,"losses":0,"ties":0}]}"""))
        assertEquals(1, ftc[16091]!!.rank)
    }

    @Test
    fun `empty or unranked tables give nothing`() {
        assertTrue(OfficialRankingsService.parseTba(parse("""{"rankings":[]}""")).isEmpty())
        assertTrue(OfficialRankingsService.parseTba(parse("null")).isEmpty())
        assertTrue(OfficialRankingsService.parseFirst(parse("""{"Rankings":[{"rank":0,"teamNumber":1}]}""")).isEmpty())
    }
}
