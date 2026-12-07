// Cloudflare Turnstile on sign-in and sign-up, with Cloudflare's siteverify
// API MOCKED (no network). Also covers the public auth config and the
// same-origin (CSRF) guard on the API.
require('./isolateEnv');
const SITE_KEY = '1x00000000000000000000AA';
const SECRET_KEY = 'turnstile-secret-DO-NOT-LEAK-7f2c';
process.env.TURNSTILE_SITE_KEY = SITE_KEY;      // set before the app loads
process.env.TURNSTILE_SECRET_KEY = SECRET_KEY;

const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');

const SITEVERIFY = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
let calls = [];
// token -> what Cloudflare would answer for it
let verdict = token => ({ success: token.startsWith('ok-'), action: token.split('-')[1], hostname: 'example.com', 'error-codes': token.startsWith('ok-') ? [] : ['invalid-input-response'] });
let siteverifyDown = false;
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init) => {
    if (String(url) !== SITEVERIFY) throw new Error(`unexpected fetch to ${url}`);
    const body = new URLSearchParams(init.body);
    calls.push(body);
    if (siteverifyDown) throw new TypeError('fetch failed');
    return new Response(JSON.stringify(verdict(body.get('response'))), { status: 200, headers: { 'Content-Type': 'application/json' } });
};

const app = require('./testApp');
const { verifyTurnstileToken } = require('../src/services/turnstile');

let ip = 1;
const nextIp = () => `10.90.${Math.floor(ip / 250)}.${ip++ % 250}`;
const post = (path, body, agent = request(app)) => agent.post(path).set('X-Forwarded-For', nextIp()).send(body);
let n = 0;
const token = action => `ok-${action}-${++n}`;
const user = email => ({ name: 'Bot Check', email, password: 'secret123', securityQuestion: 'q', securityAnswer: 'a' });

beforeEach(() => {
    calls = [];
    siteverifyDown = false;
    verdict = t => ({ success: t.startsWith('ok-'), action: t.split('-')[1], hostname: 'example.com', 'error-codes': t.startsWith('ok-') ? [] : ['invalid-input-response'] });
});

test('public config exposes the site key, never the secret; providers off when unconfigured', async () => {
    const res = await request(app).get('/api/auth/config');
    assert.equal(res.status, 200);
    assert.equal(res.body.turnstileSiteKey, SITE_KEY);
    assert.deepEqual(res.body.providers, { google: false, apple: false });
    assert.ok(!res.text.includes(SECRET_KEY));
});

test('an unconfigured provider sends the user back with "unavailable"', async () => {
    const res = await request(app).get('/api/auth/google/start').set('X-Forwarded-For', nextIp());
    assert.equal(res.status, 303);
    assert.equal(res.headers.location, '/#auth_error=unavailable');
    const unknown = await request(app).get('/api/auth/github/start');
    assert.equal(unknown.status, 404);
});

test('sign-up: missing token -> 400, account not created, Cloudflare not called', async () => {
    const res = await post('/api/register', user('nocaptcha@example.com'));
    assert.equal(res.status, 400);
    assert.equal(res.body.code, 'CAPTCHA_REQUIRED');
    assert.equal(calls.length, 0);
    const login = await post('/api/login', { email: 'nocaptcha@example.com', password: 'secret123', captchaToken: token('login') });
    assert.equal(login.status, 401, 'no account was created');
});

test('sign-up: valid token -> verified server-side with the secret, account created', async () => {
    const res = await post('/api/register', { ...user('human@example.com'), captchaToken: token('register') });
    assert.equal(res.status, 201);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].get('secret'), SECRET_KEY);
    assert.match(calls[0].get('response'), /^ok-register-/);
    assert.ok(calls[0].get('remoteip'), 'client IP is passed to Cloudflare');
});

test('sign-in: missing, invalid and wrong-action tokens are rejected before the password is checked', async () => {
    const missing = await post('/api/login', { email: 'human@example.com', password: 'secret123' });
    assert.equal(missing.status, 400);
    assert.equal(missing.body.code, 'CAPTCHA_REQUIRED');

    const invalid = await post('/api/login', { email: 'human@example.com', password: 'secret123', captchaToken: 'bad-login-token' });
    assert.equal(invalid.status, 400);
    assert.equal(invalid.body.code, 'CAPTCHA_INVALID');

    // A token solved on the sign-up form can't be used to sign in.
    const wrongAction = await post('/api/login', { email: 'human@example.com', password: 'secret123', captchaToken: token('register') });
    assert.equal(wrongAction.status, 400);
    assert.equal(wrongAction.body.code, 'CAPTCHA_INVALID');

    const tooLong = await post('/api/login', { email: 'human@example.com', password: 'secret123', captchaToken: 'ok-login-' + 'x'.repeat(3000) });
    assert.equal(tooLong.status, 400);

    const notString = await post('/api/login', { email: 'human@example.com', password: 'secret123', captchaToken: { a: 1 } });
    assert.equal(notString.body.code, 'CAPTCHA_REQUIRED');
});

