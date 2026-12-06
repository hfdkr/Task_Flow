const { test } = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');
process.env.TEST_OWNER_EMAIL = 'sec-admin@example.com'; // the first account is also the workspace Owner
const app = require('./testApp');
const { kv } = require('../src/store/kvClient');

let ipCounter = 1;
const client = () => request.agent(app).set('X-Forwarded-For', `10.30.0.${ipCounter++}`);
const userData = n => ({ name: `Sec ${n}`, email: `sec-${n}@example.com`, password: 'secret123', securityQuestion: 'Pet?', securityAnswer: 'Rex' });
const sessionCookie = res => (res.headers['set-cookie'] || []).map(c => c.split(';')[0]).find(c => c.startsWith('connect.sid='));
const SENSITIVE = ['password', 'securityAnswer', 'securityQuestion'];
const noSensitive = obj => !SENSITIVE.some(k => JSON.stringify(obj).includes(`"${k}"`));

let admin, memberA, memberB, adminId, memberAId, memberBId;

test('setup: admin and two members', async () => {
    admin = client(); memberA = client(); memberB = client();
    const r0 = await admin.post('/api/register').send(userData('admin'));
    const r1 = await memberA.post('/api/register').send(userData('a'));
    const r2 = await memberB.post('/api/register').send(userData('b'));
    assert.deepEqual([r0.body.user.role, r1.body.user.role, r2.body.user.role], ['owner', 'member', 'member']);
    [adminId, memberAId, memberBId] = [r0.body.user.id, r1.body.user.id, r2.body.user.id];
});

// ── Priority 3: sensitive fields ──
test('admin users list contains only public fields', async () => {
    const res = await admin.get('/api/admin/users');
    assert.equal(res.status, 200);
    for (const u of res.body.users) assert.deepEqual(Object.keys(u).sort(), ['avatarVersion', 'createdAt', 'email', 'id', 'name', 'role']);
});

test('no auth/account response exposes password hashes or security answers', async () => {
    const c = client();
    const responses = [
        await c.post('/api/register').send(userData('leak')),
        await c.get('/api/me'),
        await c.post('/api/login').send({ email: 'sec-leak@example.com', password: 'secret123' }),
        await c.put('/api/account/profile').send({ name: 'Sec Leak', email: 'sec-leak@example.com' }),
        await c.put('/api/account').send({ name: 'Sec Leak', email: 'sec-leak@example.com', currentPassword: 'secret123' }),
        await admin.get('/api/admin/users'),
    ];
    for (const r of responses) assert.ok(noSensitive(r.body), `${r.req.path} leaked: ${JSON.stringify(r.body)}`);
});

// ── Priority 5: login ──
test('login: unknown email and wrong password get the identical response', async () => {
    const unknown = await client().post('/api/login').send({ email: 'nobody@example.com', password: 'secret123' });
    const wrong = await client().post('/api/login').send({ email: 'sec-a@example.com', password: 'wrongpass' });
    assert.equal(unknown.status, 401);
    assert.equal(wrong.status, 401);
    assert.deepEqual(unknown.body, wrong.body);
    assert.equal(unknown.body.message, 'Invalid email or password');
});

test('login: session id is regenerated, and the pre-login session stops working', async () => {
    const c = client();
    const reg = await c.post('/api/register').send(userData('fixation'));
    const before = sessionCookie(reg);
    const login = await c.post('/api/login').send({ email: 'sec-fixation@example.com', password: 'secret123' });
    const after = sessionCookie(login);
    assert.ok(before && after, 'both responses set a session cookie');
    assert.notEqual(after, before);
    const old = await request(app).get('/api/tasks').set('Cookie', before);
    assert.equal(old.status, 401);
    assert.equal((await c.get('/api/tasks')).status, 200);
});

// ── Priority 5: task validation ──
test('tasks: every allowed status and priority is accepted', async () => {
    for (const status of ['To Do', 'In Progress', 'Done'])
        for (const priority of ['Low', 'Medium', 'High'])
            assert.equal((await admin.post('/api/tasks').send({ title: `${status}/${priority}`, member: 'Sec a', status, priority })).status, 201);
});

