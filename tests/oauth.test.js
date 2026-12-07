// Google and Apple sign-in end to end, with every provider endpoint MOCKED
// (token exchange + JWKS). ID tokens are signed with keys generated here, so
// no real credentials are involved and no network is touched.
process.env.TEST_OWNER_EMAIL = 'owner@example.com';
require('./isolateEnv');
const crypto = require('crypto');

const GOOGLE_CLIENT_ID = 'test-client.apps.googleusercontent.com';
const GOOGLE_SECRET = 'GOCSPX-test-secret-DO-NOT-LEAK';
const APPLE_CLIENT_ID = 'com.example.workbase.web';
const APPLE_TEAM_ID = 'TEAM123456';
const APPLE_KEY_ID = 'KEY1234567';
const appleSigningKey = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
const applePem = appleSigningKey.privateKey.export({ type: 'pkcs8', format: 'pem' });

process.env.APP_URL = 'https://wb.example.com';
process.env.GOOGLE_CLIENT_ID = GOOGLE_CLIENT_ID;
process.env.GOOGLE_CLIENT_SECRET = GOOGLE_SECRET;
process.env.APPLE_CLIENT_ID = APPLE_CLIENT_ID;
process.env.APPLE_TEAM_ID = APPLE_TEAM_ID;
process.env.APPLE_KEY_ID = APPLE_KEY_ID;
process.env.APPLE_PRIVATE_KEY = applePem.replace(/\n/g, '\\n'); // as pasted into an env UI

const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');
// jose is ESM-only: load it the same way src/services/oauth.js does, so these
// tests also run on Node versions without require() of ES modules.
const loadJose = () => import('jose');

// ─── Fake providers ──────────────────────────────────────────────────────────
const ENDPOINTS = {
    google: { token: 'https://oauth2.googleapis.com/token', jwks: 'https://www.googleapis.com/oauth2/v3/certs', iss: 'https://accounts.google.com', aud: GOOGLE_CLIENT_ID },
    apple:  { token: 'https://appleid.apple.com/auth/token', jwks: 'https://appleid.apple.com/auth/keys', iss: 'https://appleid.apple.com', aud: APPLE_CLIENT_ID },
};
const providerKeys = {
    google: crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }),
    apple: crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }),
};
const attackerKey = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = (provider) => ({ ...providerKeys[provider].publicKey.export({ format: 'jwk' }), kid: `${provider}-kid`, alg: 'RS256', use: 'sig' });

let tokenRequests = [];
let tokenReply = null; // async (provider, body) => { status, body }

async function signIdToken(provider, claims, { key = providerKeys[provider].privateKey, kid = `${provider}-kid` } = {}) {
    const now = Math.floor(Date.now() / 1000);
    const payload = { iss: ENDPOINTS[provider].iss, aud: ENDPOINTS[provider].aud, iat: now, exp: now + 300, ...claims };
    for (const k of Object.keys(payload)) if (payload[k] === undefined) delete payload[k];
    const { SignJWT } = await loadJose();
    return new SignJWT(payload).setProtectedHeader({ alg: 'RS256', kid }).sign(key);
}

const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init = {}) => {
    url = String(url);
    for (const provider of Object.keys(ENDPOINTS)) {
        if (url === ENDPOINTS[provider].jwks) return json(200, { keys: [jwk(provider)] });
        if (url === ENDPOINTS[provider].token) {
            const body = new URLSearchParams(init.body);
            tokenRequests.push({ provider, body });
            const reply = await tokenReply(provider, body);
            return json(reply.status, reply.body);
        }
    }
    throw new Error(`unexpected fetch to ${url}`);
};

const app = require('./testApp');
const { readUsers } = require('../src/store/jsonStore');
const { kv } = require('../src/store/kvClient');

// ─── Helpers ─────────────────────────────────────────────────────────────────
let ipCounter = 1;
const newIp = () => `10.95.${Math.floor(ipCounter / 250)}.${ipCounter++ % 250}`;

/** One browser: a cookie jar + a stable client IP. */
function browser() {
    const agent = request.agent(app);
    const ip = newIp();
    return {
        agent,
        get: path => agent.get(path).set('X-Forwarded-For', ip),
        post: path => agent.post(path).set('X-Forwarded-For', ip),
    };
}

