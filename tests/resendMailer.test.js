// Resend delivery, end to end with a MOCKED Resend API (no real email is sent),
// plus checks that the API key never leaves the server.
require('./isolateEnv');
const FAKE_KEY = 're_test_DO_NOT_LEAK_8f3a1c9e';
process.env.RESEND_API_KEY = FAKE_KEY;          // must be set before the app loads
process.env.APP_URL = 'https://taskflow.example.com';

const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const request = require('supertest');

// Mock only Resend's endpoint; anything else reaching fetch is a test bug.
let resendCalls = [];
let resendReply = () => ({ status: 200, body: { id: 'email_123' } });
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init) => {
    if (url !== 'https://api.resend.com/emails') throw new Error(`unexpected fetch to ${url}`);
    resendCalls.push({ url, init, body: JSON.parse(init.body) });
    const { status, body } = resendReply();
    return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
};

const app = require('./testApp');
const env = require('../src/config/env');
const { createMailer, EmailDeliveryError } = require('../src/services/mailer');

let ip = 1;
const client = () => request.agent(app).set('X-Forwarded-For', `10.70.0.${ip++}`);
const userData = n => ({ name: `Mail ${n}`, email: `mail-${n}@example.com`, password: 'secret123', securityQuestion: 'q', securityAnswer: 'a' });
const linkToken = text => (/#reset=([a-f0-9]{64})/.exec(text) || [])[1];

beforeEach(() => { resendCalls = []; resendReply = () => ({ status: 200, body: { id: 'email_123' } }); });

test('sender defaults to the Resend test sender when RESEND_FROM_EMAIL is unset', () => {
    assert.equal(env.RESEND_FROM_EMAIL, 'Task Flow <onboarding@resend.dev>');
    const out = spawnSync(process.execPath, ['-e', 'console.log(require("./src/config/env").RESEND_FROM_EMAIL)'], {
        cwd: path.join(__dirname, '..'),
        env: { PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT, NODE_ENV: 'test', RESEND_FROM_EMAIL: 'Task Flow <noreply@tasks.example.org>' },
        encoding: 'utf8',
    });
    assert.equal(out.stdout.trim(), 'Task Flow <noreply@tasks.example.org>', 'RESEND_FROM_EMAIL is honored');
});

test('reset link base URL: APP_URL, else the Preview branch URL, else production; never the request', () => {
    const r = env.resolveAppUrl;
    assert.equal(r({ APP_URL: 'https://tasks.example.org/', VERCEL_ENV: 'preview', VERCEL_BRANCH_URL: 'b.vercel.app' }), 'https://tasks.example.org');
    assert.equal(r({ VERCEL_ENV: 'preview', VERCEL_BRANCH_URL: 'task-flow-git-feature.vercel.app', VERCEL_PROJECT_PRODUCTION_URL: 'task-flow.vercel.app' }), 'https://task-flow-git-feature.vercel.app');
    assert.equal(r({ VERCEL_ENV: 'production', VERCEL_BRANCH_URL: 'x.vercel.app', VERCEL_PROJECT_PRODUCTION_URL: 'task-flow.vercel.app' }), 'https://task-flow.vercel.app');
    assert.match(r({}), /^http:\/\/localhost:\d+$/);
});

test('mailer sends one well-formed request to Resend', async () => {
    const calls = [];
    const mailer = createMailer({
        apiKey: 'k_123', from: 'Task Flow <onboarding@resend.dev>',
        fetchImpl: async (url, init) => { calls.push({ url, init }); return new Response(JSON.stringify({ id: 'abc' }), { status: 200 }); },
    });
    const link = `https://taskflow.example.com/#reset=${'a'.repeat(64)}`;
    const result = await mailer.sendPasswordResetEmail({ to: 'ada@example.com', name: 'Ada &amp; Co', link, expiresInMinutes: 15 });
    assert.deepEqual(result, { id: 'abc' });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'https://api.resend.com/emails');
    assert.equal(calls[0].init.method, 'POST');
    assert.equal(calls[0].init.headers.Authorization, 'Bearer k_123');
    const body = JSON.parse(calls[0].init.body);
    assert.equal(body.from, 'Task Flow <onboarding@resend.dev>');
    assert.deepEqual(body.to, ['ada@example.com']);
    assert.equal(body.subject, 'Reset your Task Flow password');
    assert.ok(body.html.includes(link) && body.text.includes(link));
    assert.ok(body.text.includes('Ada & Co'), 'plain text is unescaped');
    assert.ok(body.html.includes('15 minutes'));
});

