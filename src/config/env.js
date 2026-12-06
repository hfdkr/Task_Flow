const crypto = require('crypto');

const NODE_ENV = process.env.NODE_ENV || 'development';
const IS_PRODUCTION = NODE_ENV === 'production';

function resolveSessionSecret() {
    if (process.env.SESSION_SECRET) return process.env.SESSION_SECRET;
    if (IS_PRODUCTION) {
        throw new Error(
            '[TaskFlow] SESSION_SECRET is not set. Refusing to start in production without one.\n' +
            'Generate one with: openssl rand -hex 32'
        );
    }
    console.warn('[TaskFlow] ⚠ SESSION_SECRET not set — using a random secret for this dev session only (sessions will not survive a restart).');
    return crypto.randomBytes(32).toString('hex');
}

const PORT = parseInt(process.env.PORT || '3000', 10);

// Public base URL used to build links in emails. Never derived from the
// request's Host header — an attacker could forge it and have reset links
// point at their own server ("password reset poisoning"). Order:
//   1. APP_URL (explicit, e.g. a custom domain)
//   2. on a Vercel Preview: that branch's stable URL (VERCEL_BRANCH_URL), so a
//      Preview's links open the Preview — whose database holds the token —
//      instead of Production
//   3. the Vercel production URL
//   4. localhost for local development
// The VERCEL_* values are set by Vercel itself, not by the incoming request.
function resolveAppUrl(e = process.env) {
    const vercelUrl = host => host && `https://${host}`;
    const url = e.APP_URL
        || (e.VERCEL_ENV === 'preview' && vercelUrl(e.VERCEL_BRANCH_URL))
        || vercelUrl(e.VERCEL_PROJECT_PRODUCTION_URL)
        || `http://localhost:${PORT}`;
    return url.replace(/\/+$/, '');
}

// Resend's shared test sender works without verifying a domain, but only
// delivers to the email address that owns the Resend account.
const RESEND_TEST_SENDER = 'Task Flow <onboarding@resend.dev>';

module.exports = {
    NODE_ENV,
    IS_PRODUCTION,
    PORT,
    APP_URL: resolveAppUrl(),
    resolveAppUrl,
    // Server-side only: never sent to the browser or written to logs.
    RESEND_API_KEY: (process.env.RESEND_API_KEY || '').trim(),
    RESEND_FROM_EMAIL: (process.env.RESEND_FROM_EMAIL || '').trim() || RESEND_TEST_SENDER,
    RESEND_TEST_SENDER,
    SALT_ROUNDS: parseInt(process.env.BCRYPT_ROUNDS || '12', 10),
    SESSION_SECRET: resolveSessionSecret(),
    // The workspace Owner (project leader): the account with this email sees all
    // data and is the only one who can share projects. Unset = no Owner, so no
    // project data is visible to anyone until it is configured.
    OWNER_EMAIL: (process.env.OWNER_EMAIL || '').toLowerCase().trim(),
    ADMIN_EMAIL: (process.env.ADMIN_EMAIL || '').toLowerCase().trim(),
    ADMIN_PASSWORD: process.env.ADMIN_PASSWORD || '',
    ADMIN_NAME: process.env.ADMIN_NAME || 'Admin',
};