async function start(b, provider, query = '') {
    const res = await b.get(`/api/auth/${provider}/start${query}`);
    assert.equal(res.status, 303, `start failed: ${res.headers.location}`);
    const url = new URL(res.headers.location);
    return { res, url, state: url.searchParams.get('state'), nonce: url.searchParams.get('nonce') };
}

// The provider will answer the next token request with an ID token for `claims`.
function providerReturns(provider, claims, opts) {
    tokenReply = async () => ({ status: 200, body: { access_token: 'at', token_type: 'Bearer', id_token: await signIdToken(provider, claims, opts) } });
}

async function googleSignIn(b, claims, { query = '', signOpts } = {}) {
    const flow = await start(b, 'google', query);
    providerReturns('google', { nonce: flow.nonce, email_verified: true, ...claims }, signOpts);
    const res = await b.get(`/api/auth/google/callback?code=auth-code-1&state=${flow.state}`);
    return { flow, res };
}

async function appleSignIn(b, claims, { query = '', user } = {}) {
    const flow = await start(b, 'apple', query);
    providerReturns('apple', { nonce: flow.nonce, ...claims });
    const form = { code: 'apple-code-1', state: flow.state, ...(user && { user: JSON.stringify(user) }) };
    const res = await b.post('/api/auth/apple/callback').type('form').send(form);
    return { flow, res };
}

const me = async b => (await b.get('/api/me')).body;
const userCount = async () => (await readUsers()).length;

beforeEach(() => { tokenRequests = []; tokenReply = async () => ({ status: 500, body: { error: 'not_set' } }); });

// ─── Setup ───────────────────────────────────────────────────────────────────
test('setup: an existing admin and a password member', async () => {
    const b = browser();
    const r1 = await b.post('/api/register').send({ name: 'Admin', email: 'admin@example.com', password: 'secret123', securityQuestion: 'q', securityAnswer: 'a' });
    assert.equal(r1.body.user.role, 'admin');
    const r2 = await browser().post('/api/register').send({ name: 'Pat', email: 'pat@example.com', password: 'secret123', securityQuestion: 'q', securityAnswer: 'a' });
    assert.equal(r2.status, 201);
});

test('config lists both providers as enabled', async () => {
    const res = await request(app).get('/api/auth/config');
    assert.deepEqual(res.body.providers, { google: true, apple: true });
    assert.ok(!res.text.includes(GOOGLE_SECRET) && !res.text.includes('PRIVATE KEY'));
});

// ─── Google ──────────────────────────────────────────────────────────────────
test('Google start: redirects with state, nonce and an S256 PKCE challenge; binds the browser', async () => {
    const b = browser();
    const { url, res, state, nonce } = await start(b, 'google');
    assert.equal(url.origin + url.pathname, 'https://accounts.google.com/o/oauth2/v2/auth');
    assert.equal(url.searchParams.get('client_id'), GOOGLE_CLIENT_ID);
    assert.equal(url.searchParams.get('redirect_uri'), 'https://wb.example.com/api/auth/google/callback');
    assert.equal(url.searchParams.get('response_type'), 'code');
    assert.equal(url.searchParams.get('scope'), 'openid email profile');
    assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
    assert.match(url.searchParams.get('code_challenge'), /^[A-Za-z0-9_-]{43}$/);
    assert.match(state, /^[a-f0-9]{64}$/);
    assert.match(nonce, /^[a-f0-9]{64}$/);
    assert.ok(!res.headers.location.includes(GOOGLE_SECRET), 'client secret never in the browser redirect');
    const cookie = (res.headers['set-cookie'] || []).find(c => c.startsWith('wb_oauth_google='));
    assert.ok(cookie && /HttpOnly/i.test(cookie) && /Path=\/api\/auth\/google\/callback/.test(cookie), 'HttpOnly binding cookie scoped to the callback');
    const stored = await kv.get(`oauthtx:${crypto.createHash('sha256').update(state).digest('hex')}`);
    assert.ok(stored, 'transaction stored under a hash of the state');
    assert.ok(!JSON.stringify(stored).includes(state), 'raw state is not stored');
});

