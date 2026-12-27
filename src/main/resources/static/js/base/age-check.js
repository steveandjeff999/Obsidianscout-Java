/**
 * Age check for signing up and accepting the terms. The server checks the birth date and doesn't keep it, and nothing
 * here stores it either. When it is refused, only the time the block ends is kept in this browser, so entering another
 * date straight away doesn't get around it.
 */

export const BLOCK_MS = 24 * 60 * 60 * 1000;
const PREFIX = "obsidianscout:age_blocked_until:";

/** Whether an earlier answer still blocks [scope]: "signup", or the id of the account accepting the terms. */
export function isAgeBlocked(scope, now = Date.now(), storage = globalThis.localStorage) {
    try {
        const until = Number(storage.getItem(PREFIX + scope));
        // A time further away than a block lasts means the clock was changed; don't lock anyone out for longer.
        return until > now && until <= now + BLOCK_MS;
    } catch (e) {
        return false;
    }
}

/** Lifts the block, once the server has accepted a reactivation code. */
export function clearAgeBlock(scope, storage = globalThis.localStorage) {
    try {
        storage.removeItem(PREFIX + scope);
    } catch (e) { /* nothing was remembered */ }
}

/**
 * Checks a birth date (yyyy-mm-dd) with [ask], which sends it to the server and gives back whether it passed. True when
 * the person may continue; otherwise the block is remembered. Throws, without a block, when [ask] does.
 */
export async function passesAgeCheck(scope, birthDate, ask, now = Date.now(), storage = globalThis.localStorage) {
    if (isAgeBlocked(scope, now, storage)) return false;
    if (await ask(birthDate)) return true;
    try {
        storage.setItem(PREFIX + scope, String(now + BLOCK_MS));
    } catch (e) { /* private mode: this attempt is still refused */ }
    return false;
}
