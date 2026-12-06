// One shared Dashboard period: every card uses it, with the right date field.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');
process.env.TEST_OWNER_EMAIL = 'dash-owner@example.com';
const app = require('./testApp');
const DR = require('../public/js/dashboard-range');

const NOW = new Date(2026, 11, 6, 15, 0, 0); // Dec 6 2026 15:00 local
const at = (m, d, h = 12) => new Date(2026, m - 1, d, h).toISOString();
const t = (id, o) => ({ id, title: `T${id}`, project: 'P', priority: 'Low', member: `M${id}`, dueDate: '', status: 'To Do', ...o });

const TASKS = [
    t('A', { createdAt: at(12, 5), status: 'Done', completedAt: at(12, 6, 10), member: 'Ann', priority: 'High', dueDate: '2026-12-01' }),
    t('B', { createdAt: at(11, 20), status: 'In Progress', member: 'Bob', priority: 'Medium', dueDate: '2026-12-02' }),
    t('C', { createdAt: at(10, 1), member: 'Cat', project: 'Q', dueDate: '2026-11-01' }),
    t('D', { createdAt: at(6, 14), status: 'Done', updatedAt: at(6, 15), member: 'Dan', project: 'Q' }),     // legacy: no completedAt
    t('E', { createdAt: at(9, 1), status: 'Done', completedAt: at(12, 3), member: 'Eve' }),                // completed recently, created long ago
    t('F', { createdAt: at(12, 6, 9), member: 'Fay', dueDate: '2026-12-20' }),                              // due in the future
    t('G', { createdAt: at(8, 1), status: 'In Progress', updatedAt: at(12, 4), member: 'Gus' }),           // only an update in range
    t('H', { createdAt: at(12, 10), member: 'Hal' }),                                                       // future timestamp: never counted
];

const stats = (state) => {
    const range = DR.resolve(state, NOW, TASKS);
    assert.ok(!range.error, range.error);
    return DR.computeStats(TASKS, range, NOW);
};
const pick = s => ({ created: s.createdCount, completed: s.completedCount, rate: s.completionRate, overdue: s.overdue.map(x => x.id), active: s.activeMembers });

test('7D: every card is limited to the last 7 days', () => {
    const s = stats({ preset: '7d' });
    assert.deepEqual(pick(s), { created: 2, completed: 2, rate: 50, overdue: ['B'], active: 4 });
    assert.deepEqual(s.status, { 'To Do': 1, 'In Progress': 0, Done: 1 });
    assert.deepEqual(s.priority, { High: 1, Medium: 0, Low: 1 });
    assert.deepEqual(s.byMember, { Ann: 1, Fay: 1 });
    assert.deepEqual(s.byProject, { P: { total: 2, done: 1 } });
    assert.deepEqual(s.recent.map(e => `${e.task.id}:${e.type}`), ['A:completed', 'F:created', 'A:created', 'G:updated', 'E:completed']);
});

test('30D: every card is limited to the last 30 days', () => {
    const s = stats({ preset: '30d' });
    assert.deepEqual(pick(s), { created: 3, completed: 2, rate: 33, overdue: ['B'], active: 5 });
    assert.deepEqual(s.byMember, { Ann: 1, Bob: 1, Fay: 1 });
});

test('90D: every card is limited to the last 90 days', () => {
    const s = stats({ preset: '90d' });
    assert.deepEqual(pick(s), { created: 4, completed: 2, rate: 25, overdue: ['B', 'C'], active: 6 });
    assert.deepEqual(s.byProject, { P: { total: 3, done: 1 }, Q: { total: 1, done: 0 } });
});

test('All: from the first real timestamp up to now — nothing in the future', () => {
    const range = DR.resolve({ preset: 'all' }, NOW, TASKS);
    assert.equal(range.start.getMonth(), 5, 'starts at the earliest task (June)');
    assert.equal(+range.end, +NOW);
    const s = DR.computeStats(TASKS, range, NOW);
    assert.equal(s.createdCount, 7, 'H (created in the future) is excluded');
    assert.equal(s.completedCount, 2, 'D has no completion date, so it is not "completed in period"');
    assert.equal(s.completionRate, 43, '3 of the 7 created tasks are Done');
});

