const { test } = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');
process.env.TEST_OWNER_EMAIL = 'del-admin@example.com';
const app = require('./testApp');
const { kv } = require('../src/store/kvClient');
const { indexKey } = require('../src/store/userSessions');

let ip = 1;
const client = () => request.agent(app).set('X-Forwarded-For', `10.50.0.${ip++}`);
const userData = n => ({ name: `Del ${n}`, email: `del-${n}@example.com`, password: 'secret123', securityQuestion: 'Pet?', securityAnswer: 'Rex' });
// connect.sid=s%3A<sid>.<signature>
const sidOf = res => {
    const cookie = (res.headers['set-cookie'] || []).find(c => c.startsWith('connect.sid='));
    return decodeURIComponent(cookie.split(';')[0].slice('connect.sid='.length)).slice(2).split('.')[0];
};

let admin, victimLaptop, victimPhone, bystander, victimId, bystanderId, victimSids, bystanderSid;

test('setup: admin, a disposable test user on two devices, and a bystander', async () => {
    admin = client(); victimLaptop = client(); victimPhone = client(); bystander = client();
    await admin.post('/api/register').send(userData('admin'));
    const reg = await victimLaptop.post('/api/register').send(userData('victim'));
    victimId = reg.body.user.id;
    const phoneLogin = await victimPhone.post('/api/login').send({ email: 'del-victim@example.com', password: 'secret123' });
    assert.equal(phoneLogin.status, 200);
    victimSids = [sidOf(reg), sidOf(phoneLogin)];
    const b = await bystander.post('/api/register').send(userData('bystander'));
    bystanderId = b.body.user.id;
    bystanderSid = sidOf(b);
    assert.deepEqual((await kv.get(indexKey(victimId))).sort(), [...victimSids].sort());
    for (const agent of [victimLaptop, victimPhone, bystander]) assert.equal((await agent.get('/api/tasks')).status, 200);
});

test('deleting the user revokes all of their sessions, on every device', async () => {
    const res = await admin.delete(`/api/admin/users/${victimId}`);
    assert.equal(res.status, 200);
    assert.equal(res.body.sessionsRevoked, 2);
    for (const sid of victimSids) {
        const stored = await kv.get(`sess:${sid}`);
        assert.ok(stored === null || !stored.userId, 'no identity left in the stored session');
    }
    assert.equal(await kv.get(indexKey(victimId)), null);
    const bystanderStored = await kv.get(`sess:${bystanderSid}`);
    assert.equal(bystanderStored.userId, bystanderId, "bystander's session untouched");
});

test('the deleted user is rejected with a clear reason, then fully signed out', async () => {
    for (const agent of [victimLaptop, victimPhone]) {
        const r = await agent.get('/api/tasks');
        assert.equal(r.status, 401);
        assert.equal(r.body.code, 'ACCOUNT_REMOVED');
        assert.equal(r.body.message, 'Your account has been deleted or access has been revoked.');
        const again = await agent.post('/api/tasks').send({ title: 'x', member: 'y' });
        assert.equal(again.status, 401, 'no protected API works after deletion');
    }
    for (const sid of victimSids) assert.equal(await kv.get(`sess:${sid}`), null, 'tombstone destroyed after use');
});

test('/api/me reports the removal so idle tabs can sign out with the message', async () => {
    const c = client();
    await c.post('/api/register').send(userData('idle'));
    const id = (await c.get('/api/me')).body.user.id;
    await admin.delete(`/api/admin/users/${id}`);
    const me = await c.get('/api/me');
    assert.equal(me.body.authenticated, false);
    assert.equal(me.body.reason, 'ACCOUNT_REMOVED');
});

test('the deleted user cannot sign back in with the old credentials', async () => {
    const r = await client().post('/api/login').send({ email: 'del-victim@example.com', password: 'secret123' });
    assert.equal(r.status, 401);
});

test('other users stay signed in and keep working', async () => {
    assert.equal((await bystander.get('/api/tasks')).status, 200);
    assert.equal((await bystander.get('/api/me')).body.user.id, bystanderId);
    assert.equal((await admin.get('/api/admin/users')).status, 200);
});

test('a session missing from the index (pre-existing login) is still rejected', async () => {
    const c = client();
    const reg = await c.post('/api/register').send(userData('unindexed'));
    await kv.del(indexKey(reg.body.user.id)); // simulate a session created before the index existed
    const res = await admin.delete(`/api/admin/users/${reg.body.user.id}`);
    assert.equal(res.body.sessionsRevoked, 0);
    const r = await c.get('/api/tasks');
    assert.equal(r.status, 401);
    assert.equal(r.body.code, 'ACCOUNT_REMOVED');
});
