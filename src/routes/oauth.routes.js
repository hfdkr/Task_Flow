// Sign in / sign up with Google or Apple, plus the public auth config the
// login page needs (Turnstile site key, which providers are enabled).
//
// Flow (one-time transaction, server-side):
//   GET  /api/auth/:provider/start      -> creates `state`, `nonce`, PKCE verifier
//        and a random browser-binding value; stores them in KV under
//        sha256(state) for 10 minutes; sets the binding in an HttpOnly cookie;
//        redirects to the provider.
//   GET  /api/auth/google/callback      (query)
//   POST /api/auth/apple/callback       (form_post)
//        -> consumes the transaction atomically (GETDEL, so it works once),
//        requires the binding cookie to match (stops login CSRF: a callback URL
//        crafted by someone else won't carry this browser's cookie), exchanges
//        the code, verifies the ID token, then signs in / links the account.
// Results go back to the app as `/#auth_error=<code>` or `/#auth_linked=<provider>`;
// codes never carry account details.

const crypto = require('crypto');
const express = require('express');
const rateLimit = require('express-rate-limit');
const env = require('../config/env');
const { kv } = require('../store/kvClient');
const { readUsers } = require('../store/jsonStore');
const { isSessionOutdated } = require('../utils/roles');
const { safeErrorMessage } = require('../utils/errors');
const { isRevokedSession } = require('../middleware/auth');
const { startSession } = require('../services/authSession');
const oauth = require('../services/oauth');
const { signInWithIdentity, linkIdentityToUser } = require('../services/oauthAccounts');

const router = express.Router();

const TRANSACTION_TTL_SECONDS = 10 * 60;
const STATE_PATTERN = /^[a-f0-9]{64}$/;
const MAX_CODE_LENGTH = 4096;
const CANCEL_ERRORS = new Set(['access_denied', 'user_cancelled_authorize']);

const sha256 = value => crypto.createHash('sha256').update(value).digest('hex');
const transactionKey = state => `oauthtx:${sha256(state)}`;
const bindingCookieName = provider => `wb_oauth_${provider}`;
const callbackPath = provider => `/api/auth/${provider}/callback`;

const oauthLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 30,
    standardHeaders: true,
    legacyHeaders: false,
    handler: (req, res) => res.redirect(303, '/#auth_error=rate_limited'),
});

// Only the provider routes are accepted as :provider.
function knownProvider(req, res, next) {
    if (!Object.prototype.hasOwnProperty.call(oauth.PROVIDERS, req.params.provider)) return res.status(404).json({ success: false, message: 'Not found' });
    next();
}

function readCookie(req, name) {
    const header = req.headers.cookie;
    if (!header) return null;
    for (const part of header.split(';')) {
        const idx = part.indexOf('=');
        if (idx > 0 && part.slice(0, idx).trim() === name) {
            try { return decodeURIComponent(part.slice(idx + 1).trim()); } catch { return null; }
        }
    }
    return null;
}

// Apple returns with a cross-site POST, which only carries SameSite=None
// cookies (those require Secure, i.e. HTTPS). Google returns with a top-level
// GET, so Lax is enough there.
function bindingCookieOptions(provider) {
    const crossSitePost = provider === 'apple' && env.IS_PRODUCTION;
    return {
        httpOnly: true,
        secure: env.IS_PRODUCTION,
        sameSite: crossSitePost ? 'none' : 'lax',
        path: callbackPath(provider),
        maxAge: TRANSACTION_TTL_SECONDS * 1000,
    };
}

const finish = (res, fragment) => res.redirect(303, fragment ? `/#${fragment}` : '/');
const fail = (res, code) => finish(res, `auth_error=${encodeURIComponent(code)}`);

/** The signed-in user for a link request, or null. */
async function currentSessionUser(req) {
    if (!req.session || !req.session.userId || isRevokedSession(req.session)) return null;
    const user = (await readUsers()).find(u => u.id === req.session.userId);
    if (!user || isSessionOutdated(req.session, user)) return null;
    return user;
}

