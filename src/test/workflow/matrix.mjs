/**
 * The configurations every workflow runs under. Each one gets its own server, database and browsers.
 * Between them they cover both programs, HTTP and HTTPS, both security modes, both photo stores, desktop and phone,
 * dark and light, and a language other than English.
 */
const PHONE = {
  viewport: { width: 412, height: 915 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true,
  userAgent: 'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Mobile Safari/537.36',
};

export const CONFIGURATIONS = {
  'frc-http-desktop': {
    about: 'FRC, plain HTTP, security observing, photos in the database, desktop, dark',
    program: 'FRC', language: 'en', theme: 'dark',
    context: { locale: 'en-US', timezoneId: 'America/Chicago' },
    config: { security: { mode: 'observe' } },
  },
  'frc-smooth-navigation': {
    about: 'FRC, plain HTTP, desktop, with the soft_navigation flag on for every workflow',
    program: 'FRC', language: 'en', theme: 'dark', smoothNavigation: true,
    context: { locale: 'en-US', timezoneId: 'America/Chicago' },
    config: { security: { mode: 'observe' } },
  },
  'ftc-https-enforced': {
    about: 'FTC, HTTPS with secure cookies, security enforcing, photos in blob storage, desktop, light',
    program: 'FTC', language: 'en', theme: 'light', https: true,
    context: { locale: 'en-US', timezoneId: 'America/Los_Angeles' },
    // SeaweedFS can't be downloaded in the test (no internet), so this covers the local-directory store it falls back to.
    config: { security: { mode: 'enforce', pow_difficulty_bits: 8 }, blob_storage: { enabled: true } },
  },
  'frc-phone-spanish': {
    about: 'FRC, plain HTTP, phone with touch, Spanish, service worker and offline cache on',
    program: 'FRC', language: 'es', theme: 'default', serviceWorkers: 'allow',
    context: { ...PHONE, locale: 'es-MX', timezoneId: 'America/Mexico_City' },
    config: { security: { mode: 'observe' }, database: { sqlite: { synchronous: 'NORMAL' } } },
  },
};

/** Only offered when a scratch PostgreSQL database is named; its tables are created by the server. */
if (process.env.WORKFLOW_POSTGRES_URL) {
  CONFIGURATIONS['frc-postgres'] = {
    about: 'FRC on PostgreSQL, desktop, dark',
    program: 'FRC', language: 'en', theme: 'dark',
    context: { locale: 'en-US', timezoneId: 'America/New_York' },
    config: { database_type: 'postgres', database: { type: 'postgres', url: process.env.WORKFLOW_POSTGRES_URL } },
  };
}
