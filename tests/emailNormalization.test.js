// Email normalization/validation across sign-up, sign-in and password reset,
// and that none of the reset endpoints reveal whether an account exists.
const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');

process.env.APP_URL = 'https://taskflow.example.com';
const app = require('./testApp');
const mailer = require('../src/services/mailer');
const { kv } = require('../src/store/kvClient');
const { readUsers } = require('../src/store/jsonStore');
const { normalizeEmail, isValidEmail } = require('../src/utils/sanitize');

let outbox = [];
mailer.isConfigured = () => true;
mailer.sendPasswordResetEmail = async msg => { outbox.push(msg); return { id: 'test' }; };
beforeEach(() => { outbox = []; });

let ip = 1;
const from = () => {
    const addr = `10.80.${Math.floor(ip / 250)}.${ip++ % 250}`;
    return {
        post: path => request(app).post(path).set('X-Forwarded-For', addr),
        get: path => request(app).get(path).set('X-Forwarded-For', addr),
    };
};
const GENERIC = 'If an account exists with this email, you will receive a password reset link.';
const forgot = email => from().post('/api/forgot-password/email').send({ email });
const userData = email => ({ name: 'Norm User', email, password: 'secret123', securityQuestion: 'What is your favorite car?', securityAnswer: 'Volvo' });

async function freshResetSlot(email) { await kv.del(`resetmail:${email}`); }

test('normalizeEmail trims and lower-cases; isValidEmail checks format and length', () => {
    assert.equal(normalizeEmail('  Ada.Lovelace@Example.COM \t'), 'ada.lovelace@example.com');
    assert.equal(normalizeEmail(undefined), '');
    assert.equal(normalizeEmail(42), '');
    assert.equal(normalizeEmail({ toString: () => 'x@y.z' }), '', 'objects are not coerced');
    for (const bad of ['', 'plain', 'a@b', '@b.com', 'a@.', 'a b@c.com', 'a@b .com', `${'a'.repeat(250)}@b.com`,
        'x>@evil.com', '"a;b"@example.com', 'a(comment)@example.com', 'a@example.com,b@evil.com', 'Name <a@b.com>']) {
        assert.equal(isValidEmail(bad), false, `${bad} should be invalid`);
    }
    assert.equal(isValidEmail('a@b.co'), true);
});

test('sign-up stores the normalized email, even with spaces and capitals', async () => {
    const res = await from().post('/api/register').send(userData('  Mixed.Case@Example.com  '));
    assert.equal(res.status, 201);
    assert.equal(res.body.user.email, 'mixed.case@example.com');
    const dup = await from().post('/api/register').send(userData('MIXED.CASE@EXAMPLE.COM'));
    assert.equal(dup.status, 409, 'differently-cased duplicate is rejected');
    assert.equal((await readUsers()).filter(u => u.email === 'mixed.case@example.com').length, 1);
});

test('sign-in accepts any case and surrounding spaces', async () => {
    const res = await from().post('/api/login').send({ email: ' MIXED.case@example.COM ', password: 'secret123' });
    assert.equal(res.status, 200);
});

test('reset: existing account -> exactly one email to the stored address', async () => {
    await freshResetSlot('mixed.case@example.com');
    const res = await forgot('mixed.case@example.com');
    assert.equal(res.status, 200);
    assert.equal(res.body.message, GENERIC);
    assert.equal(outbox.length, 1);
    assert.equal(outbox[0].to, 'mixed.case@example.com');
});

test('reset: uppercase email is matched to the account', async () => {
    await freshResetSlot('mixed.case@example.com');
    const res = await forgot('MIXED.CASE@EXAMPLE.COM');
    assert.equal(res.status, 200);
    assert.equal(res.body.message, GENERIC);
    assert.equal(outbox.length, 1);
    assert.equal(outbox[0].to, 'mixed.case@example.com');
});

test('reset: surrounding whitespace is ignored', async () => {
    await freshResetSlot('mixed.case@example.com');
    const res = await forgot('   mixed.case@example.com\t ');
    assert.equal(res.status, 200);
    assert.equal(outbox.length, 1);
});

