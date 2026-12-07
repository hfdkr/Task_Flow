// SMTP delivery through Nodemailer, end to end with a MOCKED transport (no real
// email is sent, no network is touched), plus checks that the SMTP credentials
// never leave the server.
require('./isolateEnv');
const FAKE_USER = 'workbase.sender@example.com';
const FAKE_APP_PASSWORD = 'zzqxDONOTLEAKpw9';
process.env.SMTP_USER = FAKE_USER;                 // must be set before the app loads
process.env.SMTP_APP_PASSWORD = FAKE_APP_PASSWORD;
process.env.APP_URL = 'https://taskflow.example.com';

const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const request = require('supertest');
const nodemailer = require('nodemailer');

// Replace Nodemailer's transport for the app's default mailer. The mailer
// creates it lazily, so patching before the first send is enough.
let transportOptions = [];
let sentMail = [];
let smtpFailure = null;
const realCreateTransport = nodemailer.createTransport;
nodemailer.createTransport = options => {
    transportOptions.push(options);
    return {
        sendMail: async mail => {
            sentMail.push(mail);
            if (smtpFailure) throw smtpFailure();
            return { messageId: '<test@example.com>' };
        },
    };
};

const app = require('./testApp');
const env = require('../src/config/env');
const { createMailer, EmailDeliveryError } = require('../src/services/mailer');

