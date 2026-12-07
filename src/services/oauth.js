// "Continue with Google" / "Continue with Apple": the provider side of the
// OpenID Connect authorization-code flow.
//
//   buildAuthorizationUrl()  -> where to send the browser (state, nonce, PKCE)
//   completeAuthorization()  -> exchange the code server-to-server, then verify
//                               the ID token's signature (provider JWKS) and
//                               claims: iss, aud, exp/iat, nonce, email_verified.
//
// Only the verified ID token is trusted for identity; nothing the browser sends
// back (other than the one-time code) is believed. Client secrets and the Apple
// private key are used only in server-to-server calls and never logged.

const crypto = require('crypto');
const env = require('../config/env');

// jose is ESM-only. require() of an ES module only works on newer Node
// releases, and fails with ERR_REQUIRE_ESM elsewhere (as on Vercel), so it is
// loaded with a dynamic import, which works from CommonJS on every supported
// Node version. The promise is cached: the module is imported once per instance.
let josePromise;

function getJose() {
    if (!josePromise) {
        josePromise = import('jose').catch(err => {
            josePromise = undefined; // allow a retry instead of caching the failure
            throw err;
        });
    }
    return josePromise;
}
const { normalizeEmail, isValidEmail } = require('../utils/sanitize');

const HTTP_TIMEOUT_MS = 8000;
const CLOCK_TOLERANCE_SECONDS = 60;
const JWKS_CACHE_MS = 60 * 60 * 1000;
const JWKS_MIN_REFRESH_MS = 30 * 1000;
const APPLE_CLIENT_SECRET_TTL_SECONDS = 5 * 60;
const MAX_NAME_LENGTH = 100;

const PROVIDERS = Object.freeze({
    google: Object.freeze({
        name: 'Google',
        authorizeUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
        tokenUrl: 'https://oauth2.googleapis.com/token',
        jwksUrl: 'https://www.googleapis.com/oauth2/v3/certs',
        issuers: ['https://accounts.google.com', 'accounts.google.com'],
        algorithms: ['RS256'],
        scope: 'openid email profile',
        usePkce: true,
    }),
    apple: Object.freeze({
        name: 'Apple',
        authorizeUrl: 'https://appleid.apple.com/auth/authorize',
        tokenUrl: 'https://appleid.apple.com/auth/token',
        jwksUrl: 'https://appleid.apple.com/auth/keys',
        issuers: ['https://appleid.apple.com'],
        algorithms: ['RS256'],
        scope: 'name email',
        // Apple doesn't support PKCE; state + nonce + the client-secret JWT protect the flow.
        usePkce: false,
        // Required by Apple whenever name/email scopes are requested.
        responseMode: 'form_post',
    }),
});

/** Every failure a caller may see; `code` is safe to show in a URL fragment. */
class OAuthError extends Error {
    constructor(code, detail) {
        super(detail || code);
        this.name = 'OAuthError';
        this.code = code;
    }
}

const randomToken = () => crypto.randomBytes(32).toString('hex');
const base64url = buf => buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const pkceChallenge = verifier => base64url(crypto.createHash('sha256').update(verifier).digest());

function timingSafeEqualStrings(a, b) {
    if (typeof a !== 'string' || typeof b !== 'string') return false;
    const ha = crypto.createHash('sha256').update(a).digest();
    const hb = crypto.createHash('sha256').update(b).digest();
    return crypto.timingSafeEqual(ha, hb) && a.length === b.length;
}

const providerConfig = provider => env.OAUTH[provider];
const isProviderEnabled = provider => Boolean(PROVIDERS[provider] && providerConfig(provider) && providerConfig(provider).enabled);

/**
 * @param {'google'|'apple'} provider
 * @returns {{ url: string, state: string, nonce: string, codeVerifier: string|null }}
 */
function buildAuthorizationUrl(provider) {
    const def = PROVIDERS[provider];
    const cfg = providerConfig(provider);
    const state = randomToken();
    const nonce = randomToken();
    const codeVerifier = def.usePkce ? base64url(crypto.randomBytes(48)) : null;
    const params = new URLSearchParams({
        client_id: cfg.clientId,
        redirect_uri: cfg.redirectUri,
        response_type: 'code',
        scope: def.scope,
        state,
        nonce,
    });
    if (codeVerifier) {
        params.set('code_challenge', pkceChallenge(codeVerifier));
        params.set('code_challenge_method', 'S256');
    }
    if (def.responseMode) params.set('response_mode', def.responseMode);
    if (provider === 'google') params.set('prompt', 'select_account');
    return { url: `${def.authorizeUrl}?${params}`, state, nonce, codeVerifier };
}

// ─── Provider signing keys (JWKS), cached per instance ─────────────────────
const jwksCache = new Map(); // url -> { keySet, fetchedAt }

async function fetchJson(url, init, fetchImpl) {
    const res = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(HTTP_TIMEOUT_MS) });
    let body = null;
    try { body = await res.json(); } catch { /* non-JSON body */ }
    return { res, body };
}