test('Google: a new person gets a Member account and a session; PKCE verifier is sent', async () => {
    const before = await userCount();
    const b = browser();
    const { flow, res } = await googleSignIn(b, { sub: 'g-new-1', email: 'New.Person@Gmail.com', name: 'New <b>Person</b>' });
    assert.equal(res.status, 303);
    assert.equal(res.headers.location, '/');
    const session = await me(b);
    assert.equal(session.authenticated, true);
    assert.equal(session.user.email, 'new.person@gmail.com', 'email normalized');
    assert.equal(session.user.role, 'member');
    assert.equal(session.user.name, 'New &lt;b&gt;Person&lt;/b&gt;', 'name is sanitized like every other name');
    assert.deepEqual(session.linkedProviders, ['google']);
    assert.equal(await userCount(), before + 1);

    const sent = tokenRequests[0].body;
    assert.equal(sent.get('grant_type'), 'authorization_code');
    assert.equal(sent.get('code'), 'auth-code-1');
    assert.equal(sent.get('client_secret'), GOOGLE_SECRET);
    assert.equal(sent.get('redirect_uri'), 'https://wb.example.com/api/auth/google/callback');
    const challenge = crypto.createHash('sha256').update(sent.get('code_verifier')).digest('base64url');
    assert.equal(challenge, flow.url.searchParams.get('code_challenge'), 'verifier matches the challenge');

    const stored = (await readUsers()).find(u => u.email === 'new.person@gmail.com');
    assert.ok(stored.password && stored.password.startsWith('$2'), 'an unusable random password hash, never empty');
    assert.equal(stored.oauth.google.sub, 'g-new-1');
});

test('Google: the same person signing in again reuses the account (no duplicate), with a fresh session id', async () => {
    const before = await userCount();
    const b = browser();
    await b.get('/api/me'); // pre-existing anonymous cookie, if any
    const { res } = await googleSignIn(b, { sub: 'g-new-1', email: 'new.person@gmail.com' });
    assert.equal(res.headers.location, '/');
    assert.equal(await userCount(), before);
    const session = await me(b);
    assert.equal(session.user.email, 'new.person@gmail.com');
    const sessionCookie = (res.headers['set-cookie'] || []).find(c => c.startsWith('connect.sid='));
    assert.ok(sessionCookie && /HttpOnly/i.test(sessionCookie) && /SameSite=Lax/i.test(sessionCookie));
});

test('Google: matched by subject, not email — a changed Google email still finds the same account', async () => {
    const before = await userCount();
    const b = browser();
    await googleSignIn(b, { sub: 'g-new-1', email: 'renamed@gmail.com' });
    assert.equal((await me(b)).user.email, 'new.person@gmail.com');
    assert.equal(await userCount(), before);
});

test('Google: an email that belongs to a password account is NOT linked automatically', async () => {
    const before = await userCount();
    const b = browser();
    const { res } = await googleSignIn(b, { sub: 'g-attacker', email: 'PAT@example.com' });
    assert.equal(res.headers.location, '/#auth_error=account_exists');
    assert.equal((await me(b)).authenticated, false);
    assert.equal(await userCount(), before);
    const pat = (await readUsers()).find(u => u.email === 'pat@example.com');
    assert.equal(pat.oauth, undefined, 'existing account untouched');
});

test('Google: unverified email is refused', async () => {
    const before = await userCount();
    const b = browser();
    const { res } = await googleSignIn(b, { sub: 'g-unverified', email: 'unverified@example.com', email_verified: false });
    assert.equal(res.headers.location, '/#auth_error=email_unverified');
    assert.equal(await userCount(), before);
});

