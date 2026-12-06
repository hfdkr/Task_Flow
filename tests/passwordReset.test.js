const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const request = require('supertest');

process.env.APP_URL = 'https://taskflow.example.com/';
const app = require('./testApp');
const mailer = require('../src/services/mailer');
const { kv } = require('../src/store/kvClient');

const user = {
    name: 'Grace Hopper',
    email: 'grace@example.com',
    password: 'oldpass123',
    securityQuestion: 'First language?',
    securityAnswer: 'COBOL',
};

// The email transport is replaced: no real email is ever sent from these tests.
let outbox = [];
mailer.isConfigured = () => true;
mailer.sendPasswordResetEmail = async msg => { outbox.push(msg); return { id: 'test' }; };
beforeEach(() => { outbox = []; });

// Each request gets its own client IP so the per-IP limiter only trips in the
// test that is about it.
let ip = 1;
const from = (agent = request(app)) => ({
    post: path => agent.post(path).set('X-Forwarded-For', `10.60.${Math.floor(ip / 250)}.${ip++ % 250}`),
    get: path => agent.get(path).set('X-Forwarded-For', `10.60.${Math.floor(ip / 250)}.${ip++ % 250}`),
});
const forgot = email => from().post('/api/forgot-password/email').send({ email });
const reset = (token, newPassword) => from().post('/api/forgot-password/reset').send({ token, newPassword });
const login = (email, password, agent) => from(agent).post('/api/login').send({ email, password });

function tokenFromLink(link) {
    const match = /#reset=([a-f0-9]{64})$/.exec(link);
    assert.ok(match, `link has no reset token: ${link}`);
    return match[1];
}

async function registerUser(email) {
    const res = await from().post('/api/register').send({ ...user, email });
    assert.equal(res.status, 201);
}

// A fresh account per test, so the 5-emails-per-day cap (tested on its own)
// never interferes with other tests.
async function freshUser(tag) {
    const email = `${tag}@example.com`;
    await registerUser(email);
    return email;
}

async function requestResetLink(email) {
    await kv.del(`resetmail:${email}`); // skip the 1-per-minute cooldown between steps
    outbox = [];
    await forgot(email);
    return outbox.length ? tokenFromLink(outbox[0].link) : null;
}

async function withClockAdvancedBy(ms, fn) {
    const realNow = Date.now;
    Date.now = () => realNow() + ms;
    try { return await fn(); } finally { Date.now = realNow; }
}

test('setup: register user', async () => {
    const res = await from().post('/api/register').send(user);
    assert.equal(res.status, 201);
});

test('email reset: rejects an invalid email', async () => {
    const res = await forgot('not-an-email');
    assert.equal(res.status, 400);
    assert.equal(outbox.length, 0);
});

test('email reset: registered and unregistered emails get the identical response', async () => {
    const known = await forgot(' GRACE@example.com ');
    const sentForKnown = outbox.length;
    outbox = [];
    const unknown = await forgot('nobody@example.com');
    assert.equal(known.status, 200);
    assert.equal(unknown.status, 200);
    assert.deepEqual(known.body, unknown.body, 'no way to tell whether the account exists');
    assert.equal(known.body.success, true);
    assert.equal(sentForKnown, 1, 'registered email gets a link');
    assert.equal(outbox.length, 0, 'unregistered email gets nothing');
});

