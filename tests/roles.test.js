// Account roles: Owner (OWNER_EMAIL) / Admin / Member, and their separation.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');
process.env.TEST_OWNER_EMAIL = 'role-owner@example.com';
const app = require('./testApp');
const { updateData, readUsers } = require('../src/store/jsonStore');
const { assertActor, isOwner } = require('../src/utils/roles');
const { HttpError } = require('../src/utils/errors');
const bootstrapAdmin = require('../src/bootstrapAdmin');

let ip = 1;
const client = () => request.agent(app).set('X-Forwarded-For', `10.40.0.${ip++}`);
const userData = n => ({ name: `Role ${n}`, email: `role-${n}@example.com`, password: 'secret123', securityQuestion: 'Pet?', securityAnswer: 'Rex' });

let firstAdmin, owner, admin, member, firstAdminId, ownerId, adminId, memberId;

test('setup: first account is a stored admin; OWNER_EMAIL account is the Owner', async () => {
    firstAdmin = client(); owner = client(); admin = client(); member = client();
    const r0 = await firstAdmin.post('/api/register').send(userData('first'));
    const r1 = await owner.post('/api/register').send(userData('owner'));
    const r2 = await admin.post('/api/register').send(userData('admin'));
    const r3 = await member.post('/api/register').send(userData('member'));
    assert.deepEqual([r0, r1, r2, r3].map(r => r.body.user.role), ['admin', 'owner', 'member', 'member']);
    [firstAdminId, ownerId, adminId, memberId] = [r0, r1, r2, r3].map(r => r.body.user.id);
});

test('only the Owner changes roles, between Member and Admin', async () => {
    assert.equal((await firstAdmin.put(`/api/admin/users/${adminId}/role`).send({ role: 'admin' })).status, 403, 'an Admin cannot change roles');
    assert.equal((await member.put(`/api/admin/users/${memberId}/role`).send({ role: 'admin' })).status, 403, 'a Member cannot promote themself');
    const promote = await owner.put(`/api/admin/users/${adminId}/role`).send({ role: 'admin' });
    assert.equal(promote.status, 200);
    assert.equal(promote.body.user.role, 'admin');
    assert.equal((await admin.get('/api/me')).body.user.role, 'admin', 'takes effect on the existing session');
    assert.equal((await owner.put(`/api/admin/users/${memberId}/role`).send({ role: 'owner' })).status, 400, 'Owner is not assignable');
    assert.equal((await owner.put(`/api/admin/users/${memberId}/role`).send({ role: 'edit' })).status, 400, 'the old global Edit role is gone');
    assert.equal((await owner.put(`/api/admin/users/${ownerId}/role`).send({ role: 'member' })).status, 400, 'Owner cannot demote themself');
});

test('Admin manages accounts but cannot touch the Owner, other Admins, or project data', async () => {
    assert.equal((await admin.get('/api/admin/users')).status, 200, 'Admin sees the user list');
    assert.equal((await admin.delete(`/api/admin/users/${ownerId}`)).status, 403, 'cannot delete the Owner');
    assert.equal((await admin.delete(`/api/admin/users/${firstAdminId}`)).status, 403, 'cannot delete another Admin');
    assert.equal((await admin.put(`/api/admin/users/${ownerId}/role`).send({ role: 'member' })).status, 403);
    const project = (await owner.post('/api/projects').send({ name: 'Owner only' })).body.project;
    await owner.post('/api/tasks').send({ title: 'Secret', member: 'x', project: 'Owner only' });
    assert.ok(!(await admin.get('/api/projects')).body.projects.some(p => p.id === project.id), 'Admin does not see unshared projects');
    assert.ok(!(await admin.get('/api/tasks')).body.tasks.some(t => t.project === 'Owner only'), 'Admin does not see unshared tasks');
    for (const [m, url, body] of [
        ['post', '/api/projects', { name: 'by admin' }], ['delete', `/api/projects/${project.id}`],
        ['put', `/api/projects/${project.id}/access`, { email: 'role-admin@example.com', level: 'edit' }],
        ['delete', '/api/admin/clear-tasks'], ['delete', '/api/admin/reset'],
    ]) assert.equal((await admin[m](url).send(body)).status, 403, `Admin ${m.toUpperCase()} ${url}`);
    assert.equal((await admin.post('/api/members').send({ name: 'Admin-added name' })).status, 201, 'Admin manages team member names');
});