test('tasks: invalid status/priority/title are rejected on create and update, task unchanged', async () => {
    assert.equal((await admin.post('/api/tasks').send({ title: 'x', member: 'y', status: 'Hacked' })).status, 400);
    assert.equal((await admin.post('/api/tasks').send({ title: 'x', member: 'y', priority: 'Ultra' })).status, 400);
    assert.equal((await admin.post('/api/tasks').send({ title: { $ne: 1 }, member: 'y' })).status, 400);
    const task = (await admin.post('/api/tasks').send({ title: 'Valid', member: 'y' })).body.task;
    assert.equal(task.status, 'To Do');
    assert.equal(task.priority, 'Low');
    assert.equal((await admin.put(`/api/tasks/${task.id}`).send({ status: 'Hacked' })).status, 400);
    assert.equal((await admin.put(`/api/tasks/${task.id}`).send({ priority: 'urgent' })).status, 400);
    assert.equal((await admin.put(`/api/tasks/${task.id}`).send({ title: '' })).status, 400);
    const stored = (await admin.get('/api/tasks')).body.tasks.find(t => t.id === task.id);
    assert.equal(stored.status, 'To Do');
    assert.equal(stored.priority, 'Low');
    assert.equal(stored.title, 'Valid');
});

// ── Shared workspace regression ──
let sharedProjectId;
test('shared project: both members see the same tasks and projects once it is shared with them', async () => {
    sharedProjectId = (await admin.post('/api/projects').send({ name: 'Shared P' })).body.project.id;
    await admin.post('/api/tasks').send({ title: 'In shared', member: 'Sec a', project: 'Shared P' });
    for (const email of ['sec-a@example.com', 'sec-b@example.com'])
        assert.equal((await admin.put(`/api/projects/${sharedProjectId}/access`).send({ email, level: 'view' })).status, 200);
    const [ta, tb, pa, pb] = await Promise.all([memberA.get('/api/tasks'), memberB.get('/api/tasks'), memberA.get('/api/projects'), memberB.get('/api/projects')]);
    assert.equal(ta.status, 200);
    assert.ok(ta.body.tasks.length > 0);
    assert.deepEqual(ta.body.tasks, tb.body.tasks);
    assert.deepEqual(pa.body.projects, pb.body.projects);
    assert.ok(pa.body.projects.some(p => p.name === 'Shared P'));
});

test('permissions: members get 403 on every write, admin succeeds', async () => {
    const task = (await admin.post('/api/tasks').send({ title: 'Perm', member: 'x' })).body.task;
    const project = (await admin.post('/api/projects').send({ name: 'Perm P' })).body.project;
    const member = (await admin.post('/api/members').send({ name: 'Perm M' })).body.member;
    const writes = [
        ['post', '/api/tasks', { title: 't', member: 'm' }], ['put', `/api/tasks/${task.id}`, { status: 'Done' }], ['delete', `/api/tasks/${task.id}`],
        ['post', '/api/projects', { name: 'np' }], ['delete', `/api/projects/${project.id}`],
        ['post', '/api/members', { name: 'nm' }], ['delete', `/api/members/${member.id}`],
        ['get', '/api/admin/users'], ['put', `/api/admin/users/${memberBId}/role`, { role: 'admin' }], ['delete', `/api/admin/users/${memberBId}`],
        ['delete', '/api/admin/clear-tasks'], ['delete', '/api/admin/reset'],
    ];
    for (const [m, url, body] of writes) {
        const r = await memberA[m](url).send(body);
        assert.equal(r.status, 403, `member ${m.toUpperCase()} ${url} -> ${r.status}`);
        const anon = await request(app)[m](url).send(body);
        assert.equal(anon.status, 401, `anonymous ${m.toUpperCase()} ${url} -> ${anon.status}`);
    }
    assert.equal((await admin.put(`/api/tasks/${task.id}`).send({ status: 'Done' })).status, 200);
    assert.equal((await admin.delete(`/api/tasks/${task.id}`)).status, 200);
    assert.equal((await admin.delete(`/api/projects/${project.id}`)).status, 200);
    assert.equal((await admin.delete(`/api/members/${member.id}`)).status, 200);
});

// ── Priority 2: immediate revocation ──
test('project Edit access takes effect immediately (no re-login needed) and is not a role', async () => {
    assert.equal((await admin.put(`/api/projects/${sharedProjectId}/access`).send({ email: 'sec-b@example.com', level: 'edit' })).status, 200);
    assert.equal((await memberB.post('/api/tasks').send({ title: 'as editor', member: 'x', project: 'Shared P' })).status, 201);
    assert.equal((await memberB.get('/api/me')).body.user.role, 'member');
});