test('Google: ID tokens with a bad signature, audience, issuer, nonce or expiry are rejected', async () => {
    const realError = console.error;
    const logs = [];
    console.error = (...a) => logs.push(a.join(' '));
    try {
        const cases = [
            [{ sub: 'g-x', email: 'x1@example.com' }, { signOpts: { key: attackerKey.privateKey } }],
            [{ sub: 'g-x', email: 'x2@example.com', aud: 'someone-else.apps.googleusercontent.com' }],
            [{ sub: 'g-x', email: 'x3@example.com', iss: 'https://evil.example' }],
            [{ sub: 'g-x', email: 'x4@example.com', exp: Math.floor(Date.now() / 1000) - 3600, iat: Math.floor(Date.now() / 1000) - 7200 }],
        ];
        for (const [claims, opts] of cases) {
            const b = browser();
            const { res } = await googleSignIn(b, claims, opts);
            assert.equal(res.headers.location, '/#auth_error=failed', JSON.stringify(claims));
            assert.equal((await me(b)).authenticated, false);
        }
        // Nonce from a different flow.
        const b = browser();
        const flow = await start(b, 'google');
        providerReturns('google', { sub: 'g-x', email: 'x5@example.com', email_verified: true, nonce: 'f'.repeat(64) });
        const res = await b.get(`/api/auth/google/callback?code=c&state=${flow.state}`);
        assert.equal(res.headers.location, '/#auth_error=failed');
    } finally { console.error = realError; }
    assert.ok(!(await readUsers()).some(u => /^x\d@example\.com$/.test(u.email)), 'no account created');
    assert.ok(!logs.join('\n').includes(GOOGLE_SECRET), 'client secret not logged');
});

test('Google: unknown/missing state, replayed callbacks and a different browser are rejected', async () => {
    const b = browser();
    const missing = await b.get('/api/auth/google/callback?code=c');
    assert.equal(missing.headers.location, '/#auth_error=expired');
    const forged = await b.get(`/api/auth/google/callback?code=c&state=${'a'.repeat(64)}`);
    assert.equal(forged.headers.location, '/#auth_error=expired');

    // Login CSRF: the attacker starts a flow and sends the victim the callback URL.
    const attacker = browser();
    const flow = await start(attacker, 'google');
    providerReturns('google', { sub: 'g-attacker-2', email: 'attacker@example.com', email_verified: true, nonce: flow.nonce });
    const victim = browser();
    const csrf = await victim.get(`/api/auth/google/callback?code=c&state=${flow.state}`);
    assert.equal(csrf.headers.location, '/#auth_error=expired');
    assert.equal((await me(victim)).authenticated, false);
    // ...and the attacker can't use it afterwards either: the state was consumed.
    const replay = await attacker.get(`/api/auth/google/callback?code=c&state=${flow.state}`);
    assert.equal(replay.headers.location, '/#auth_error=expired');
    assert.equal(tokenRequests.length, 0, 'no code exchange happened');
});

test('Google: cancelling or a provider error is reported, and the state is spent', async () => {
    const b = browser();
    const flow = await start(b, 'google');
    const cancel = await b.get(`/api/auth/google/callback?error=access_denied&state=${flow.state}`);
    assert.equal(cancel.headers.location, '/#auth_error=cancelled');
    const after = await b.get(`/api/auth/google/callback?code=c&state=${flow.state}`);
    assert.equal(after.headers.location, '/#auth_error=expired');

    const flow2 = await start(b, 'google');
    tokenReply = async () => ({ status: 400, body: { error: 'invalid_grant', error_description: 'Bad Request' } });
    const realError = console.error;
    console.error = () => {};
    try {
        const failed = await b.get(`/api/auth/google/callback?code=c&state=${flow2.state}`);
        assert.equal(failed.headers.location, '/#auth_error=failed');
    } finally { console.error = realError; }
});

// ─── Explicit linking ────────────────────────────────────────────────────────
test('linking: requires being signed in', async () => {
    const res = await browser().get('/api/auth/google/start?intent=link');
    assert.equal(res.headers.location, '/#auth_error=signin_required');
});

test('linking: a signed-in password user connects Google, then can sign in with it; role is kept', async () => {
    const b = browser();
    assert.equal((await b.post('/api/login').send({ email: 'pat@example.com', password: 'secret123' })).status, 200);
    const { res } = await googleSignIn(b, { sub: 'g-pat', email: 'pat.personal@gmail.com' }, { query: '?intent=link' });
    assert.equal(res.headers.location, '/#auth_linked=google');
    assert.deepEqual((await me(b)).linkedProviders, ['google']);

    const other = browser();
    await googleSignIn(other, { sub: 'g-pat', email: 'pat.personal@gmail.com' });
    const session = await me(other);
    assert.equal(session.user.email, 'pat@example.com', 'signed into the linked account');
    assert.equal(session.user.role, 'member');
    // The password still works too.
    assert.equal((await browser().post('/api/login').send({ email: 'pat@example.com', password: 'secret123' })).status, 200);
});