test('email reset: the link is built from the configured APP_URL, never the Host header', async () => {
    await kv.del(`resetmail:${user.email}`);
    await from().post('/api/forgot-password/email').set('Host', 'evil.example.net').send({ email: user.email });
    assert.equal(outbox.length, 1);
    assert.equal(outbox[0].to, user.email);
    assert.equal(outbox[0].name, user.name);
    assert.equal(outbox[0].expiresInMinutes, 15);
    assert.match(outbox[0].link, /^https:\/\/taskflow\.example\.com\/#reset=[a-f0-9]{64}$/);
});

test('email reset: only a SHA-256 of the token is stored, with a 15-minute expiry', async () => {
    const token = await requestResetLink(user.email);
    assert.equal(await kv.get(`resettoken:${token}`), null, 'raw token is not a key');
    const record = await kv.get(`resettoken:${crypto.createHash('sha256').update(token).digest('hex')}`);
    assert.ok(record, 'hashed key exists');
    assert.ok(!JSON.stringify(record).includes(token), 'raw token not stored in the value');
    const minutesLeft = (record.expiresAt - Date.now()) / 60000;
    assert.ok(minutesLeft > 14.9 && minutesLeft <= 15, `expires in ${minutesLeft} min`);
});

test('rate limit: a second request inside the 1-minute cooldown sends no new mail', async () => {
    await requestResetLink(user.email);
    outbox = [];
    const res = await forgot(user.email);
    assert.equal(res.status, 200);
    assert.equal(res.body.success, true, 'same generic answer');
    assert.equal(outbox.length, 0);
});

test('rate limit: at most 5 emails per address per day', async () => {
    await registerUser('daily@example.com');
    const sent = [];
    for (let i = 0; i < 6; i++) sent.push(await requestResetLink('daily@example.com'));
    assert.equal(sent.filter(Boolean).length, 5);
    assert.equal(sent[5], null);
});

test('rate limit: one client IP gets 429 after 5 requests in 15 minutes', async () => {
    const statuses = [];
    for (let i = 0; i < 6; i++) {
        const r = await request(app).post('/api/forgot-password/email').set('X-Forwarded-For', '10.99.99.99').send({ email: `ip-${i}@example.com` });
        statuses.push(r.status);
    }
    assert.deepEqual(statuses, [200, 200, 200, 200, 200, 429]);
});

test('successful reset: new password works, old one does not', async () => {
    const email = await freshUser('success');
    const token = await requestResetLink(email);
    const res = await reset(token, 'newpass456');
    assert.equal(res.status, 200);
    assert.equal(res.body.success, true);
    assert.equal((await login(email, user.password)).status, 401);
    assert.equal((await login(email, 'newpass456')).status, 200);
});

test('reusing a token fails with a clear error', async () => {
    const email = await freshUser('reuse');
    const token = await requestResetLink(email);
    assert.equal((await reset(token, 'once1234')).status, 200);
    const reuse = await reset(token, 'twice1234');
    assert.equal(reuse.status, 400);
    assert.equal(reuse.body.code, 'RESET_TOKEN_INVALID');
    assert.equal((await login(email, 'once1234')).status, 200, 'second use changed nothing');
});

test('invalid tokens are rejected', async () => {
    for (const token of ['f'.repeat(64), 'not-a-token', 'A'.repeat(64)]) {
        const res = await reset(token, 'whatever1');
        assert.equal(res.status, 400);
        assert.equal(res.body.code, 'RESET_TOKEN_INVALID');
    }
    const objectToken = await reset({ $ne: null }, 'whatever1');
    assert.equal(objectToken.status, 400);
});

test('expired token (after 15 minutes) is rejected; a 14-minute-old one still works', async () => {
    const email = await freshUser('expiry');
    const oldToken = await requestResetLink(email);
    const expired = await withClockAdvancedBy(15 * 60 * 1000 + 1000, () => reset(oldToken, 'tooLate123'));
    assert.equal(expired.status, 400);
    assert.equal(expired.body.code, 'RESET_TOKEN_EXPIRED');
    assert.match(expired.body.message, /expired/);

    const freshToken = await requestResetLink(email);
    const inTime = await withClockAdvancedBy(14 * 60 * 1000, () => reset(freshToken, 'justInTime1'));
    assert.equal(inTime.status, 200);
    assert.equal((await login(email, 'justInTime1')).status, 200);
});

test('older links stop working once the password changes', async () => {
    await registerUser('stale@example.com');
    const first  = await requestResetLink('stale@example.com');
    const second = await requestResetLink('stale@example.com');
    assert.equal((await reset(second, 'fresh1234')).status, 200);
    const stale = await reset(first, 'hijack123');
    assert.equal(stale.status, 400);
});

test('existing sessions are invalidated after the password is reset, on every device', async () => {
    await registerUser('sessions@example.com');
    const laptop = request.agent(app);
    const phone = request.agent(app);
    const bystander = request.agent(app);
    assert.equal((await login('sessions@example.com', user.password, laptop)).status, 200);
    assert.equal((await login('sessions@example.com', user.password, phone)).status, 200);
    await registerUser('bystander@example.com');
    assert.equal((await login('bystander@example.com', user.password, bystander)).status, 200);
    for (const a of [laptop, phone]) assert.equal((await from(a).get('/api/tasks')).status, 200);

    const token = await requestResetLink('sessions@example.com');
    assert.equal((await reset(token, 'brandNew123')).status, 200);

    for (const a of [laptop, phone]) {
        const r = await from(a).get('/api/tasks');
        assert.equal(r.status, 401);
        assert.equal(r.body.code, 'PASSWORD_CHANGED');
        assert.equal((await from(a).get('/api/tasks')).status, 401, 'stays signed out');
    }
    const idle = request.agent(app);
    await login('sessions@example.com', user.password, idle); // old password: refused, no session
    assert.equal((await from(idle).get('/api/me')).body.authenticated, false);

    const fresh = request.agent(app);
    assert.equal((await login('sessions@example.com', 'brandNew123', fresh)).status, 200);
    assert.equal((await from(fresh).get('/api/tasks')).status, 200, 'a login after the reset works');
    assert.equal((await from(bystander).get('/api/tasks')).status, 200, 'other users are not affected');
});

test('/api/me tells an open tab that the password was changed', async () => {
    await registerUser('tab@example.com');
    const tab = request.agent(app);
    await login('tab@example.com', user.password, tab);
    const token = await requestResetLink('tab@example.com');
    await reset(token, 'tabNew1234');
    const me = await from(tab).get('/api/me');
    assert.equal(me.body.authenticated, false);
    assert.equal(me.body.reason, 'PASSWORD_CHANGED');
});

test('security-question reset still works and also signs out old sessions', async () => {
    const before = request.agent(app);
    assert.equal((await login(user.email, user.password, before)).status, 200);
    const verify = await from().post('/api/forgot-password/verify').send({ email: user.email, answer: 'cobol' });
    assert.equal(verify.status, 200);
    assert.equal((await reset(verify.body.token, 'viaquestion1')).status, 200);
    assert.equal((await login(user.email, 'viaquestion1')).status, 200);
    assert.equal((await from(before).get('/api/tasks')).body.code, 'PASSWORD_CHANGED');
});

test('security question: locks the account after 5 wrong answers', async () => {
    await registerUser('locked@example.com');
    for (let i = 0; i < 5; i++) {
        const wrong = await from().post('/api/forgot-password/verify').send({ email: 'locked@example.com', answer: 'nope' });
        assert.equal(wrong.status, 401);
    }
    const correct = await from().post('/api/forgot-password/verify').send({ email: 'locked@example.com', answer: 'cobol' });
    assert.equal(correct.status, 429);
});

test('a delivery failure still returns the generic answer and leaves no usable token', async () => {
    const realSend = mailer.sendPasswordResetEmail;
    const logs = [];
    const realError = console.error;
    let issuedLink = null;
    mailer.sendPasswordResetEmail = async msg => { issuedLink = msg.link; throw new Error('Resend rejected the email: HTTP 500'); };
    console.error = (...a) => logs.push(a.join(' '));
    try {
        const email = await freshUser('undelivered');
        const res = await forgot(email);
        assert.equal(res.status, 200);
        assert.equal(res.body.message, (await forgot('nobody-else@example.com')).body.message);
    } finally { mailer.sendPasswordResetEmail = realSend; console.error = realError; }
    const token = tokenFromLink(issuedLink);
    assert.equal((await reset(token, 'neverSent1')).body.code, 'RESET_TOKEN_INVALID', 'token of an unsent email was discarded');
    assert.ok(logs.some(l => l.includes('could not be sent')), 'failure is logged');
    assert.ok(!logs.join('\n').includes(token), 'raw token never logged');
});

test('missing RESEND_API_KEY: every address gets the same 503, nothing is sent', async () => {
    const realConfigured = mailer.isConfigured;
    const realError = console.error;
    mailer.isConfigured = () => false;
    console.error = () => {};
    try {
        const known = await forgot(user.email);
        const unknown = await forgot('nobody@example.com');
        assert.equal(known.status, 503);
        assert.deepEqual(known.body, unknown.body);
        assert.equal(outbox.length, 0);
    } finally { mailer.isConfigured = realConfigured; console.error = realError; }
});