router.get('/auth/config', (req, res) => {
    res.json({
        success: true,
        turnstileSiteKey: env.TURNSTILE.enabled ? env.TURNSTILE.siteKey : null,
        providers: { google: oauth.isProviderEnabled('google'), apple: oauth.isProviderEnabled('apple') },
    });
});

router.get('/auth/:provider/start', knownProvider, oauthLimiter, async (req, res) => {
    const { provider } = req.params;
    try {
        if (!oauth.isProviderEnabled(provider)) return fail(res, 'unavailable');

        // The binding cookie is host-only, so the flow must start on the same
        // host the provider will redirect back to (APP_URL).
        const appHost = new URL(env.APP_URL).host;
        if (env.IS_PRODUCTION && req.get('host') !== appHost) return res.redirect(303, `${env.APP_URL}${req.originalUrl}`);

        const intent = req.query.intent === 'link' ? 'link' : 'login';
        let userId = null;
        if (intent === 'link') {
            const user = await currentSessionUser(req);
            if (!user) return fail(res, 'signin_required');
            userId = user.id;
        }

        const { url, state, nonce, codeVerifier } = oauth.buildAuthorizationUrl(provider);
        const binding = crypto.randomBytes(32).toString('hex');
        await kv.set(transactionKey(state), {
            provider, intent, userId, nonce, codeVerifier, binding: sha256(binding), createdAt: Date.now(),
        }, { ex: TRANSACTION_TTL_SECONDS });
        res.cookie(bindingCookieName(provider), binding, bindingCookieOptions(provider));
        res.redirect(303, url);
    } catch (err) {
        console.error(`[TaskFlow] ${provider} sign-in could not start:`, safeErrorMessage(err));
        fail(res, 'failed');
    }
});

function callbackHandler(provider) {
    return async (req, res) => {
        const params = provider === 'apple' ? (req.body || {}) : req.query;
        const cookieName = bindingCookieName(provider);
        const binding = readCookie(req, cookieName);
        const { maxAge, ...clearOptions } = bindingCookieOptions(provider);
        res.clearCookie(cookieName, clearOptions);
        try {
            const state = typeof params.state === 'string' ? params.state : '';
            // Consume the transaction first, even on a provider error/cancel, so it can't be replayed.
            const tx = STATE_PATTERN.test(state) ? await kv.getdel(transactionKey(state)) : null;

            if (typeof params.error === 'string' && params.error) {
                return fail(res, CANCEL_ERRORS.has(params.error) ? 'cancelled' : 'failed');
            }
            if (!tx || tx.provider !== provider) return fail(res, 'expired');
            if (!binding || !oauth.timingSafeEqualStrings(sha256(binding), tx.binding)) return fail(res, 'expired');
            const code = params.code;
            if (typeof code !== 'string' || !code || code.length > MAX_CODE_LENGTH) return fail(res, 'failed');

            const identity = await oauth.completeAuthorization(provider, {
                code, codeVerifier: tx.codeVerifier, nonce: tx.nonce, appleUser: params.user,
            });

            if (tx.intent === 'link') {
                await linkIdentityToUser(tx.userId, tx.createdAt, identity);
                return finish(res, `auth_linked=${provider}`);
            }
            const { user } = await signInWithIdentity(identity);
            await startSession(req, user);
            return finish(res, '');
        } catch (err) {
            if (err instanceof oauth.OAuthError) {
                if (err.code === 'failed') console.error(`[TaskFlow] ${provider} sign-in failed:`, safeErrorMessage(err));
                return fail(res, err.code);
            }
            console.error(`[TaskFlow] ${provider} sign-in failed:`, safeErrorMessage(err));
            return fail(res, 'failed');
        }
    };
}

router.get('/auth/google/callback', oauthLimiter, callbackHandler('google'));
router.post('/auth/apple/callback', oauthLimiter, express.urlencoded({ extended: false, limit: '16kb' }), callbackHandler('apple'));

module.exports = router;
module.exports.TRANSACTION_TTL_SECONDS = TRANSACTION_TTL_SECONDS;
