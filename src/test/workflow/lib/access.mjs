/** Who may open which page, written out on purpose instead of read from the app: a change in access has to show up here. */
import fs from 'node:fs';
import path from 'node:path';
import { PROJECT_ROOT } from './browser.mjs';

const SCOUT = ['event-info', 'chat', 'scout', 'pit-scout', 'qual-scout', 'qr-scanner', 'cache-manager'];
const ANALYSIS = [
  ...SCOUT, 'events', 'all-data', 'match-data', 'qual-data', 'pit-data', 'analytics', 'compare', 'custom-analytics',
  'data-validation', 'graphs', 'teams', 'rankings', 'projected-rankings', 'qual-rankings', 'matches', 'predictor',
  'event-predictor', 'alliances', 'alliance-selection', 'playoff-bracket', 'pick-list', 'match-briefing', 'match-planning', 'backup', 'shared-links',
];

/** Pages every signed-in account can open. */
export const EVERYONE = [
  'dashboard', 'config', 'controller-settings', 'theme-editor', 'tutorials', 'docs', 'contact', 'public-data',
  'my-assignments', 'my-stats', 'assistant', 'agent-review', 'automations', 'assistant-features',
  'match-checklist', 'battery-tracker', 'match-predictions', 'prediction-leaderboard',
];

export const ROLE_PAGES = {
  scout: [...EVERYONE, ...SCOUT],
  // The three pages the admin picked for this account in the onboarding workflow.
  custom: [...EVERYONE, 'scout', 'graphs', 'teams'],
  analytics: [...EVERYONE, ...ANALYSIS],
  admin: [...EVERYONE, ...ANALYSIS, 'assignments', 'admin-settings', 'users', 'scouter-report', 'banners'],
};

export const SUPERADMIN_ONLY = [
  'cluster-management', 'feature-flags', 'storage-manager', 'error-reports', 'load-profiler', 'server-insights',
  'fcm-settings', 'migration', 'redis-status', 'blob-storage', 'default-configs',
];

/** Pages with rules of their own: they need an id or a link, forward somewhere else, are part of signing in, or show an error. */
export const SPECIAL = [
  'index', 'login', 'reset-password', 'team', 'assistant-engine', 'alliance-edit', '404', '500', '503', 'blocked', 'terms', 'privacy',
  'config-migration', 'schema-history',
];

/** Off for team roles unless an admin adds them to the role's page list. */
export const OFF_BY_DEFAULT = ['prescout', 'prescout-scout', 'prescout-pit', 'prescout-qual'];

/** Every page the server serves, read from its route table so that a new page can't be missed here. */
export function servedPages() {
  const source = fs.readFileSync(path.join(PROJECT_ROOT, 'src/main/kotlin/com/obsidianscout/routes/StaticWebRoutes.kt'), 'utf8');
  const start = source.indexOf('val pages = mapOf(');
  return [...source.slice(start, source.indexOf('get("/sw.js")', start)).matchAll(/"([\w-]+)" to "[\w-]+\.html"/g)].map((match) => match[1]);
}
