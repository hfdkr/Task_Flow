// Project-level data visibility: users see and change only what the Owner
// shared with their account (granted by registered email, bound to user id).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');
process.env.TEST_OWNER_EMAIL = 'acc-owner@example.com';
const app = require('./testApp');

let ip = 1;
const client = () => request.agent(app).set('X-Forwarded-For', `10.80.0.${ip++}`);
const userData = n => ({ name: `Acc ${n}`, email: `acc-${n}@example.com`, password: 'secret123', securityQuestion: 'q', securityAnswer: 'a' });

const u = {};       // agents
const ids = {};     // user ids
const proj = {};    // project ids by name
const task = {};    // task ids by key

const share = (projectName, email, level) => u.owner.put(`/api/projects/${proj[projectName]}/access`).send({ email, level });
const tasksOf = async who => (await u[who].get('/api/tasks')).body.tasks;
const projectsOf = async who => (await u[who].get('/api/projects')).body.projects;

test('setup: owner, a stored admin and four members; three projects', async () => {
    for (const n of ['admin', 'owner', 'alice', 'bob', 'carol', 'dave']) {
        u[n] = client();
        ids[n] = (await u[n].post('/api/register').send(userData(n))).body.user.id;
    }
    for (const name of ['Alpha', 'Beta', 'Gamma']) proj[name] = (await u.owner.post('/api/projects').send({ name })).body.project.id;
    for (const [key, project] of [['alpha', 'Alpha'], ['beta', 'Beta'], ['gamma', 'Gamma'], ['loose', '']])
        task[key] = (await u.owner.post('/api/tasks').send({ title: `T ${key}`, member: 'Acc bob', project })).body.task.id;
    await u.owner.post('/api/members').send({ name: 'Acc bob' });
});

test('access is granted by REGISTERED email, only by the Owner', async () => {
    assert.equal((await share('Alpha', 'acc-alice@example.com', 'view')).status, 200);
    assert.equal((await share('Alpha', 'ACC-BOB@example.com ', 'edit')).status, 200, 'email is normalized');
    assert.equal((await share('Beta', 'acc-carol@example.com', 'edit')).status, 200);
    const unknown = await share('Alpha', 'nobody@example.com', 'view');
    assert.equal(unknown.status, 404);
    assert.equal((await share('Alpha', 'acc-owner@example.com', 'view')).status, 400, 'owner already has everything');
    assert.equal((await share('Alpha', 'acc-dave@example.com', 'admin')).status, 400, 'only view/edit');
    for (const who of ['admin', 'bob', 'alice'])
        assert.equal((await u[who].put(`/api/projects/${proj.Gamma}/access`).send({ email: `acc-${who}@example.com`, level: 'edit' })).status, 403, `${who} cannot grant`);
});

test('each user sees only the projects and tasks shared with them', async () => {
    const view = async who => ({
        projects: (await projectsOf(who)).map(p => `${p.name}:${p.myAccess}`).sort(),
        tasks: (await tasksOf(who)).map(t => t.id).sort(),
    });
    assert.deepEqual(await view('alice'), { projects: ['Alpha:view'], tasks: [task.alpha] });
    assert.deepEqual(await view('bob'), { projects: ['Alpha:edit'], tasks: [task.alpha] });
    assert.deepEqual(await view('carol'), { projects: ['Beta:edit'], tasks: [task.beta] });
    assert.deepEqual(await view('dave'), { projects: [], tasks: [] }, 'registering grants nothing');
    assert.deepEqual(await view('admin'), { projects: [], tasks: [] }, 'Admin does not bypass sharing');
    const owner = await view('owner');
    assert.equal(owner.projects.length, 3);
    assert.deepEqual(owner.tasks, Object.values(task).sort());
});

test('grant lists and other users are never exposed to non-owners', async () => {
    for (const who of ['alice', 'bob', 'carol'])
        for (const p of await projectsOf(who)) assert.equal(p.access, undefined, `${who} sees no grant list`);
    const ownerAlpha = (await projectsOf('owner')).find(p => p.name === 'Alpha');
    assert.deepEqual(ownerAlpha.access, { [ids.alice]: 'view', [ids.bob]: 'edit' });
    assert.deepEqual((await u.dave.get('/api/members')).body.members, [], 'no team list without any access');
    assert.ok((await u.alice.get('/api/members')).body.members.length > 0, 'team names once something is shared');
    assert.equal((await u.alice.get('/api/admin/users')).status, 403);
});

