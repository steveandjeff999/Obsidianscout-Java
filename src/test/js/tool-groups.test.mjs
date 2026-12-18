import test from "node:test";
import assert from "node:assert/strict";
import { TOOLS } from "../../main/resources/static/js/ai/assistant/tools.js";
import { groupedDeclarations, unfoldToolCall, TOOL_GROUPS, MAX_TOOL_DECLARATIONS } from "../../main/resources/static/js/ai/assistant/tool-groups.js";

test("every tool fits within the declaration limit and stays reachable", () => {
    const all = Object.keys(TOOLS);
    const decls = groupedDeclarations(all, 1000);
    assert.ok(decls.length <= MAX_TOOL_DECLARATIONS, `got ${decls.length}`);
    const reachable = new Set();
    decls.forEach((d) => {
        if (TOOL_GROUPS[d.name]) d.parameters.properties.action.enum.forEach((a) => reachable.add(a));
        else reachable.add(d.name);
    });
    assert.deepEqual(all.filter((n) => !reachable.has(n)), []);
    assert.equal(new Set(decls.map((d) => d.name)).size, decls.length);
});

test("group members all exist as tools", () => {
    Object.values(TOOL_GROUPS).forEach(([, members]) => members.forEach((m) => assert.ok(TOOLS[m], m)));
});

test("unfoldToolCall maps group calls to real tools and rejects bad actions", () => {
    assert.deepEqual(unfoldToolCall("ui_action", { action: "ui_click", ref: "3" }), { name: "ui_click", args: { ref: "3" }, error: null });
    assert.ok(unfoldToolCall("ui_action", { action: "nope" }).error);
    assert.equal(unfoldToolCall("team_overview", { team: 1 }).name, "team_overview");
});

test("a lone allowed member of a group stays a standalone declaration", () => {
    const decls = groupedDeclarations(["ui_click", "team_overview"]);
    assert.deepEqual(decls.map((d) => d.name), ["ui_click", "team_overview"]);
});
