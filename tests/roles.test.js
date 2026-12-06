const { test } = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');
const app = require('./testApp');
const { updateData, readUsers } = require('../src/store/jsonStore');
const { assertActor, EDITOR_ROLES, ADMIN_ONLY } = require('../src/utils/roles');
const { HttpError } = require('../src/utils/errors');
const bootstrapAdmin = require('../src/bootstrapAdmin');

let ip = 1;
const client = () => request.agent(app).set('X-Forwarded-For', `10.40.0.${ip++}`);
const userData = n => ({ name: `Role ${n}`, email: `role-${n}@example.com`, password: 'secret123', securityQuestion: 'Pet?', securityAnswer: 'Rex' });

let admin, editor, member, adminId, editorId, memberId;

test('setup: first user is admin, others are members', async () => {
    admin = client(); editor = client(); member = client();
    const r0 = await admin.post('/api/register').send(userData('admin'));
    const r1 = await editor.post('/api/register').send(userData('editor'));
    const r2 = await member.post('/api/register').send(userData('member'));
    assert.deepEqual([r0.body.user.role, r1.body.user.role, r2.body.user.role], ['admin', 'member', 'member']);
    [adminId, editorId, memberId] = [r0.body.user.id, r1.body.user.id, r2.body.user.id];
});

test('admin can open User Management and assign Edit to a member', async () => {
    assert.equal((await admin.get('/api/admin/users')).status, 200);
    const res = await admin.put(`/api/admin/users/${editorId}/role`).send({ role: 'edit' });
    assert.equal(res.status, 200);
    assert.equal(res.body.user.role, 'edit');
    assert.equal((await editor.get('/api/me')).body.user.role, 'edit', 'takes effect on the existing session');
});

let editorTask;
test('Edit user can create and edit tasks, change status, and create projects', async () => {
    const created = await editor.post('/api/tasks').send({ title: 'Editor task', member: 'Role editor', priority: 'High' });
    assert.equal(created.status, 201);
    editorTask = created.body.task;
    const edited = await editor.put(`/api/tasks/${editorTask.id}`).send({ title: 'Edited by editor', description: 'd' });
    assert.equal(edited.status, 200);
    assert.equal(edited.body.task.title, 'Edited by editor');
    const moved = await editor.put(`/api/tasks/${editorTask.id}`).send({ status: 'In Progress' });
    assert.equal(moved.status, 200);
    assert.equal(moved.body.task.status, 'In Progress');
    assert.equal((await editor.post('/api/projects').send({ name: 'Editor project' })).status, 201);
});

test('Edit user is rejected from every admin-only operation (backend, not just UI)', async () => {
    const adminTask = (await admin.post('/api/tasks').send({ title: 'Admin task', member: 'x' })).body.task;
    const project = (await admin.post('/api/projects').send({ name: 'Admin project' })).body.project;
    const memberRec = (await admin.post('/api/members').send({ name: 'Role M' })).body.member;
    const denied = [
        ['delete', `/api/tasks/${adminTask.id}`], ['delete', `/api/projects/${project.id}`],
        ['post', '/api/members', { name: 'nope' }], ['delete', `/api/members/${memberRec.id}`],
        ['get', '/api/admin/users'],
        ['put', `/api/admin/users/${editorId}/role`, { role: 'admin' }],
        ['put', `/api/admin/users/${memberId}/role`, { role: 'edit' }],
        ['delete', `/api/admin/users/${memberId}`],
        ['delete', '/api/admin/clear-tasks'], ['delete', '/api/admin/reset'],
    ];
    for (const [m, url, body] of denied) {
        const r = await editor[m](url).send(body);
        assert.equal(r.status, 403, `editor ${m.toUpperCase()} ${url} -> ${r.status}`);
    }
    const tasks = (await admin.get('/api/tasks')).body.tasks;
    assert.ok(tasks.some(t => t.id === adminTask.id), 'task not deleted');
    assert.equal((await readUsers()).find(u => u.id === editorId).role, 'edit', 'editor did not promote itself');
});

test('Member cannot create, edit or change status of tasks, or create projects', async () => {
    const writes = [
        ['post', '/api/tasks', { title: 't', member: 'm' }],
        ['put', `/api/tasks/${editorTask.id}`, { title: 'hijack' }],
        ['put', `/api/tasks/${editorTask.id}`, { status: 'Done' }],
        ['post', '/api/projects', { name: 'member project' }],
        ['get', '/api/admin/users'],
    ];
    for (const [m, url, body] of writes) {
        const r = await member[m](url).send(body);
        assert.equal(r.status, 403, `member ${m.toUpperCase()} ${url} -> ${r.status}`);
    }
    assert.equal((await member.get('/api/tasks')).status, 200, 'members can still read');
});

