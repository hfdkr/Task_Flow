// Personal settings: every role edits its own profile and picture, nobody else's.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');
process.env.TEST_OWNER_EMAIL = 'me-owner@example.com';
const app = require('./testApp');
const { readUsers } = require('../src/store/jsonStore');
const { kv } = require('../src/store/kvClient');

let ip = 1;
const client = () => request.agent(app).set('X-Forwarded-For', `10.90.0.${ip++}`);
const userData = n => ({ name: `Me ${n}`, email: `me-${n}@example.com`, password: 'secret123', securityQuestion: 'q', securityAnswer: 'a' });
// A real 1x1 PNG.
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';

const u = {}, ids = {};

test('setup: owner, admin, two members', async () => {
    for (const n of ['admin', 'owner', 'member', 'other']) {
        u[n] = client();
        ids[n] = (await u[n].post('/api/register').send(userData(n))).body.user.id;
    }
});

test('Owner, Admin and Member can each edit their own display name', async () => {
    for (const who of ['owner', 'admin', 'member']) {
        const r = await u[who].put('/api/account/profile').send({ name: `Renamed ${who}`, email: `me-${who}@example.com` });
        assert.equal(r.status, 200, who);
        assert.equal(r.body.user.name, `Renamed ${who}`);
    }
});

test('changing email requires the current password', async () => {
    const without = await u.member.put('/api/account/profile').send({ name: 'Renamed member', email: 'me-new@example.com' });
    assert.equal(without.status, 400);
    const wrong = await u.member.put('/api/account/profile').send({ name: 'Renamed member', email: 'me-new@example.com', currentPassword: 'nope' });
    assert.equal(wrong.status, 401);
    const ok = await u.member.put('/api/account/profile').send({ name: 'Renamed member', email: 'me-new@example.com', currentPassword: 'secret123' });
    assert.equal(ok.status, 200);
    assert.equal(ok.body.user.email, 'me-new@example.com');
    assert.equal((await u.member.get('/api/me')).body.user.email, 'me-new@example.com');
    assert.equal((await u.member.get('/api/tasks')).status, 200, 'still signed in');
});

test("the Owner's email is locked to OWNER_EMAIL", async () => {
    const r = await u.owner.put('/api/account/profile').send({ name: 'Renamed owner', email: 'me-elsewhere@example.com', currentPassword: 'secret123' });
    assert.equal(r.status, 403);
    assert.equal((await u.owner.get('/api/me')).body.user.role, 'owner');
});

test("a Member cannot edit another user's profile (ids in the body are ignored)", async () => {
    const r = await u.member.put('/api/account/profile').send({ id: ids.other, userId: ids.other, name: 'Hacked', email: 'me-new@example.com', role: 'admin' });
    assert.equal(r.status, 200, 'only their own record was changed');
    const users = await readUsers();
    assert.equal(users.find(x => x.id === ids.other).name, 'Me other');
    assert.equal(users.find(x => x.id === ids.member).role, 'member', 'role cannot be smuggled in');
    assert.equal((await u.member.put('/api/account/profile').send({ name: 'x', email: 'me-other@example.com', currentPassword: 'secret123' })).status, 409, "cannot take another account's email");
});

test('a Member cannot open admin settings', async () => {
    assert.equal((await u.member.get('/api/admin/users')).status, 403);
    assert.equal((await u.member.put(`/api/admin/users/${ids.other}/role`).send({ role: 'admin' })).status, 403);
});

test('profile picture: upload, view own, Owner/Admin can view, others cannot', async () => {
    const up = await u.member.put('/api/account/avatar').send({ image: `data:image/png;base64,${PNG}` });
    assert.equal(up.status, 200);
    assert.ok(up.body.user.avatarVersion);
    const own = await u.member.get(`/api/account/avatar/${ids.member}`);
    assert.equal(own.status, 200);
    assert.equal(own.headers['content-type'], 'image/png');
    assert.equal(Buffer.from(own.body).toString('base64'), PNG);
    assert.equal((await u.owner.get(`/api/account/avatar/${ids.member}`)).status, 200);
    assert.equal((await u.admin.get(`/api/account/avatar/${ids.member}`)).status, 200);
    assert.equal((await u.other.get(`/api/account/avatar/${ids.member}`)).status, 403);
});

test('profile picture: rejects non-images, spoofed types and oversized files', async () => {
    const fakePng = Buffer.from('<script>alert(1)</script>').toString('base64');
    for (const image of [`data:image/png;base64,${fakePng}`, `data:image/svg+xml;base64,${fakePng}`, 'https://example.com/x.png', 42]) {
        assert.equal((await u.other.put('/api/account/avatar').send({ image })).status, 400, String(image).slice(0, 30));
    }
    const big = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(160 * 1024)]).toString('base64');
    assert.equal((await u.other.put('/api/account/avatar').send({ image: `data:image/png;base64,${big}` })).status, 400);
});

test('profile picture: remove, and cleaned up when the account is deleted', async () => {
    assert.equal((await u.member.delete('/api/account/avatar')).status, 200);
    assert.equal((await u.member.get(`/api/account/avatar/${ids.member}`)).status, 404);
    await u.other.put('/api/account/avatar').send({ image: `data:image/png;base64,${PNG}` });
    assert.ok(await kv.get(`avatar:${ids.other}`));
    assert.equal((await u.owner.delete(`/api/admin/users/${ids.other}`)).status, 200);
    assert.equal(await kv.get(`avatar:${ids.other}`), null);
});
