const { test } = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');
process.env.TEST_OWNER_EMAIL = 'con-owner@example.com'; // workspace Owner for the API-level tests
const app = require('./testApp');
const { createStore, DATA_KEY } = require('../src/store/jsonStore');
const { StoreBusyError, HttpError } = require('../src/utils/errors');

const sleep = ms => new Promise(r => setTimeout(r, ms));
const jitter = () => sleep(Math.random() * 4);

// Shared "Redis" for simulated instances: every call is async with random
// latency (so requests interleave), but compareAndSet is atomic at the moment
// it executes — exactly the guarantee the Lua script gives on Redis.
function createSharedKv(initial = null) {
    let value = initial;
    const stats = { casCalls: 0, casWins: 0 };
    return {
        stats,
        current: () => value,
        async getRaw() { await jitter(); return value; },
        async compareAndSet(key, expected, next) {
            await jitter();
            stats.casCalls++;
            if (value !== expected) return 0;
            value = next; stats.casWins++;
            return 1;
        },
    };
}

const appendTask = i => d => {
    const task = { id: i, title: `T${i}` };
    return { data: { ...d, tasks: [...d.tasks, task] }, result: task };
};

test('store: 40 concurrent writes from two separate simulated instances are all kept', async () => {
    const kv = createSharedKv();
    const instanceA = createStore(kv), instanceB = createStore(kv);
    await Promise.all(Array.from({ length: 40 }, (_, i) => (i % 2 ? instanceA : instanceB).updateData(appendTask(i))));
    const saved = JSON.parse(kv.current()).tasks.map(t => t.id).sort((a, b) => a - b);
    assert.deepEqual(saved, Array.from({ length: 40 }, (_, i) => i));
    assert.ok(kv.stats.casCalls > kv.stats.casWins, 'conflicts must have happened and been retried');
});

test('store: concurrent writes to different collections do not overwrite each other', async () => {
    const kv = createSharedKv(JSON.stringify({ users: [{ id: 1 }], tasks: [], members: [], projects: [], extra: 'kept' }));
    const a = createStore(kv), b = createStore(kv);
    await Promise.all([
        ...Array.from({ length: 10 }, (_, i) => a.updateData(d => ({ data: { ...d, projects: [...d.projects, { id: i }] } }))),
        ...Array.from({ length: 10 }, (_, i) => b.updateData(d => ({ data: { ...d, users: [...d.users, { id: 100 + i }] } }))),
    ]);
    const doc = JSON.parse(kv.current());
    assert.equal(doc.projects.length, 10);
    assert.equal(doc.users.length, 11);
    assert.equal(doc.extra, 'kept', 'unknown top-level fields survive');
});

test('store: gives up with StoreBusyError (and writes nothing) when it can never win', async () => {
    const kv = { getRaw: async () => null, compareAndSet: async () => 0 };
    const store = createStore(kv, { maxAttempts: 3 });
    await assert.rejects(() => store.updateData(appendTask(1)), StoreBusyError);
});

test('store: an error thrown by the change function aborts without writing', async () => {
    const kv = createSharedKv(JSON.stringify({ tasks: [{ id: 1 }] }));
    const before = kv.current();
    await assert.rejects(() => createStore(kv).updateData(() => { throw new HttpError(409, 'nope'); }), /nope/);
    assert.equal(kv.current(), before);
    assert.equal(kv.stats.casCalls, 0);
});

test('store: returning the unchanged document performs no write', async () => {
    const kv = createSharedKv(JSON.stringify({ tasks: [] }));
    const result = await createStore(kv).updateData(d => ({ data: d, result: 'noop' }));
    assert.equal(result, 'noop');
    assert.equal(kv.stats.casCalls, 0);
});

test('store: malformed stored data is refused and never overwritten', async () => {
    const kv = createSharedKv('{"tasks":"not-an-array"}');
    await assert.rejects(() => createStore(kv).updateData(appendTask(1)), /not an array/);
    assert.equal(kv.current(), '{"tasks":"not-an-array"}');
    assert.equal(kv.stats.casCalls, 0);
});

test('store: uses the existing key name', () => {
    assert.equal(DATA_KEY, 'taskflow:data');
});

// ── API level (file store, one process) ──────────────────────────────────────
let ipCounter = 1;
const client = () => request.agent(app).set('X-Forwarded-For', `10.20.0.${ipCounter++}`);
const userData = n => ({ name: `Con ${n}`, email: `con${n}@example.com`, password: 'secret123', securityQuestion: 'q', securityAnswer: 'a' });

test('api: 6 simultaneous registrations on an empty store -> all saved, exactly one admin', async () => {
    const results = await Promise.all(Array.from({ length: 6 }, (_, i) => client().post('/api/register').send(userData(i))));
    assert.deepEqual(results.map(r => r.status), [201, 201, 201, 201, 201, 201]);
    assert.equal(results.filter(r => r.body.user.role === 'admin').length, 1);
    const admin = client();
    const adminEmail = results.find(r => r.body.user.role === 'admin').body.user.email;
    await admin.post('/api/login').send({ email: adminEmail, password: 'secret123' });
    const users = (await admin.get('/api/admin/users')).body.users;
    assert.equal(users.length, 6);
});

// The Owner (OWNER_EMAIL) may write tasks and projects; a stored 'admin' may not.
async function adminAgent() {
    const a = client();
    const r = await a.post('/api/register').send(userData('-owner'));
    if (r.status === 409) await a.post('/api/login').send({ email: 'con-owner@example.com', password: 'secret123' });
    return a;
}

test('api: 20 simultaneous task creations -> all 20 saved with unique ids', async () => {
    const admin = await adminAgent();
    const results = await Promise.all(Array.from({ length: 20 }, (_, i) => admin.post('/api/tasks').send({ title: `Parallel ${i}`, member: 'Con 0' })));
    assert.ok(results.every(r => r.status === 201), results.map(r => r.status).join(','));
    const tasks = (await admin.get('/api/tasks')).body.tasks.filter(t => t.title.startsWith('Parallel'));
    assert.equal(tasks.length, 20);
    assert.equal(new Set(tasks.map(t => t.id)).size, 20);
});

test('api: simultaneous project creates and task updates do not overwrite each other', async () => {
    const admin = await adminAgent();
    const tasks = (await admin.get('/api/tasks')).body.tasks.filter(t => t.title.startsWith('Parallel')).slice(0, 10);
    await Promise.all([
        ...Array.from({ length: 10 }, (_, i) => admin.post('/api/projects').send({ name: `Proj ${i}` })),
        ...tasks.map(t => admin.put(`/api/tasks/${t.id}`).send({ status: 'Done' })),
    ]);
    const projects = (await admin.get('/api/projects')).body.projects.filter(p => p.name.startsWith('Proj '));
    const after = (await admin.get('/api/tasks')).body.tasks;
    assert.equal(projects.length, 10);
    assert.ok(tasks.every(t => after.find(x => x.id === t.id).status === 'Done'));
    assert.equal(after.filter(t => t.title.startsWith('Parallel')).length, 20, 'no task lost');
});

test('api: simultaneous duplicate project names -> exactly one created, the rest 409', async () => {
    const admin = await adminAgent();
    const results = await Promise.all(Array.from({ length: 5 }, () => admin.post('/api/projects').send({ name: 'Same Name' })));
    assert.equal(results.filter(r => r.status === 201).length, 1);
    assert.equal(results.filter(r => r.status === 409).length, 4);
});