test('nobody can create a second Admin', async () => {
    const promote = await admin.put(`/api/admin/users/${memberId}/role`).send({ role: 'admin' });
    assert.equal(promote.status, 403);
    assert.equal((await admin.put(`/api/admin/users/${memberId}/role`).send({ role: 'superuser' })).status, 400);
    assert.equal((await admin.put(`/api/admin/users/${adminId}/role`).send({ role: 'edit' })).status, 400, 'admin cannot demote self');
    // Role cannot be smuggled in through the account endpoints either.
    await editor.put('/api/account/profile').send({ name: 'Role editor', email: 'role-editor@example.com', role: 'admin' });
    // A newly registered account is always a member when users exist.
    const late = await client().post('/api/register').send(userData('late'));
    assert.equal(late.body.user.role, 'member');
    const admins = (await readUsers()).filter(u => u.role === 'admin');
    assert.deepEqual(admins.map(u => u.id), [adminId]);
});

test('ADMIN_EMAIL bootstrap never adds a second admin', async () => {
    await bootstrapAdmin({ ADMIN_EMAIL: 'boot@example.com', ADMIN_PASSWORD: 'secret123', ADMIN_NAME: 'Boot', SALT_ROUNDS: 4 });
    const users = await readUsers();
    assert.ok(!users.some(u => u.email === 'boot@example.com'));
    assert.equal(users.filter(u => u.role === 'admin').length, 1);
});

test('admin can switch a user between Member and Edit', async () => {
    assert.equal((await admin.put(`/api/admin/users/${editorId}/role`).send({ role: 'member' })).status, 200);
    assert.equal((await editor.post('/api/tasks').send({ title: 'x', member: 'y' })).status, 403, 'revocation is immediate');
    assert.equal((await admin.put(`/api/admin/users/${editorId}/role`).send({ role: 'edit' })).status, 200);
    assert.equal((await editor.post('/api/tasks').send({ title: 'x', member: 'y' })).status, 201);
});

test('legacy data with several admins: the admin can demote the extras, never re-promote', async () => {
    await updateData(d => ({ data: { ...d, users: d.users.map(u => (u.id === memberId ? { ...u, role: 'admin' } : u)) } }));
    assert.equal((await admin.put(`/api/admin/users/${memberId}/role`).send({ role: 'member' })).status, 200);
    assert.equal((await admin.put(`/api/admin/users/${memberId}/role`).send({ role: 'admin' })).status, 403);
    assert.equal((await readUsers()).filter(u => u.role === 'admin').length, 1);
});

test('assertActor rejects a deleted or demoted actor inside the atomic write', () => {
    const data = { users: [{ id: 1, role: 'admin' }, { id: 2, role: 'edit' }, { id: 3, role: 'member' }] };
    assert.equal(assertActor(data, 1, ADMIN_ONLY).id, 1);
    assert.equal(assertActor(data, 2, EDITOR_ROLES).id, 2);
    const deleted = (() => { try { assertActor(data, 99, EDITOR_ROLES); } catch (e) { return e; } })();
    assert.ok(deleted instanceof HttpError);
    assert.equal(deleted.status, 401);
    assert.equal(deleted.code, 'ACCOUNT_REMOVED');
    assert.throws(() => assertActor(data, 3, EDITOR_ROLES), e => e.status === 403);
    assert.throws(() => assertActor(data, 2, ADMIN_ONLY), e => e.status === 403);
});

test('completedAt tracks real completion: set on entering Done, removed on leaving', async () => {
    const done = (await admin.post('/api/tasks').send({ title: 'Born done', member: 'x', status: 'Done' })).body.task;
    assert.ok(done.completedAt && !Number.isNaN(Date.parse(done.completedAt)));
    const todo = (await admin.post('/api/tasks').send({ title: 'Todo', member: 'x' })).body.task;
    assert.equal(todo.completedAt, undefined);
    const finished = (await admin.put(`/api/tasks/${todo.id}`).send({ status: 'Done' })).body.task;
    assert.ok(finished.completedAt);
    const renamed = (await admin.put(`/api/tasks/${todo.id}`).send({ title: 'Renamed' })).body.task;
    assert.equal(renamed.completedAt, finished.completedAt, 'editing a Done task keeps its completion time');
    const reopened = (await admin.put(`/api/tasks/${todo.id}`).send({ status: 'In Progress' })).body.task;
    assert.equal(reopened.completedAt, undefined);
});

test('legacy Done tasks without completedAt are not given a fabricated one', async () => {
    const legacyId = 424242;
    await updateData(d => ({ data: { ...d, tasks: [...d.tasks, { id: legacyId, title: 'Legacy', member: 'x', project: '', description: '', dueDate: '', status: 'Done', priority: 'Low', createdAt: '2026-06-14T12:00:00.000Z', updatedAt: '2026-06-15T00:00:00.000Z' }] } }));
    const edited = (await admin.put(`/api/tasks/${legacyId}`).send({ title: 'Legacy edited' })).body.task;
    assert.equal(edited.status, 'Done');
    assert.equal(edited.completedAt, undefined);
});
