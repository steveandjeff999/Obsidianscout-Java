/**
 * Node tests for the playoff bracket (static/js/services/playoff-bracket.js).
 * Run: node --test src/test/js/playoff-bracket.test.mjs
 *
 * Also replays the shared cases the app's playoff_bracket.dart is checked against.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import path from "node:path";

const here = path.dirname(fileURLToPath(import.meta.url));
const bracket = createRequire(import.meta.url)(path.resolve(here, "../../main/resources/static/js/services/playoff-bracket.js"));

const alliance = (seed, score = 100 - seed * 5) => ({
    seed, score, scoreSd: 20, teams: [1, 2, 3].map((n) => ({ teamNumber: seed * 10 + n }))
});
const field = (n, score) => Array.from({ length: n }, (_, i) => alliance(i + 1, score));
const robots = (seed) => [1, 2, 3].map((n) => seed * 10 + n);
let clock = 0;
const result = (winner, loser, extra = {}) => ({
    red: robots(loser), blue: robots(winner), redScore: 40, blueScore: 90, time: ++clock, compLevel: "sf", ...extra
});
const at = (matches, id) => matches.find((m) => m.id === id);
const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-6, `${a} is not ${b}`);

test("eight alliances with the favourites winning", () => {
    const matches = bracket.resolve({ alliances: field(8) });
    assert.equal(matches.length, 14);
    const pair = (id) => [at(matches, id).a.seed, at(matches, id).b.seed];
    assert.deepEqual([1, 2, 3, 4].map(pair), [[1, 8], [4, 5], [2, 7], [3, 6]]);
    assert.deepEqual([5, 6, 7, 8].map(pair), [[8, 5], [7, 6], [1, 4], [2, 3]]);
    assert.deepEqual([9, 10, 11].map(pair), [[4, 6], [3, 5], [1, 2]]);
    assert.deepEqual([12, 13, "F"].map(pair), [[3, 4], [2, 3], [1, 2]]);
    assert.equal(at(matches, 1).projected, false);
    assert.equal(at(matches, 7).projected, true);
});

test("odds add up, and equal alliances have equal chances", () => {
    for (const n of [2, 3, 4, 5, 6, 7, 8]) {
        const odds = bracket.odds({ alliances: field(n) });
        near(odds.reduce((s, o) => s + o.title, 0), 1);
        near(odds.reduce((s, o) => s + o.final, 0), 2);
    }
    bracket.odds({ alliances: field(8, 50) }).forEach((o) => near(o.title, 1 / 8));
});

test("results and picks decide matches, whichever colour the alliance was", () => {
    const results = [result(8, 1), result(4, 5)];
    const matches = bracket.resolve({ alliances: field(8), results, picks: { 3: 7, 1: 1 } });
    assert.equal(at(matches, 1).status, "played");
    assert.equal(at(matches, 1).winner.seed, 8);
    assert.deepEqual([at(matches, 1).games[0].scoreA, at(matches, 1).games[0].scoreB], [40, 90]);
    assert.deepEqual([at(matches, 5).a.seed, at(matches, 5).b.seed, at(matches, 5).projected], [1, 5, false]);
    assert.equal(at(matches, 3).status, "picked");
    assert.equal(at(matches, 3).winner.seed, 7);
});

test("a tie is replayed, and an alliance beaten twice is out", () => {
    const tie = { ...result(1, 8), redScore: 50, blueScore: 50 };
    const results = [tie, result(1, 8), result(4, 5), result(5, 8)];
    const matches = bracket.resolve({ alliances: field(8), results });
    assert.equal(at(matches, 1).games.length, 2);
    assert.equal(at(matches, 1).winner.seed, 1);
    assert.equal(at(matches, 5).winner.seed, 5);
    const odds = bracket.odds({ alliances: field(8), results });
    assert.equal(odds.find((o) => o.seed === 8).title, 0);
});

test("four alliances, a rematch in the final, best of three", () => {
    const results = [result(1, 4), result(2, 3), result(3, 4), result(1, 2), result(2, 3), result(2, 1, { compLevel: "f" })];
    const matches = bracket.resolve({ alliances: field(4), results });
    const final = at(matches, "F");
    assert.deepEqual([final.a.seed, final.b.seed, final.status, final.games.length], [1, 2, "open", 1]);
    assert.deepEqual(final.needs, [2, 1]);
    near(bracket.odds({ alliances: field(4), results }).find((o) => o.seed === 1).title, final.chance);
    const won = bracket.resolve({ alliances: field(4), results: [...results, result(2, 1, { compLevel: "f" })] });
    assert.equal(at(won, "F").status, "played");
    assert.equal(at(won, "F").winner.seed, 2);
});

test("the FTC final needs one win from the upper side and two from the lower", () => {
    near(at(bracket.resolve({ alliances: field(4, 50), isFtc: true }), "F").chance, 0.75);
    near(at(bracket.resolve({ alliances: field(4, 50) }), "F").chance, 0.5);
});

test("a substitute robot still counts as the alliance", () => {
    const sub = { ...result(1, 8), blue: [11, 12, 9999] };
    assert.equal(at(bracket.resolve({ alliances: field(8), results: [sub] }), 1).winner.seed, 1);
});

const { cases } = JSON.parse(readFileSync(path.resolve(here, "../resources/playoff-bracket-cases.json"), "utf8"));
const rounded = (n) => n == null ? null : Math.round(n * 1e6) / 1e6;
for (const c of cases) {
    test(`shared case: ${c.name}`, () => {
        const matches = bracket.resolve(c).map((m) => ({
            id: String(m.id), a: m.a && m.a.seed, b: m.b && m.b.seed, status: m.status, winner: m.winner && m.winner.seed,
            projected: m.projected, bye: m.bye, chance: rounded(m.chance), games: m.games.map((g) => [g.scoreA, g.scoreB])
        }));
        assert.deepEqual(matches, c.expected.matches);
        assert.deepEqual(bracket.odds(c).map((o) => [o.seed, rounded(o.final), rounded(o.title)]), c.expected.odds);
    });
}