async function loadKeySet(url, fetchImpl, { force = false } = {}) {
    const cached = jwksCache.get(url);
    const age = cached ? Date.now() - cached.fetchedAt : Infinity;
    if (cached && age < JWKS_CACHE_MS && !(force && age > JWKS_MIN_REFRESH_MS)) return cached.keySet;
    const { res, body } = await fetchJson(url, {}, fetchImpl);
    if (!res.ok || !body || !Array.isArray(body.keys)) throw new OAuthError('failed', `JWKS fetch failed: HTTP ${res.status}`);
    const { createLocalJWKSet } = await getJose();
    const keySet = createLocalJWKSet(body);
    jwksCache.set(url, { keySet, fetchedAt: Date.now() });
    return keySet;
}

/** Key lookup for jose that refetches once when the provider has rotated keys. */
function keyResolver(url, fetchImpl) {
    return async (header, token) => {
        try {
            return await (await loadKeySet(url, fetchImpl))(header, token);
        } catch (err) {
            if (!err || err.code !== 'ERR_JWKS_NO_MATCHING_KEY') throw err;
            return (await loadKeySet(url, fetchImpl, { force: true }))(header, token);
        }
    };
}

// ─── Apple client secret: an ES256 JWT signed with the .p8 key ─────────────
async function appleClientSecret(cfg) {
    const { importPKCS8, SignJWT } = await getJose();
    const key = await importPKCS8(cfg.privateKey, 'ES256');
    const now = Math.floor(Date.now() / 1000);
    return new SignJWT({})
        .setProtectedHeader({ alg: 'ES256', kid: cfg.keyId })
        .setIssuer(cfg.teamId)
        .setSubject(cfg.clientId)
        .setAudience('https://appleid.apple.com')
        .setIssuedAt(now)
        .setExpirationTime(now + APPLE_CLIENT_SECRET_TTL_SECONDS)
        .sign(key);
}

async function exchangeCode(provider, { code, codeVerifier }, fetchImpl) {
    const def = PROVIDERS[provider];
    const cfg = providerConfig(provider);
    const clientSecret = provider === 'apple' ? await appleClientSecret(cfg) : cfg.clientSecret;
    const body = new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        redirect_uri: cfg.redirectUri,
        client_id: cfg.clientId,
        client_secret: clientSecret,
    });
    if (codeVerifier) body.set('code_verifier', codeVerifier);
    const { res, body: json } = await fetchJson(def.tokenUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
        body,
    }, fetchImpl);
    if (!res.ok || !json || typeof json.id_token !== 'string') {
        // Only the provider's error code is kept (e.g. invalid_grant); never the body.
        const reason = json && typeof json.error === 'string' ? json.error.slice(0, 60) : 'no id_token';
        throw new OAuthError('failed', `${def.name} token exchange failed: HTTP ${res.status} ${reason}`);
    }
    return json.id_token;
}

const isTrue = v => v === true || v === 'true';

function cleanName(value) {
    if (typeof value !== 'string') return '';
    // eslint-disable-next-line no-control-regex
    return value.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, MAX_NAME_LENGTH);
}

/** Apple sends the user's name only on the very first authorization, as JSON in `user`. */
function appleNameFromUserField(userField) {
    if (typeof userField !== 'string' || userField.length > 2000) return '';
    try {
        const parsed = JSON.parse(userField);
        const n = parsed && parsed.name;
        if (!n || typeof n !== 'object') return '';
        return cleanName([n.firstName, n.lastName].filter(p => typeof p === 'string').join(' '));
    } catch { return ''; }
}

/**
 * Exchange the code and verify the ID token.
 * @param {'google'|'apple'} provider
 * @param {{ code: string, codeVerifier?: string|null, nonce: string, appleUser?: string }} params
 * @returns {Promise<{ provider: string, sub: string, email: string, emailVerified: boolean, isPrivateEmail: boolean, name: string }>}
 */
async function completeAuthorization(provider, { code, codeVerifier, nonce, appleUser }, fetchImpl = (...a) => fetch(...a)) {
    const def = PROVIDERS[provider];
    const cfg = providerConfig(provider);
    const idToken = await exchangeCode(provider, { code, codeVerifier }, fetchImpl);
    const { jwtVerify } = await getJose();

    let payload;
    try {
        ({ payload } = await jwtVerify(idToken, keyResolver(def.jwksUrl, fetchImpl), {
            issuer: def.issuers,
            audience: cfg.clientId,
            algorithms: def.algorithms,
            clockTolerance: CLOCK_TOLERANCE_SECONDS,
            requiredClaims: ['sub', 'iat', 'exp'],
        }));
    } catch (err) {
        throw new OAuthError('failed', `${def.name} ID token rejected: ${err && err.code ? err.code : 'invalid'}`);
    }
    if (!timingSafeEqualStrings(payload.nonce, nonce)) throw new OAuthError('failed', `${def.name} ID token nonce mismatch`);
    if (typeof payload.sub !== 'string' || !payload.sub || payload.sub.length > 255) throw new OAuthError('failed', 'ID token has no subject');

    const email = normalizeEmail(payload.email);
    return {
        provider,
        sub: payload.sub,
        email: isValidEmail(email) ? email : '',
        emailVerified: isTrue(payload.email_verified),
        isPrivateEmail: isTrue(payload.is_private_email),
        name: provider === 'google' ? cleanName(payload.name) : appleNameFromUserField(appleUser),
    };
}

module.exports = {
    PROVIDERS,
    OAuthError,
    isProviderEnabled,
    buildAuthorizationUrl,
    completeAuthorization,
    timingSafeEqualStrings,
    // exposed for tests
    _resetJwksCache: () => jwksCache.clear(),
};