test('Custom: start and end days are both included; end is capped at now', () => {
    const s = stats({ preset: 'custom', customStart: '2026-11-20', customEnd: '2026-12-03' });
    // Activity in Nov 20 00:00 – Dec 3 23:59:59.999: Bob (B created Nov 20) and Eve (E completed Dec 3).
    // Gus's only event is an update on Dec 4, after the end; overdue tasks are not activity (see the 7D test).
    assert.deepEqual(pick(s), { created: 1, completed: 1, rate: 0, overdue: ['B'], active: 2 });

    // Exact edges: the first and last millisecond of the selected days count; one millisecond outside does not.
    const edge = (id, member, createdAt) => t(id, { member, createdAt });
    const boundaryTasks = [
        edge('start', 'Sam', new Date(2026, 10, 20, 0, 0, 0, 0).toISOString()),
        edge('end', 'Emi', new Date(2026, 11, 3, 23, 59, 59, 999).toISOString()),
        edge('before', 'Ben', new Date(2026, 10, 19, 23, 59, 59, 999).toISOString()),
        edge('after', 'Abe', new Date(2026, 11, 4, 0, 0, 0, 0).toISOString()),
    ];
    const range = DR.resolve({ preset: 'custom', customStart: '2026-11-20', customEnd: '2026-12-03' }, NOW, boundaryTasks);
    const b = DR.computeStats(boundaryTasks, range, NOW);
    assert.equal(b.createdCount, 2, 'start-of-day and end-of-day events are inside');
    assert.deepEqual(Object.keys(b.byMember).sort(), ['Emi', 'Sam']);
    assert.equal(b.activeMembers, 2, 'events one millisecond outside are excluded');
    const future = DR.resolve({ preset: 'custom', customStart: '2026-12-01', customEnd: '2026-12-31' }, NOW, TASKS);
    assert.equal(+future.end, +NOW, 'future end clamped to now');
    assert.match(DR.resolve({ preset: 'custom', customStart: '2026-12-20', customEnd: '2026-12-31' }, NOW, TASKS).error, /future/);
    assert.match(DR.resolve({ preset: 'custom', customStart: '2026-12-05', customEnd: '2026-12-01' }, NOW, TASKS).error, /on or before/);
});

test('completion uses completedAt, never createdAt', () => {
    const s7 = stats({ preset: '7d' });
    assert.ok(s7.recent.some(e => e.task.id === 'E' && e.type === 'completed'), 'E completed in the period although created months ago');
    assert.equal(s7.byMember.Eve, undefined, 'but E does not count as created in the period');
});

test('empty periods give zeros, not errors', () => {
    const range = DR.resolve({ preset: 'custom', customStart: '2025-01-01', customEnd: '2025-01-31' }, NOW, TASKS);
    const s = DR.computeStats(TASKS, range, NOW);
    assert.deepEqual(pick(s), { created: 0, completed: 0, rate: 0, overdue: [], active: 0 });
    assert.deepEqual(s.recent, []);
    const none = DR.computeStats([], DR.resolve({ preset: 'all' }, NOW, []), NOW);
    assert.equal(none.createdCount, 0);
});

test('Dashboard metrics only ever see tasks the user is allowed to access', async () => {
    let ip = 1;
    const client = () => request.agent(app).set('X-Forwarded-For', `10.95.0.${ip++}`);
    const owner = client(), member = client();
    await owner.post('/api/register').send({ name: 'Dash Owner', email: 'dash-owner@example.com', password: 'secret123', securityQuestion: 'q', securityAnswer: 'a' });
    await member.post('/api/register').send({ name: 'Dash Member', email: 'dash-member@example.com', password: 'secret123', securityQuestion: 'q', securityAnswer: 'a' });
    const shared = (await owner.post('/api/projects').send({ name: 'Shared' })).body.project.id;
    await owner.post('/api/projects').send({ name: 'Private' });
    for (let i = 0; i < 3; i++) await owner.post('/api/tasks').send({ title: `s${i}`, member: 'x', project: 'Shared', status: 'Done' });
    for (let i = 0; i < 5; i++) await owner.post('/api/tasks').send({ title: `p${i}`, member: 'secret-person', project: 'Private', status: 'Done' });
    await owner.put(`/api/projects/${shared}/access`).send({ email: 'dash-member@example.com', level: 'view' });

    const now = new Date();
    const memberTasks = (await member.get('/api/tasks')).body.tasks;
    const s = DR.computeStats(memberTasks, DR.resolve({ preset: 'all' }, now, memberTasks), now);
    assert.equal(s.createdCount, 3);
    assert.equal(s.completedCount, 3);
    assert.deepEqual(Object.keys(s.byProject), ['Shared']);
    assert.ok(!s.recent.some(e => e.task.project === 'Private'), 'no activity from the private project');
    assert.equal(s.byMember['secret-person'], undefined);

    const ownerTasks = (await owner.get('/api/tasks')).body.tasks;
    assert.equal(DR.computeStats(ownerTasks, DR.resolve({ preset: 'all' }, now, ownerTasks), now).createdCount, 8, 'the owner sees everything');
});
