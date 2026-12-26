/**
 * Age check for signing up and accepting the terms. The age itself is never stored or sent. When it is too low, only the
 * time the block ends is kept in this browser, so picking another age straight away doesn't get around it.
 */

export const MIN_AGE = 13;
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

/** Checks a picked age. True when the person may continue; otherwise the block is remembered. */
export function passesAgeCheck(scope, age, now = Date.now(), storage = globalThis.localStorage) {
    if (isAgeBlocked(scope, now, storage)) return false;
    if (Number.isInteger(age) && age >= MIN_AGE) return true;
    if (Number.isInteger(age)) {
        try {
            storage.setItem(PREFIX + scope, String(now + BLOCK_MS));
        } catch (e) { /* private mode: this attempt is still refused */ }
    }
    return false;
}
