import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const staticDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../main/resources/static");
const load = (file) => import(pathToFileURL(path.join(staticDir, file)).href);
const { searchMatches, describeMatch, parseMatchLabel } = await load("js/utilities/match-search.js");
const { filterItems } = await load("js/components/select-keys.js");

const match = (compLevel, setNumber, matchNumber, label, redTeams = [], blueTeams = []) => ({
    matchKey: `2026demo_${compLevel}${compLevel === "qm" ? "" : `${setNumber}m`}${matchNumber}`,
    eventKey: "2026demo", compLevel, setNumber, matchNumber, label,
    redTeams: redTeams.map((n) => `frc${n}`), blueTeams: blueTeams.map((n) => `frc${n}`)
});
const matches = [
    match("practice", 1, 6, "Practice 6"),
    ...Array.from({ length: 70 }, (_, i) => match("qm", 1, i + 1, `QM ${i + 1}`,
        i + 1 === 6 ? [254, 111, 148] : [1678, 971, 604], i + 1 === 12 ? [254, 6, 118] : [27, 33, 2056])),
    ...Array.from({ length: 13 }, (_, i) => match("sf", i + 1, 1, `SF ${i + 1}-1`)),
    match("f", 1, 1, "F 1-1"), match("f", 1, 2, "F 1-2")
];
const find = (query, options) => searchMatches(matches, query, options).map((m) => m.label);

test("match 6 finds every match 6 and nothing else", () => {
    const expected = ["QM 6", "SF 6-1", "Practice 6"];
    for (const query of ["match 6", "Match 6s", "matc 6", "mtach 6", "match6", "match #6", "m6", "matches 6", "match number 6"]) {
        assert.deepEqual(find(query, { ranked: true }), expected, query);
    }
    assert.deepEqual(find("6", { ranked: true, teams: false }), expected);
});

test("a year or event key never matches by itself", () => {
    assert.deepEqual(find("2026"), []);
    assert.deepEqual(find("match 2026"), []);
    assert.deepEqual(find("2026demo_qm6"), ["QM 6"]);
});

test("levels work in short, long and half-typed form", () => {
    for (const query of ["q6", "qm 6", "qual 6", "quals 6", "qualification 6", "qualif 6"]) assert.deepEqual(find(query), ["QM 6"], query);
    for (const query of ["sf6", "sf 6-1", "semi 6", "semifinal 6 match 1", "playoff 6"]) assert.deepEqual(find(query), ["SF 6-1"], query);
    for (const query of ["f2", "final 2", "finals 1-2"]) assert.deepEqual(find(query), ["F 1-2"], query);
    assert.deepEqual(find("practice 6"), ["Practice 6"]);
    assert.deepEqual(find("finals"), ["F 1-1", "F 1-2"]);
});

test("longer numbers are offered only when no match has the number itself", () => {
    assert.deepEqual(find("qm 7"), ["QM 7"]);
    assert.deepEqual(searchMatches(matches.filter((m) => m.matchNumber > 9), "qm 7").map((m) => m.label), ["QM 70"]);
});

test("teams narrow a match, and find one when no match has that number", () => {
    assert.deepEqual(find("254 match 6"), ["QM 6"]);
    assert.deepEqual(find("match 7 254"), []);
    assert.deepEqual(find("match 254"), ["QM 6", "QM 12"]);
    assert.deepEqual(find("team 254"), ["QM 6", "QM 12"]);
    assert.deepEqual(find("254"), ["QM 6", "QM 12"]);
    assert.deepEqual(find("254", { teams: false }), []);
});

test("other words are not match searches unless there is text to search", () => {
    assert.deepEqual(find("match planning"), []);
    const rows = [
        { matchKey: "2026demo_qm6", matchNumber: 6, targetTeamNumber: 254, who: "Eli" },
        { matchKey: "2026demo_qm6", matchNumber: 6, targetTeamNumber: 111, who: "Sam" },
        { targetTeamNumber: 254, who: "Sam" }
    ];
    const describe = (r) => describeMatch(r) || { level: null, set: null, number: null, teams: [r.targetTeamNumber] };
    const rowsFor = (query) => searchMatches(rows, query, { describe, text: (r) => r.who }).map((r) => rows.indexOf(r));
    assert.deepEqual(rowsFor("eli"), [0]);
    assert.deepEqual(rowsFor("sam match 6"), [1]);
    assert.deepEqual(rowsFor("254"), [0, 2]);
    assert.deepEqual(rowsFor("match 6"), [0, 1]);
});

test("match dropdowns ignore the 6 in dates, and other lists still search their text", () => {
    const items = ["Select match", ...matches.map((m) => `${m.label} Mar 6, 2026 6:16 PM | R: 1, 2, 3 | B: 4, 5, 9`)].map((text) => ({ text }));
    assert.deepEqual(filterItems(items, "match 6").map((i) => i.text.split(" Mar")[0]), ["QM 6", "SF 6-1", "Practice 6"]);
    assert.equal(filterItems(items, "mar 6").length, matches.length);
    const teams = [{ text: "1678 Citrus Circuits" }, { text: "2016 Mighty Monkeys" }];
    assert.deepEqual(filterItems(teams, "16"), [teams[0]]);
});

test("labels are only read as matches when they are one", () => {
    assert.deepEqual(parseMatchLabel("✓ SF 6-1"), { level: "sf", set: 6, number: 1, teams: [] });
    for (const text of ["1678 Citrus Circuits", "Select match", "Demo Regional (2026demo)", "Level 3"]) assert.equal(parseMatchLabel(text), null, text);
});