let ip = 1;
const client = () => request.agent(app).set('X-Forwarded-For', `10.70.0.${ip++}`);
const userData = n => ({ name: `Mail ${n}`, email: `mail-${n}@example.com`, password: 'secret123', securityQuestion: 'q', securityAnswer: 'a' });
const linkToken = text => (/#reset=([a-f0-9]{64})/.exec(text) || [])[1];
const resetMsg = (link = `https://taskflow.example.com/#reset=${'a'.repeat(64)}`) =>
    ({ to: 'ada@example.com', name: 'Ada &amp; Co', link, expiresInMinutes: 15 });
const baseConfig = { host: 'smtp.gmail.com', port: 465, secure: true, user: 'u@example.com', pass: 'p_secret', from: 'Task Flow <u@example.com>' };

beforeEach(() => { sentMail = []; smtpFailure = null; });

test('SMTP config: Gmail defaults, FROM_EMAIL falls back to SMTP_USER', () => {
    assert.deepEqual(env.SMTP, {
        host: 'smtp.gmail.com', port: 465, secure: true,
        user: FAKE_USER, pass: FAKE_APP_PASSWORD, from: `Task Flow <${FAKE_USER}>`,
    });
    const r = env.resolveSmtpConfig;
    assert.deepEqual(r({}), { host: 'smtp.gmail.com', port: 465, secure: true, user: '', pass: '', from: '' });
    const explicit = r({
        SMTP_HOST: 'smtp.gmail.com', SMTP_PORT: '465', SMTP_SECURE: 'true', SMTP_USER: ' me@gmail.com ',
        SMTP_APP_PASSWORD: 'abcd efgh ijkl mnop', FROM_EMAIL: 'Workbase <me@gmail.com>',
    });
    assert.deepEqual(explicit, { host: 'smtp.gmail.com', port: 465, secure: true, user: 'me@gmail.com', pass: 'abcdefghijklmnop', from: 'Workbase <me@gmail.com>' });
    assert.equal(r({ SMTP_PORT: '587' }).secure, false, 'STARTTLS port defaults to secure=false');
    assert.equal(r({ SMTP_PORT: '587', SMTP_SECURE: 'true' }).secure, true, 'explicit SMTP_SECURE wins');
    assert.equal(r({ SMTP_PORT: 'nope' }).port, 465, 'invalid port falls back to 465');
    assert.equal(r({ SMTP_PORT: '70000' }).port, 465);
});

test('reset link base URL: APP_URL, else the Preview branch URL, else production; never the request', () => {
    const r = env.resolveAppUrl;
    assert.equal(r({ APP_URL: 'https://tasks.example.org/', VERCEL_ENV: 'preview', VERCEL_BRANCH_URL: 'b.vercel.app' }), 'https://tasks.example.org');
    assert.equal(r({ VERCEL_ENV: 'preview', VERCEL_BRANCH_URL: 'task-flow-git-feature.vercel.app', VERCEL_PROJECT_PRODUCTION_URL: 'task-flow.vercel.app' }), 'https://task-flow-git-feature.vercel.app');
    assert.equal(r({ VERCEL_ENV: 'production', VERCEL_BRANCH_URL: 'x.vercel.app', VERCEL_PROJECT_PRODUCTION_URL: 'task-flow.vercel.app' }), 'https://task-flow.vercel.app');
    assert.match(r({}), /^http:\/\/localhost:\d+$/);
});

test('mailer opens a TLS transport with the configured credentials and sends one well-formed email', async () => {
    const created = [];
    const mails = [];
    const mailer = createMailer({
        ...baseConfig,
        createTransport: opts => { created.push(opts); return { sendMail: async m => { mails.push(m); return { messageId: '<abc@x>' }; } }; },
    });
    const msg = resetMsg();
    assert.deepEqual(await mailer.sendPasswordResetEmail(msg), { id: '<abc@x>' });
    await mailer.sendPasswordResetEmail(msg);

    assert.equal(created.length, 1, 'transport is created once and reused');
    const o = created[0];
    assert.equal(o.host, 'smtp.gmail.com');
    assert.equal(o.port, 465);
    assert.equal(o.secure, true);
    assert.deepEqual(o.auth, { user: 'u@example.com', pass: 'p_secret' });
    assert.equal(o.logger, false);
    assert.equal(o.debug, false);
    assert.ok(o.connectionTimeout > 0 && o.socketTimeout > 0, 'timeouts are set');

    const m = mails[0];
    assert.equal(m.from, 'Task Flow <u@example.com>');
    assert.equal(m.to, 'ada@example.com');
    assert.equal(m.subject, 'Reset your Task Flow password');
    assert.ok(m.html.includes(msg.link) && m.text.includes(msg.link));
    assert.ok(m.text.includes('Ada & Co'), 'plain text is unescaped');
    assert.ok(m.html.includes('15 minutes'));
});

test('STARTTLS (port 587, secure=false) requires TLS rather than allowing plaintext', async () => {
    const created = [];
    const mailer = createMailer({ ...baseConfig, port: 587, secure: false, createTransport: o => { created.push(o); return { sendMail: async () => ({}) }; } });
    await mailer.sendPasswordResetEmail(resetMsg());
    assert.equal(created[0].requireTLS, true);
});

test('the real Nodemailer accepts the message the mailer builds', async () => {
    const mailer = createMailer({ ...baseConfig, createTransport: () => realCreateTransport({ jsonTransport: true }) });
    const result = await mailer.sendPasswordResetEmail(resetMsg());
    assert.ok(result.id, 'Nodemailer produced a message id');
});

test('mailer: SMTP errors become safe EmailDeliveryErrors without credentials or the link', async () => {
    const token = 'b'.repeat(64);
    const authFail = createMailer({
        ...baseConfig,
        createTransport: () => ({ sendMail: async () => {
            const e = new Error(`Invalid login: 535-5.7.8 Username and Password not accepted for u@example.com p_secret`);
            e.code = 'EAUTH'; e.responseCode = 535; e.response = '535-5.7.8 Username and Password not accepted u@example.com p_secret';
            throw e;
        } }),
    });
    const err = await authFail.sendPasswordResetEmail(resetMsg(`https://x/#reset=${token}`)).catch(e => e);
    assert.ok(err instanceof EmailDeliveryError);
    assert.match(err.message, /^SMTP send failed: EAUTH 535/);
    assert.ok(!err.message.includes('p_secret'), 'password redacted');
    assert.ok(!err.message.includes('u@example.com'), 'user redacted');
    assert.ok(!err.message.includes(token), 'token not included');

    const offline = createMailer({ ...baseConfig, createTransport: () => ({ sendMail: async () => { const e = new Error('connect ETIMEDOUT'); e.code = 'ETIMEDOUT'; throw e; } }) });
    const err2 = await offline.sendPasswordResetEmail(resetMsg()).catch(e => e);
    assert.ok(err2 instanceof EmailDeliveryError);
    assert.match(err2.message, /ETIMEDOUT/);

    for (const missing of ['user', 'pass', 'from']) {
        let created = false;
        const unconfigured = createMailer({ ...baseConfig, [missing]: '', createTransport: () => { created = true; } });
        assert.equal(unconfigured.isConfigured(), false, `unconfigured without ${missing}`);
        await assert.rejects(unconfigured.sendPasswordResetEmail(resetMsg()), EmailDeliveryError);
        assert.equal(created, false, 'no SMTP connection without credentials');
    }
});

test('end to end with mocked SMTP: request -> email -> link -> new password', async () => {
    await client().post('/api/register').send(userData('e2e'));
    const res = await client().post('/api/forgot-password/email').send({ email: 'mail-e2e@example.com' });
    assert.equal(res.status, 200);
    assert.equal(sentMail.length, 1, 'exactly one email handed to SMTP');
    const sent = sentMail[0];
    assert.equal(sent.to, 'mail-e2e@example.com');
    assert.equal(sent.from, `Task Flow <${FAKE_USER}>`);
    assert.equal(transportOptions.length, 1);
    assert.deepEqual(transportOptions[0].auth, { user: FAKE_USER, pass: FAKE_APP_PASSWORD });
    const token = linkToken(sent.text);
    assert.ok(token);
    assert.ok(sent.html.includes(`https://taskflow.example.com/#reset=${token}`));
    assert.equal((await client().post('/api/forgot-password/reset').send({ token, newPassword: 'viaSmtp1' })).status, 200);
    assert.equal((await client().post('/api/login').send({ email: 'mail-e2e@example.com', password: 'viaSmtp1' })).status, 200);
});

test('unregistered email: nothing is sent over SMTP', async () => {
    const res = await client().post('/api/forgot-password/email').send({ email: 'ghost@example.com' });
    assert.equal(res.status, 200);
    assert.equal(sentMail.length, 0);
});

test('SMTP failure: generic answer, the issued link no longer works', async () => {
    await client().post('/api/register').send(userData('fail'));
    smtpFailure = () => Object.assign(new Error('Greeting never received'), { code: 'ETIMEDOUT' });
    const realError = console.error;
    console.error = () => {};
    try {
        const res = await client().post('/api/forgot-password/email').send({ email: 'mail-fail@example.com' });
        assert.equal(res.status, 200);
    } finally { console.error = realError; }
    const token = linkToken(sentMail[0].text);
    const reset = await client().post('/api/forgot-password/reset').send({ token, newPassword: 'nope1234' });
    assert.equal(reset.status, 400, 'token was revoked after the failed send');
});

test('SMTP credentials are never exposed: not in responses, frontend files, or logs', async () => {
    await client().post('/api/register').send(userData('leak'));
    const logs = [];
    const real = { error: console.error, warn: console.warn, log: console.log, info: console.info };
    for (const k of Object.keys(real)) console[k] = (...a) => logs.push(a.map(String).join(' '));
    smtpFailure = () => Object.assign(new Error(`Invalid login: 535 ${FAKE_USER} ${FAKE_APP_PASSWORD}`),
        { code: 'EAUTH', responseCode: 535, response: `535-5.7.8 Username and Password not accepted ${FAKE_APP_PASSWORD}` });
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

    assert.equal(sentMail.length, 1);
    const leakedToken = linkToken(sentMail[0].text);
    for (const r of responses) {
        const everything = JSON.stringify(r.headers) + (r.text || '');
        assert.ok(!everything.includes(FAKE_APP_PASSWORD), `password leaked in ${r.req.path}`);
        assert.ok(!/SMTP_APP_PASSWORD/.test(r.text || ''), `password variable referenced in ${r.req.path}`);
    }
    const logText = logs.join('\n');
    assert.ok(logText.includes('could not be sent'), 'the failure was logged');
    assert.ok(logText.includes('EAUTH'), 'the log says why');
    assert.ok(!logText.includes(FAKE_APP_PASSWORD), 'password not in logs');
    assert.ok(!logText.includes(leakedToken), 'raw token not in logs');
    for (const file of fs.readdirSync(path.join(__dirname, '..', 'public'), { recursive: true })) {
        const full = path.join(__dirname, '..', 'public', String(file));
        if (fs.statSync(full).isFile() && /\.(js|html)$/.test(full)) assert.ok(!/SMTP_|RESEND/i.test(fs.readFileSync(full, 'utf8')), `${file} mentions mail config`);
    }
});

test.after(() => { nodemailer.createTransport = realCreateTransport; });
