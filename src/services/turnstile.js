// Cloudflare Turnstile server-side verification
// (https://developers.cloudflare.com/turnstile/get-started/server-side-validation/).
//
// The browser widget only produces a token; this module is what actually
// decides. A request passes only if Cloudflare's siteverify API confirms the
// token, the token was issued for the expected action (and, in production,
// for this site's hostname), and it has not been used here before.
//
// The secret key is sent only to Cloudflare and never logged.

const crypto = require('crypto');
const env = require('../config/env');
const { kv } = require('../store/kvClient');
const { safeErrorMessage } = require('../utils/errors');

const SITEVERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
const VERIFY_TIMEOUT_MS = 5000;
// Turnstile tokens are valid for 300 s; remember used ones at least that long.
const USED_TOKEN_TTL_SECONDS = 5 * 60;
// Cloudflare documents a 2048-character maximum.
const MAX_TOKEN_LENGTH = 2048;

const FAILURES = Object.freeze({
    missing:     { status: 400, code: 'CAPTCHA_REQUIRED',    message: 'Please complete the human verification.' },
    invalid:     { status: 400, code: 'CAPTCHA_INVALID',     message: 'Human verification failed. Please try again.' },
    expired:     { status: 400, code: 'CAPTCHA_EXPIRED',     message: 'Human verification expired. Please complete it again.' },
    unavailable: { status: 503, code: 'CAPTCHA_UNAVAILABLE', message: 'Human verification is temporarily unavailable. Please try again shortly.' },
});

const usedTokenKey = token => `turnstile:${crypto.createHash('sha256').update(token).digest('hex')}`;

/**
 * @param {{ token: unknown, remoteIp?: string, expectedAction: string, expectedHostname?: string,
 *           secretKey?: string, fetchImpl?: typeof fetch }} params
 * @returns {Promise<{ ok: true } | { ok: false, reason: keyof FAILURES }>}
 */
async function verifyTurnstileToken({
    token, remoteIp, expectedAction, expectedHostname,
    secretKey = env.TURNSTILE.secretKey, fetchImpl = (...a) => fetch(...a),
}) {
    if (typeof token !== 'string' || token === '') return { ok: false, reason: 'missing' };
    if (token.length > MAX_TOKEN_LENGTH) return { ok: false, reason: 'invalid' };

    // Single use, enforced here too (Cloudflare also rejects duplicates).
    // NX makes the check-and-mark atomic across instances.
    const firstUse = await kv.set(usedTokenKey(token), 1, { ex: USED_TOKEN_TTL_SECONDS, nx: true });
    if (!firstUse) return { ok: false, reason: 'expired' };

    let result;
    try {
        const body = new URLSearchParams({ secret: secretKey, response: token });
        if (remoteIp) body.set('remoteip', remoteIp);
        const res = await fetchImpl(SITEVERIFY_URL, { method: 'POST', body, signal: AbortSignal.timeout(VERIFY_TIMEOUT_MS) });
        if (!res.ok) throw new Error(`siteverify HTTP ${res.status}`);
        result = await res.json();
    } catch (err) {
        console.error('[TaskFlow] Turnstile verification unavailable:', safeErrorMessage(err));
        return { ok: false, reason: 'unavailable' };
    }

    if (!result || result.success !== true) {
        const codes = Array.isArray(result && result['error-codes']) ? result['error-codes'] : [];
        // A misconfigured secret is our problem, not the visitor's.
        if (codes.includes('invalid-input-secret') || codes.includes('missing-input-secret')) {
            console.error('[TaskFlow] Turnstile rejected the secret key; check TURNSTILE_SECRET_KEY.');
            return { ok: false, reason: 'unavailable' };
        }
        return { ok: false, reason: codes.includes('timeout-or-duplicate') ? 'expired' : 'invalid' };
    }
    // A token solved for another form (or another site) doesn't count here.
    if (result.action !== expectedAction) return { ok: false, reason: 'invalid' };
    if (expectedHostname && result.hostname !== expectedHostname) return { ok: false, reason: 'invalid' };
    return { ok: true };
}

/**
 * Express middleware: requires a valid Turnstile token in `req.body.captchaToken`
 * when Turnstile is configured; does nothing otherwise.
 * @param {'login'|'register'} action
 */
function requireHuman(action) {
    return async function turnstileGuard(req, res, next) {
        if (!env.TURNSTILE.enabled) return next();
        try {
            const outcome = await verifyTurnstileToken({
                token: req.body && req.body.captchaToken,
                remoteIp: req.ip,
                expectedAction: action,
                // Cloudflare's test keys report "example.com", so the hostname
                // is only pinned in production.
                expectedHostname: env.IS_PRODUCTION ? req.hostname : undefined,
            });
            if (outcome.ok) return next();
            const failure = FAILURES[outcome.reason];
            return res.status(failure.status).json({ success: false, code: failure.code, message: failure.message });
        } catch (err) {
            console.error('[TaskFlow] Turnstile check failed:', safeErrorMessage(err));
            const failure = FAILURES.unavailable;
            return res.status(failure.status).json({ success: false, code: failure.code, message: failure.message });
        }
    };
}

module.exports = { verifyTurnstileToken, requireHuman, SITEVERIFY_URL, FAILURES };