test('revoked access is lost immediately on the existing session', async () => {
    assert.equal((await admin.delete(`/api/projects/${sharedProjectId}/access/${memberBId}`)).status, 200);
    assert.equal((await memberB.post('/api/tasks').send({ title: 'should fail', member: 'x', project: 'Shared P' })).status, 403);
    assert.ok(!(await memberB.get('/api/tasks')).body.tasks.some(t => t.project === 'Shared P'), 'shared tasks no longer visible');
    assert.equal((await memberB.get('/api/admin/users')).status, 403);
    assert.equal((await memberB.get('/api/me')).body.user.role, 'member');
    assert.equal((await memberB.get('/api/tasks')).status, 200, 'still a member: can read');
});

test('a deleted user loses access immediately on the existing session', async () => {
    assert.equal((await memberA.get('/api/tasks')).status, 200);
    assert.equal((await admin.delete(`/api/admin/users/${memberAId}`)).status, 200);
    assert.equal((await memberA.get('/api/tasks')).status, 401);
    assert.equal((await memberA.get('/api/projects')).status, 401);
    assert.equal((await memberA.get('/api/me')).body.authenticated, false);
});

test('admin protections still hold', async () => {
    assert.equal((await admin.put(`/api/admin/users/${adminId}/role`).send({ role: 'member' })).status, 400);
    assert.equal((await admin.delete(`/api/admin/users/${adminId}`)).status, 400);
    assert.equal((await admin.put(`/api/admin/users/${memberBId}/role`).send({ role: 'superuser' })).status, 400);
});

// ── Priority 4: errors and outages ──
test('malformed JSON -> 400 JSON without stack trace; unknown API route -> 404 JSON', async () => {
    const bad = await request(app).post('/api/login').set('Content-Type', 'application/json').send('{bad json');
    assert.equal(bad.status, 400);
    assert.deepEqual(bad.body, { success: false, message: 'Invalid JSON in request body' });
    const missing = await request(app).get('/api/does-not-exist');
    assert.equal(missing.status, 404);
    assert.equal(missing.body.success, false);
});

test('health: 200 with a real ping when storage works', async () => {
    const res = await request(app).get('/api/health');
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, { status: 'ok', storage: 'file' });
});

async function withStorageDown(fn, failure = () => Promise.reject(new Error('UpstashError: ERR outage, command was: [["get","sess:SECRETSESSIONID"]]'))) {
    const saved = { ...kv };
    for (const m of ['get', 'set', 'getRaw', 'compareAndSet', 'ping', 'del', 'expire', 'incr', 'getdel']) kv[m] = failure;
    const errors = [];
    const origError = console.error;
    console.error = (...a) => errors.push(a.join(' '));
    try { await fn(errors); } finally { Object.assign(kv, saved); console.error = origError; }
}

test('storage outage: page still loads, health 503, API errors are generic JSON', async () => {
    const loggedIn = client();
    await loggedIn.post('/api/login').send({ email: 'sec-admin@example.com', password: 'secret123' });
    await withStorageDown(async errors => {
        const page = await loggedIn.get('/');
        assert.equal(page.status, 200, 'index.html is served without a session lookup');
        assert.match(page.text, /<html/i);
        const health = await request(app).get('/api/health');
        assert.equal(health.status, 503);
        assert.deepEqual(health.body, { status: 'error', storage: 'file' });
        const responses = [await loggedIn.get('/api/tasks'), await loggedIn.get('/api/me'), await client().post('/api/login').send({ email: 'sec-admin@example.com', password: 'secret123' })];
        for (const r of responses) {
            assert.ok(r.status >= 500, `${r.req.path} -> ${r.status}`);
            assert.equal(r.body.success, false);
            const text = JSON.stringify(r.body);
            assert.ok(!/SECRETSESSIONID|sess:|Upstash|command was|\bat \w|node_modules/.test(text), `leaked internals: ${text}`);
        }
        const logs = errors.join('\n');
        assert.ok(!logs.includes('SECRETSESSIONID'), 'session IDs are redacted from logs too');
    });
    assert.equal((await loggedIn.get('/api/tasks')).status, 200, 'works again once storage recovers');
});

test('health: a hanging storage ping returns 503 within the time limit', async () => {
    await withStorageDown(async () => {
        const started = Date.now();
        const res = await request(app).get('/api/health');
        assert.equal(res.status, 503);
        assert.ok(Date.now() - started < 4500, `took ${Date.now() - started}ms`);
    }, () => new Promise(() => {}));
});