test('linking: a Google account already linked to someone else is refused', async () => {
    const b = browser();
    await b.post('/api/login').send({ email: 'admin@example.com', password: 'secret123' });
    const { res } = await googleSignIn(b, { sub: 'g-pat', email: 'pat.personal@gmail.com' }, { query: '?intent=link' });
    assert.equal(res.headers.location, '/#auth_error=already_linked');
    const admin = (await readUsers()).find(u => u.email === 'admin@example.com');
    assert.equal(admin.oauth, undefined);
    assert.equal(admin.role, 'admin');
});

test('linking: a link started before a password reset is not honoured', async () => {
    const b = browser();
    await b.post('/api/login').send({ email: 'admin@example.com', password: 'secret123' });
    const flow = await start(b, 'google', '?intent=link');
    // Simulate the password being reset after the flow began.
    const { updateData } = require('../src/store/jsonStore');
    await updateData(d => ({ data: { ...d, users: d.users.map(u => (u.email === 'admin@example.com' ? { ...u, sessionsValidAfter: Date.now() + 1000 } : u)) } }));
    providerReturns('google', { sub: 'g-admin', email: 'admin.g@gmail.com', email_verified: true, nonce: flow.nonce });
    const res = await b.get(`/api/auth/google/callback?code=c&state=${flow.state}`);
    assert.equal(res.headers.location, '/#auth_error=signin_required');
    await updateData(d => ({ data: { ...d, users: d.users.map(u => (u.email === 'admin@example.com' ? { ...u, sessionsValidAfter: undefined } : u)) } }));
});

// ─── Apple ───────────────────────────────────────────────────────────────────
test('Apple start: form_post with state + nonce (no PKCE)', async () => {
    const { url } = await start(browser(), 'apple');
    assert.equal(url.origin + url.pathname, 'https://appleid.apple.com/auth/authorize');
    assert.equal(url.searchParams.get('client_id'), APPLE_CLIENT_ID);
    assert.equal(url.searchParams.get('response_mode'), 'form_post');
    assert.equal(url.searchParams.get('scope'), 'name email');
    assert.equal(url.searchParams.get('redirect_uri'), 'https://wb.example.com/api/auth/apple/callback');
    assert.equal(url.searchParams.get('code_challenge'), null);
    assert.match(url.searchParams.get('nonce'), /^[a-f0-9]{64}$/);
});

test('Apple: new user with a private relay email; client secret is an ES256 JWT from the .p8 key', async () => {
    const b = browser();
    const relay = 'x7k2abc9q@privaterelay.appleid.com';
    const { res } = await appleSignIn(b, { sub: '001234.apple-user.0001', email: relay, email_verified: 'true', is_private_email: 'true' },
        { user: { name: { firstName: 'Tim', lastName: 'Apple' }, email: relay } });
    assert.equal(res.status, 303);
    assert.equal(res.headers.location, '/');
    const session = await me(b);
    assert.equal(session.authenticated, true);
    assert.equal(session.user.name, 'Tim Apple');
    assert.equal(session.user.email, relay);
    assert.deepEqual(session.linkedProviders, ['apple']);
    const stored = (await readUsers()).find(u => u.email === relay);
    assert.equal(stored.oauth.apple.privateRelay, true);

    const secret = tokenRequests[0].body.get('client_secret');
    const { jwtVerify } = await loadJose();
    const { payload, protectedHeader } = await jwtVerify(secret, appleSigningKey.publicKey, { audience: 'https://appleid.apple.com', issuer: APPLE_TEAM_ID });
    assert.equal(protectedHeader.alg, 'ES256');
    assert.equal(protectedHeader.kid, APPLE_KEY_ID);
    assert.equal(payload.sub, APPLE_CLIENT_ID);
    assert.ok(payload.exp - payload.iat <= 300, 'short-lived');
    assert.equal(tokenRequests[0].body.get('code_verifier'), null);
});

