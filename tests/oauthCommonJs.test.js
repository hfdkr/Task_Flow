// Regression test for ERR_REQUIRE_ESM in production: jose is ESM-only, and on
// Node runtimes without require() of ES modules a static require('jose')
// crashed every API route. This runs the app in a child Node process with that
// feature switched off (as on those runtimes) and checks that the app loads and
// that both providers' jose-backed steps work through the dynamic import:
// Apple client-secret signing, JWKS loading and ID-token verification.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('child_process');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const NO_REQUIRE_ESM = '--no-experimental-require-module';

const CHILD_SCRIPT = `
require(${JSON.stringify(path.join(__dirname, 'isolateEnv.js'))});
const crypto = require('crypto');
const appleKey = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
Object.assign(process.env, {
    APP_URL: 'https://wb.example.com',
    GOOGLE_CLIENT_ID: 'cjs-client.apps.googleusercontent.com',
    GOOGLE_CLIENT_SECRET: 'cjs-test-secret',
    APPLE_CLIENT_ID: 'com.example.cjs.web',
    APPLE_TEAM_ID: 'TEAM123456',
    APPLE_KEY_ID: 'KEY1234567',
    APPLE_PRIVATE_KEY: appleKey.privateKey.export({ type: 'pkcs8', format: 'pem' }),
});
// The whole app must load: every API route depends on this.
require(${JSON.stringify(path.join(ROOT, 'src', 'app.js'))})();
const oauth = require(${JSON.stringify(path.join(ROOT, 'src', 'services', 'oauth.js'))});

const ISSUERS = { google: 'https://accounts.google.com', apple: 'https://appleid.apple.com' };
const providerKey = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = { ...providerKey.publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'RS256', use: 'sig' };
const reply = body => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });

(async () => {
    const { SignJWT, jwtVerify } = await import('jose');
    const results = {};
    for (const provider of ['google', 'apple']) {
        const now = Math.floor(Date.now() / 1000);
        const idToken = await new SignJWT({
            iss: ISSUERS[provider], aud: process.env[provider.toUpperCase() + '_CLIENT_ID'],
            sub: provider + '-sub', email: provider + '@example.com', email_verified: true,
            nonce: 'nonce-' + provider, iat: now, exp: now + 300,
        }).setProtectedHeader({ alg: 'RS256', kid: 'k1' }).sign(providerKey.privateKey);
        let clientSecretIssuer = null;
        const fetchImpl = async (url, init) => {
            if (String(url).includes('keys') || String(url).includes('certs')) return reply({ keys: [jwk] });
            const secret = new URLSearchParams(init.body).get('client_secret');
            if (provider === 'apple') {
                // The client secret must be a valid ES256 JWT signed with the .p8 key.
                const { payload } = await jwtVerify(secret, appleKey.publicKey, { audience: 'https://appleid.apple.com', issuer: 'TEAM123456' });
                clientSecretIssuer = payload.iss;
            }
            return reply({ id_token: idToken });
        };
        const identity = await oauth.completeAuthorization(provider, { code: 'code', codeVerifier: provider === 'google' ? 'v' : null, nonce: 'nonce-' + provider }, fetchImpl);
        let wrongNonce = null;
        try { await oauth.completeAuthorization(provider, { code: 'code', nonce: 'other' }, fetchImpl); }
        catch (err) { wrongNonce = err.code; }
        results[provider] = { sub: identity.sub, email: identity.email, clientSecretIssuer, wrongNonce };
    }
    process.stdout.write(JSON.stringify(results));
})().catch(err => { process.stderr.write(String(err && err.stack || err)); process.exit(1); });
`;

function runWithoutRequireEsm() {
    // Older Node versions don't know the flag, but they can't require() ESM anyway.
    const flags = process.allowedNodeEnvironmentFlags.has(NO_REQUIRE_ESM) ? [NO_REQUIRE_ESM] : [];
    const output = execFileSync(process.execPath, [...flags, '-e', CHILD_SCRIPT], {
        cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 60000,
    });
    return JSON.parse(output.trim().split('\n').pop());
}

test('app loads and OAuth works when Node cannot require() ES modules (ERR_REQUIRE_ESM regression)', () => {
    const results = runWithoutRequireEsm();
    assert.deepEqual(results.google, { sub: 'google-sub', email: 'google@example.com', clientSecretIssuer: null, wrongNonce: 'failed' });
    assert.deepEqual(results.apple, { sub: 'apple-sub', email: 'apple@example.com', clientSecretIssuer: 'TEAM123456', wrongNonce: 'failed' });
});