test('Member cannot access admin settings or other accounts', async () => {
    for (const [m, url, body] of [
        ['get', '/api/admin/users'], ['delete', `/api/admin/users/${adminId}`],
        ['post', '/api/members', { name: 'nope' }], ['post', '/api/projects', { name: 'nope' }],
    ]) assert.equal((await member[m](url).send(body)).status, 403, `Member ${m.toUpperCase()} ${url}`);
});

test('the Owner cannot be deleted, and an Admin can delete Members only', async () => {
    assert.equal((await owner.delete(`/api/admin/users/${ownerId}`)).status, 400, 'not even by themself');
    const extra = client();
    const reg = await extra.post('/api/register').send(userData('extra'));
    assert.equal((await admin.delete(`/api/admin/users/${reg.body.user.id}`)).status, 200);
});

test('ADMIN_EMAIL bootstrap never adds another admin when one exists', async () => {
    await bootstrapAdmin({ ADMIN_EMAIL: 'boot@example.com', ADMIN_PASSWORD: 'secret123', ADMIN_NAME: 'Boot', SALT_ROUNDS: 4 });
    assert.ok(!(await readUsers()).some(u => u.email === 'boot@example.com'));
});

test('legacy stored role "edit" is treated as a plain Member', async () => {
    await updateData(d => ({ data: { ...d, users: d.users.map(u => (u.id === memberId ? { ...u, role: 'edit' } : u)) } }));
    const me = await member.get('/api/me');
    assert.equal(me.body.user.role, 'member');
    assert.equal((await member.post('/api/tasks').send({ title: 'x', member: 'y' })).status, 403, 'no global edit rights');
});

test('assertActor rejects a deleted or unauthorized actor inside the atomic write', () => {
    const data = { users: [{ id: 1, email: 'role-owner@example.com', role: 'member' }, { id: 2, email: 'b@x.y', role: 'admin' }] };
    assert.equal(assertActor(data, 1, isOwner).id, 1);
    const deleted = (() => { try { assertActor(data, 99, () => true); } catch (e) { return e; } })();
    assert.ok(deleted instanceof HttpError);
    assert.equal(deleted.status, 401);
    assert.equal(deleted.code, 'ACCOUNT_REMOVED');
    assert.throws(() => assertActor(data, 2, isOwner), e => e.status === 403);
});

test('completedAt tracks real completion: set on entering Done, removed on leaving', async () => {
    const done = (await owner.post('/api/tasks').send({ title: 'Born done', member: 'x', status: 'Done' })).body.task;
    assert.ok(done.completedAt && !Number.isNaN(Date.parse(done.completedAt)));
    const todo = (await owner.post('/api/tasks').send({ title: 'Todo', member: 'x' })).body.task;
    assert.equal(todo.completedAt, undefined);
    const finished = (await owner.put(`/api/tasks/${todo.id}`).send({ status: 'Done' })).body.task;
    assert.ok(finished.completedAt);
    const renamed = (await owner.put(`/api/tasks/${todo.id}`).send({ title: 'Renamed' })).body.task;
    assert.equal(renamed.completedAt, finished.completedAt, 'editing a Done task keeps its completion time');
    const reopened = (await owner.put(`/api/tasks/${todo.id}`).send({ status: 'In Progress' })).body.task;
    assert.equal(reopened.completedAt, undefined);
});

test('legacy Done tasks without completedAt are not given a fabricated one', async () => {
    const legacyId = 424242;
    await updateData(d => ({ data: { ...d, tasks: [...d.tasks, { id: legacyId, title: 'Legacy', member: 'x', project: '', description: '', dueDate: '', status: 'Done', priority: 'Low', createdAt: '2026-06-14T12:00:00.000Z', updatedAt: '2026-06-15T00:00:00.000Z' }] } }));
    const edited = (await owner.put(`/api/tasks/${legacyId}`).send({ title: 'Legacy edited' })).body.task;
    assert.equal(edited.status, 'Done');
    assert.equal(edited.completedAt, undefined);
});