test('changing ids in requests cannot reach other projects', async () => {
    const outside = await u.alice.put(`/api/tasks/${task.beta}`).send({ title: 'hijack' });
    const missing = await u.alice.put('/api/tasks/999999999').send({ title: 'hijack' });
    assert.equal(outside.status, 403);
    assert.deepEqual(outside.body, missing.body, 'an existing private task looks exactly like a missing one');
    assert.equal((await u.alice.put(`/api/tasks/${task.alpha}`).send({ status: 'Done' })).status, 403, 'view access cannot edit');
    assert.equal((await u.bob.put(`/api/tasks/${task.alpha}`).send({ status: 'In Progress' })).status, 200, 'edit access can');
    assert.equal((await u.bob.put(`/api/tasks/${task.alpha}`).send({ project: 'Beta' })).status, 403, 'cannot move a task into a project without edit access');
    assert.equal((await u.bob.put(`/api/tasks/${task.loose}`).send({ title: 'x' })).status, 403, 'unassigned tasks are owner-only');
    assert.equal((await u.bob.post('/api/tasks').send({ title: 'new', member: 'Acc bob', project: 'Alpha' })).status, 201);
    for (const project of ['Gamma', 'Beta', '', 'Nonexistent'])
        assert.equal((await u.bob.post('/api/tasks').send({ title: 'new', member: 'x', project })).status, 403, `create in "${project}"`);
    assert.equal((await u.bob.delete(`/api/tasks/${task.alpha}`)).status, 403, 'Edit access cannot delete tasks');
    assert.equal((await u.bob.delete(`/api/projects/${proj.Alpha}`)).status, 403);
    const gammaTask = (await tasksOf('owner')).find(t => t.id === task.gamma);
    assert.equal(gammaTask.title, 'T gamma', 'unchanged');
});

test('direct URLs do not expose private data', async () => {
    const r = await u.alice.get(`/api/tasks/${task.beta}`);
    assert.equal(r.status, 404, 'no per-id read endpoint exists');
    assert.ok(!JSON.stringify(r.body).includes('T beta'));
    assert.equal((await u.alice.get(`/api/account/avatar/${ids.bob}`)).status, 403, "another user's picture");
});

test('Edit access is not Admin access', async () => {
    assert.equal((await u.bob.get('/api/me')).body.user.role, 'member');
    for (const [m, url, body] of [
        ['get', '/api/admin/users'], ['put', `/api/admin/users/${ids.dave}/role`, { role: 'admin' }],
        ['delete', `/api/admin/users/${ids.dave}`], ['post', '/api/members', { name: 'x' }], ['post', '/api/projects', { name: 'x' }],
    ]) assert.equal((await u.bob[m](url).send(body)).status, 403, `${m.toUpperCase()} ${url}`);
});

test('revoking access applies immediately to an existing session', async () => {
    assert.ok((await tasksOf('alice')).length > 0);
    assert.equal((await u.owner.delete(`/api/projects/${proj.Alpha}/access/${ids.alice}`)).status, 200);
    assert.deepEqual(await tasksOf('alice'), []);
    assert.deepEqual(await projectsOf('alice'), []);
    assert.deepEqual((await u.alice.get('/api/members')).body.members, []);
    assert.equal((await u.bob.get('/api/tasks')).body.tasks.length > 0, true, "bob's access is untouched");
});

test('a grant follows the account (user id), not the email text', async () => {
    const temp = client();
    const reg = await temp.post('/api/register').send(userData('temp'));
    assert.equal((await share('Gamma', 'acc-temp@example.com', 'view')).status, 200);
    assert.equal((await temp.get('/api/projects')).body.projects.length, 1);
    assert.equal((await u.owner.delete(`/api/admin/users/${reg.body.user.id}`)).status, 200);
    const ownerGamma = (await projectsOf('owner')).find(p => p.name === 'Gamma');
    assert.equal(ownerGamma.access[reg.body.user.id], undefined, "deleting the account removed its grants");
    const impostor = client();
    await impostor.post('/api/register').send(userData('temp')); // same email, new account
    assert.deepEqual((await impostor.get('/api/projects')).body.projects, [], 'a new account with the same email inherits nothing');
});
