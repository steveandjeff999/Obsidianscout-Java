/**
 * Keyboard rules for the custom dropdown, kept free of the DOM so they can be tested with node.
 * Items are `{ text, disabled }` in display order; an index of -1 means "nothing to move to".
 */
import { describeMatchText, searchMatches, textHasWords } from '../utilities/match-search.js';

/** Next enabled item from `from` in direction `dir` (1 or -1). Stays put at the ends. */
export function stepIndex(items, from, dir) {
    for (let i = from + dir; i >= 0 && i < items.length; i += dir) {
        if (!items[i].disabled) return i;
    }
    return from >= 0 && from < items.length && !items[from].disabled ? from : -1;
}

export function firstIndex(items) {
    return items.findIndex((item) => !item.disabled);
}

export function lastIndex(items) {
    return stepIndex(items, items.length, -1);
}

/** Moves by a page, landing on the furthest enabled item within `size` steps. */
export function pageIndex(items, from, dir, size = 8) {
    let at = from;
    for (let n = 0; n < size; n++) at = stepIndex(items, at, dir);
    return at;
}

/**
 * Item matching typed text, searching forward from the current one and wrapping round.
 * One repeated letter steps through the items that start with it, as a native select does.
 */
export function typeaheadIndex(items, query, from) {
    const q = query.toLocaleLowerCase();
    if (!q) return -1;
    const repeated = q.length > 1 && [...q].every((ch) => ch === q[0]);
    const needle = repeated ? q[0] : q;
    const start = needle.length === 1 ? from + 1 : Math.max(from, 0);
    for (let n = 0; n < items.length; n++) {
        const i = (start + n) % items.length;
        if (!items[i].disabled && items[i].text.trim().toLocaleLowerCase().startsWith(needle)) return i;
    }
    return -1;
}

/**
 * Items containing every word of the query, in any order. A list of matches is searched by match instead, so
 * "match 6" finds QM 6 and not every option with a 6 in its date. `search` is the full text of a shortened option.
 */
export function filterItems(items, query) {
    const words = query.toLocaleLowerCase().split(/\s+/).filter(Boolean);
    if (!words.length) return items;
    const text = (item) => item.search || item.text;
    if (items.filter((item) => describeMatchText(text(item))).length * 2 > items.length) {
        return searchMatches(items, query, { describe: (item) => describeMatchText(text(item)), text, ranked: true });
    }
    return items.filter((item) => textHasWords(text(item), words));
}