test('sign-in: valid token -> normal login with a session', async () => {
    const agent = request.agent(app);
    const res = await post('/api/login', { email: 'human@example.com', password: 'secret123', captchaToken: token('login') }, agent);
    assert.equal(res.status, 200);
    const me = await agent.get('/api/me');
    assert.equal(me.body.authenticated, true);
});

test('sign-in: wrong password with a valid token is still a normal 401', async () => {
    const res = await post('/api/login', { email: 'human@example.com', password: 'wrong', captchaToken: token('login') });
    assert.equal(res.status, 401);
});

test('a token can only be used once, even if Cloudflare were to accept it again', async () => {
    const t = token('login');
    const first = await post('/api/login', { email: 'human@example.com', password: 'secret123', captchaToken: t });
    assert.equal(first.status, 200);
    const second = await post('/api/login', { email: 'human@example.com', password: 'secret123', captchaToken: t });
    assert.equal(second.status, 400);
    assert.equal(second.body.code, 'CAPTCHA_EXPIRED');
    assert.equal(calls.length, 1, 'the replay never reached Cloudflare');
});

test('expired/duplicate tokens reported by Cloudflare are rejected', async () => {
    verdict = () => ({ success: false, 'error-codes': ['timeout-or-duplicate'] });
    const res = await post('/api/login', { email: 'human@example.com', password: 'secret123', captchaToken: 'stale-login-1' });
    assert.equal(res.status, 400);
    assert.equal(res.body.code, 'CAPTCHA_EXPIRED');
});

test('Cloudflare unreachable -> fail closed with 503', async () => {
    siteverifyDown = true;
    const realError = console.error;
    const logs = [];
    console.error = (...a) => logs.push(a.join(' '));
    try {
        const res = await post('/api/login', { email: 'human@example.com', password: 'secret123', captchaToken: token('login') });
        assert.equal(res.status, 503);
        assert.equal(res.body.code, 'CAPTCHA_UNAVAILABLE');
    } finally { console.error = realError; }
    assert.ok(!logs.join('\n').includes(SECRET_KEY), 'secret not logged');
});

test('a rejected secret key is treated as unavailable (our misconfiguration), not blamed on the user', async () => {
    verdict = () => ({ success: false, 'error-codes': ['invalid-input-secret'] });
    const realError = console.error;
    console.error = () => {};
    try {
        const res = await post('/api/login', { email: 'human@example.com', password: 'secret123', captchaToken: token('login') });
        assert.equal(res.status, 503);
    } finally { console.error = realError; }
});

test('hostname is enforced when requested', async () => {
    const ok = await verifyTurnstileToken({ token: token('login'), expectedAction: 'login', expectedHostname: 'example.com' });
    assert.deepEqual(ok, { ok: true });
    const other = await verifyTurnstileToken({ token: token('login'), expectedAction: 'login', expectedHostname: 'workbase.example.org' });
    assert.deepEqual(other, { ok: false, reason: 'invalid' });
});

test('CSRF: cross-site POSTs to the API are blocked; same-origin and non-browser clients work', async () => {
    const evil = await request(app).post('/api/login').set('Origin', 'https://evil.example').send({ email: 'human@example.com', password: 'secret123', captchaToken: token('login') });
    assert.equal(evil.status, 403);
    const fetchSite = await request(app).post('/api/logout').set('Sec-Fetch-Site', 'cross-site');
    assert.equal(fetchSite.status, 403);
    const nullOrigin = await request(app).post('/api/logout').set('Origin', 'null');
    assert.equal(nullOrigin.status, 403);

    const sameOrigin = await request(app).post('/api/logout').set('Sec-Fetch-Site', 'same-origin');
    assert.equal(sameOrigin.status, 200);
    const host = request(app).post('/api/logout');
    const res = await host.set('Origin', `http://${host.url ? new URL(host.url).host : ''}`);
    assert.equal(res.status, 200, 'Origin matching Host is allowed');
});

test('CORS: no other origin is granted credentialed access', async () => {
    const res = await request(app).get('/api/me').set('Origin', 'https://evil.example');
    assert.equal(res.headers['access-control-allow-origin'], undefined);
    assert.equal(res.headers['access-control-allow-credentials'], undefined);
});

test.after(() => { globalThis.fetch = realFetch; });