test('reset: non-existing email -> same generic answer, no email, no account created', async () => {
    const before = (await readUsers()).length;
    const res = await forgot('Nobody.Here@Example.com');
    assert.equal(res.status, 200);
    assert.equal(res.body.success, true);
    assert.equal(res.body.message, GENERIC);
    assert.equal(outbox.length, 0);
    assert.equal((await readUsers()).length, before);
});

test('reset: invalid formats are rejected with 400 and nothing is sent', async () => {
    for (const email of ['', '   ', 'not-an-email', 'a@b', 'two@@example.com', `${'x'.repeat(260)}@example.com`]) {
        const res = await forgot(email);
        assert.equal(res.status, 400, `"${email}" should be rejected`);
        assert.equal(res.body.success, false);
    }
    for (const email of [null, 123, ['a@b.com'], { email: 'a@b.com' }]) {
        const res = await forgot(email);
        assert.equal(res.status, 400, `${JSON.stringify(email)} should be rejected`);
    }
    assert.equal(outbox.length, 0);
});

test('security question: unknown emails get a stable decoy, never "no account found"', async () => {
    const real = await from().get('/api/forgot-password/question?email=' + encodeURIComponent(' MIXED.CASE@example.com '));
    assert.equal(real.status, 200);
    assert.equal(real.body.question, 'What is your favorite car?');

    const ghost1 = await from().get('/api/forgot-password/question?email=ghost.user@example.com');
    const ghost2 = await from().get('/api/forgot-password/question?email=GHOST.USER@example.com');
    assert.equal(ghost1.status, 200, 'same status as a real account');
    assert.equal(ghost1.body.success, true);
    assert.equal(typeof ghost1.body.question, 'string');
    assert.equal(ghost1.body.question, ghost2.body.question, 'decoy is stable for the same address');
    assert.ok(!/no account/i.test(JSON.stringify(ghost1.body)));

    const invalid = await from().get('/api/forgot-password/question?email=nope');
    assert.equal(invalid.status, 400);
});

test('security question: answering for an unknown email looks like a wrong answer', async () => {
    const wrongReal = await from().post('/api/forgot-password/verify').send({ email: 'mixed.case@example.com', answer: 'Saab' });
    const ghost = await from().post('/api/forgot-password/verify').send({ email: 'ghost.user@example.com', answer: 'Volvo' });
    assert.equal(ghost.status, wrongReal.status);
    assert.deepEqual(ghost.body, wrongReal.body);
    assert.equal(ghost.body.token, undefined);
    await kv.del('sqfail:mixed.case@example.com');

    const right = await from().post('/api/forgot-password/verify').send({ email: ' Mixed.Case@Example.com ', answer: ' VOLVO ' });
    assert.equal(right.status, 200);
    assert.match(right.body.token, /^[a-f0-9]{64}$/);
});

test('reset tokens: invalid, malformed and expired tokens are rejected', async () => {
    for (const token of ['', 'abc', 'g'.repeat(64), 'a'.repeat(63), 'a'.repeat(64)]) {
        const res = await from().post('/api/forgot-password/reset').send({ token, newPassword: 'newpass123' });
        assert.equal(res.status, 400, `token "${token}" should be rejected`);
    }
    await freshResetSlot('mixed.case@example.com');
    await forgot('mixed.case@example.com');
    const token = /#reset=([a-f0-9]{64})$/.exec(outbox[0].link)[1];
    const realNow = Date.now;
    Date.now = () => realNow() + 16 * 60 * 1000;
    try {
        const res = await from().post('/api/forgot-password/reset').send({ token, newPassword: 'newpass123' });
        assert.equal(res.status, 400);
        assert.equal(res.body.code, 'RESET_TOKEN_EXPIRED');
    } finally { Date.now = realNow; }
    const login = await from().post('/api/login').send({ email: 'mixed.case@example.com', password: 'secret123' });
    assert.equal(login.status, 200, 'password unchanged');
});
