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

// Outgoing email (password reset links) through SMTP — Gmail by default.
// SMTP_APP_PASSWORD is a Google App Password, never the account password.
// Gmail only sends as the signed-in account (or a verified alias), so the
// sender defaults to SMTP_USER.
const DEFAULT_SMTP_HOST = 'smtp.gmail.com';
const DEFAULT_SMTP_PORT = 465;

function parseSmtpPort(value) {
    const port = parseInt(value, 10);
    return Number.isInteger(port) && port > 0 && port < 65536 ? port : DEFAULT_SMTP_PORT;
}

// Implicit TLS on 465; STARTTLS (secure=false) on 587. An explicit
// SMTP_SECURE=true/false wins; anything else falls back to the port's default.
function parseSmtpSecure(value, port) {
    const v = String(value || '').trim().toLowerCase();
    if (v === 'true' || v === '1') return true;
    if (v === 'false' || v === '0') return false;
    return port === 465;
}

function resolveSmtpConfig(e = process.env) {
    const port = parseSmtpPort(e.SMTP_PORT);
    const user = (e.SMTP_USER || '').trim();
    return {
        host: (e.SMTP_HOST || '').trim() || DEFAULT_SMTP_HOST,
        port,
        secure: parseSmtpSecure(e.SMTP_SECURE, port),
        user,
        // Google shows App Passwords as "abcd efgh ijkl mnop"; spaces aren't part of it.
        pass: (e.SMTP_APP_PASSWORD || '').replace(/\s+/g, ''),
        from: (e.FROM_EMAIL || '').trim() || (user ? `Task Flow <${user}>` : ''),
    };
}

// Cloudflare Turnstile (human verification on sign-in and sign-up). Enforced
// only when BOTH keys are set, so deploying the code before configuring the
// keys never locks anyone out. The site key is public; the secret is not.
function resolveTurnstileConfig(e = process.env) {
    const siteKey = (e.TURNSTILE_SITE_KEY || '').trim();
    const secretKey = (e.TURNSTILE_SECRET_KEY || '').trim();
    return { siteKey, secretKey, enabled: Boolean(siteKey && secretKey) };
}

// Apple's .p8 key is often pasted into env UIs with literal backslash-n
// sequences instead of real line breaks.
const pemFromEnv = value => (value || '').replace(/\\n/g, '\n').trim();

// "Continue with Google" / "Continue with Apple". Each provider is enabled
// only when all of its settings are present. Redirect URIs are always built
// from APP_URL (never the request's Host header).
function resolveOAuthConfig(e = process.env, appUrl = resolveAppUrl(e)) {
    const google = {
        clientId: (e.GOOGLE_CLIENT_ID || '').trim(),
        clientSecret: (e.GOOGLE_CLIENT_SECRET || '').trim(),
        redirectUri: `${appUrl}/api/auth/google/callback`,
    };
    const apple = {
        clientId: (e.APPLE_CLIENT_ID || '').trim(),      // the Services ID, e.g. com.example.workbase.web
        teamId: (e.APPLE_TEAM_ID || '').trim(),
        keyId: (e.APPLE_KEY_ID || '').trim(),
        privateKey: pemFromEnv(e.APPLE_PRIVATE_KEY),
        redirectUri: `${appUrl}/api/auth/apple/callback`,
    };
    return {
        google: { ...google, enabled: Boolean(google.clientId && google.clientSecret) },
        apple: { ...apple, enabled: Boolean(apple.clientId && apple.teamId && apple.keyId && apple.privateKey) },
    };
}

module.exports = {
    NODE_ENV,
    IS_PRODUCTION,
    PORT,
    APP_URL: resolveAppUrl(),
    resolveAppUrl,
    // Server-side only: never sent to the browser or written to logs.
    SMTP: resolveSmtpConfig(),
    resolveSmtpConfig,
    TURNSTILE: resolveTurnstileConfig(),
    resolveTurnstileConfig,
    OAUTH: resolveOAuthConfig(),
    resolveOAuthConfig,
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