test('Apple: later sign-ins without email (Apple sends it once) find the same account', async () => {
    const before = await userCount();
    const b = browser();
    const { res } = await appleSignIn(b, { sub: '001234.apple-user.0001' });
    assert.equal(res.headers.location, '/');
    assert.equal((await me(b)).user.name, 'Tim Apple');
    assert.equal(await userCount(), before);
});

test('Apple: a new user without any email is refused', async () => {
    const before = await userCount();
    const { res } = await appleSignIn(browser(), { sub: '001234.no-email.0002' });
    assert.equal(res.headers.location, '/#auth_error=email_missing');
    assert.equal(await userCount(), before);
});

test('Apple: user cancel, bad nonce and a missing binding cookie are rejected', async () => {
    const b = browser();
    const flow = await start(b, 'apple');
    const cancel = await b.post('/api/auth/apple/callback').type('form').send({ error: 'user_cancelled_authorize', state: flow.state });
    assert.equal(cancel.headers.location, '/#auth_error=cancelled');

    const flow2 = await start(b, 'apple');
    providerReturns('apple', { sub: '001234.bad.0003', email: 'bad@example.com', email_verified: true, nonce: 'wrong' });
    const realError = console.error;
    console.error = () => {};
    try {
        const badNonce = await b.post('/api/auth/apple/callback').type('form').send({ code: 'c', state: flow2.state });
        assert.equal(badNonce.headers.location, '/#auth_error=failed');
    } finally { console.error = realError; }

    const flow3 = await start(browser(), 'apple');
    const otherBrowser = await b.post('/api/auth/apple/callback').type('form').send({ code: 'c', state: flow3.state });
    assert.equal(otherBrowser.headers.location, '/#auth_error=expired');
});

test('Apple callback is exempt from the Origin check (Apple posts cross-site) but still needs the state', async () => {
    const res = await request(app).post('/api/auth/apple/callback').set('Origin', 'https://appleid.apple.com').type('form').send({ code: 'c', state: 'b'.repeat(64) });
    assert.equal(res.status, 303);
    assert.equal(res.headers.location, '/#auth_error=expired');
});

test('Apple: the same email as an existing Google account is not merged', async () => {
    const before = await userCount();
    const { res } = await appleSignIn(browser(), { sub: '001234.dupe.0004', email: 'new.person@gmail.com', email_verified: true });
    assert.equal(res.headers.location, '/#auth_error=account_exists');
    assert.equal(await userCount(), before);
});

// ─── Ownership, sessions, coexistence ────────────────────────────────────────
test('OWNER_EMAIL still decides the Owner for provider-created accounts', async () => {
    const b = browser();
    await googleSignIn(b, { sub: 'g-owner', email: 'owner@example.com' });
    assert.equal((await me(b)).user.role, 'owner');
});

test('password sign-up is refused for an email already used by a provider account', async () => {
    const res = await browser().post('/api/register').send({ name: 'Dupe', email: 'New.Person@gmail.com', password: 'secret123', securityQuestion: 'q', securityAnswer: 'a' });
    assert.equal(res.status, 409);
});

test('provider accounts can sign out, and their sessions end on logout', async () => {
    const b = browser();
    await googleSignIn(b, { sub: 'g-new-1', email: 'new.person@gmail.com' });
    assert.equal((await me(b)).authenticated, true);
    await b.post('/api/logout');
    assert.equal((await me(b)).authenticated, false);
    assert.equal((await b.get('/api/tasks')).status, 401);
});

test('provider accounts never expose the linked identities or password hash in API responses', async () => {
    const b = browser();
    await googleSignIn(b, { sub: 'g-new-1', email: 'new.person@gmail.com' });
    const body = JSON.stringify(await me(b));
    assert.ok(!body.includes('g-new-1'), 'provider subject id not exposed');
    assert.ok(!body.includes('$2'), 'no password hash');
});

test.after(() => { globalThis.fetch = realFetch; });