test('mailer: Resend errors and network failures become safe EmailDeliveryErrors', async () => {
    const rejecting = createMailer({ apiKey: 'k_secret_1', from: 'x@y.z', fetchImpl: async () => new Response(JSON.stringify({ name: 'validation_error', message: 'You can only send testing emails to your own email address' }), { status: 403 }) });
    const err = await rejecting.sendPasswordResetEmail({ to: 'a@b.c', name: 'A', link: 'https://x/#reset=' + 'b'.repeat(64), expiresInMinutes: 15 }).catch(e => e);
    assert.ok(err instanceof EmailDeliveryError);
    assert.match(err.message, /HTTP 403.*validation_error/);
    assert.ok(!err.message.includes('k_secret_1') && !err.message.includes('b'.repeat(64)));

    const offline = createMailer({ apiKey: 'k_secret_2', from: 'x@y.z', fetchImpl: async () => { throw new TypeError('fetch failed'); } });
    const err2 = await offline.sendPasswordResetEmail({ to: 'a@b.c', name: 'A', link: 'l', expiresInMinutes: 15 }).catch(e => e);
    assert.ok(err2 instanceof EmailDeliveryError);
    assert.ok(!err2.message.includes('k_secret_2'));

    let called = false;
    const unconfigured = createMailer({ apiKey: '', from: 'x@y.z', fetchImpl: async () => { called = true; } });
    assert.equal(unconfigured.isConfigured(), false);
    await assert.rejects(unconfigured.sendPasswordResetEmail({ to: 'a@b.c', name: 'A', link: 'l', expiresInMinutes: 15 }), EmailDeliveryError);
    assert.equal(called, false, 'no request without a key');
});

test('end to end with mocked Resend: request -> email -> link -> new password', async () => {
    await client().post('/api/register').send(userData('e2e'));
    const res = await client().post('/api/forgot-password/email').send({ email: 'mail-e2e@example.com' });
    assert.equal(res.status, 200);
    assert.equal(resendCalls.length, 1, 'exactly one email handed to Resend');
    const sent = resendCalls[0].body;
    assert.deepEqual(sent.to, ['mail-e2e@example.com']);
    assert.equal(sent.from, 'Task Flow <onboarding@resend.dev>');
    assert.equal(resendCalls[0].init.headers.Authorization, `Bearer ${FAKE_KEY}`, 'key used only in the server-to-Resend header');
    const token = linkToken(sent.text);
    assert.ok(token);
    assert.ok(sent.html.includes(`https://taskflow.example.com/#reset=${token}`));
    assert.equal((await client().post('/api/forgot-password/reset').send({ token, newPassword: 'viaResend1' })).status, 200);
    assert.equal((await client().post('/api/login').send({ email: 'mail-e2e@example.com', password: 'viaResend1' })).status, 200);
});

test('unregistered email: nothing is sent to Resend', async () => {
    const res = await client().post('/api/forgot-password/email').send({ email: 'ghost@example.com' });
    assert.equal(res.status, 200);
    assert.equal(resendCalls.length, 0);
});

test('API key is never exposed: not in responses, frontend files, or logs', async () => {
    await client().post('/api/register').send(userData('leak'));
    const logs = [];
    const real = { error: console.error, warn: console.warn, log: console.log, info: console.info };
    for (const k of Object.keys(real)) console[k] = (...a) => logs.push(a.map(String).join(' '));
    resendReply = () => ({ status: 401, body: { name: 'missing_api_key', message: 'Missing API key in the authorization header' } });
    const responses = [];
    try {
        const c = client();
        responses.push(await c.post('/api/forgot-password/email').send({ email: 'mail-leak@example.com' }));
        responses.push(await c.post('/api/forgot-password/reset').send({ token: 'c'.repeat(64), newPassword: 'whatever1' }));
        responses.push(await c.post('/api/login').send({ email: 'mail-leak@example.com', password: 'secret123' }));
        responses.push(await c.get('/api/me'), await c.get('/api/health'), await c.get('/'));
        const jsDir = path.join(__dirname, '..', 'public', 'js');
        for (const file of fs.readdirSync(jsDir)) responses.push(await c.get(`/js/${file}`));
    } finally { Object.assign(console, real); }

    assert.equal(resendCalls.length, 1);
    const leakedToken = linkToken(resendCalls[0].body.text);
    for (const r of responses) {
        const everything = JSON.stringify(r.headers) + (r.text || '');
        assert.ok(!everything.includes(FAKE_KEY), `key leaked in ${r.req.path}`);
        assert.ok(!/RESEND_API_KEY/.test(r.text || ''), `key name referenced in ${r.req.path}`);
    }
    const logText = logs.join('\n');
    assert.ok(logText.includes('could not be sent'), 'the failure was logged');
    assert.ok(!logText.includes(FAKE_KEY), 'key not in logs');
    assert.ok(!logText.includes(leakedToken), 'raw token not in logs');
    for (const file of fs.readdirSync(path.join(__dirname, '..', 'public'), { recursive: true })) {
        const full = path.join(__dirname, '..', 'public', String(file));
        if (fs.statSync(full).isFile() && /\.(js|html)$/.test(full)) assert.ok(!/RESEND/i.test(fs.readFileSync(full, 'utf8')), `${file} mentions Resend config`);
    }
});

test.after(() => { globalThis.fetch = realFetch; });
