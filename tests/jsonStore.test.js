process.env.NODE_ENV = 'test'; // must be set before the store loads, to silence the local-dev notice

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { normalizeData } = require('../src/store/jsonStore');

test('normalizeData: missing document becomes an empty dataset', () => {
    assert.deepEqual(normalizeData(null), { tasks: [], members: [], projects: [], users: [] });
});

test('normalizeData: fills in missing collections (including tasks) and keeps existing ones', () => {
    const users = [{ id: 1, email: 'a@b.co' }];
    const out = normalizeData({ users });
    assert.deepEqual(out.tasks, []);
    assert.deepEqual(out.members, []);
    assert.deepEqual(out.projects, []);
    assert.equal(out.users, users);
});

test('normalizeData: accepts a document stored as a JSON string', () => {
    const out = normalizeData(JSON.stringify({ tasks: [{ id: 1 }], users: [] }));
    assert.equal(out.tasks.length, 1);
});

test('normalizeData: does not mutate the input', () => {
    const input = { users: [] };
    normalizeData(input);
    assert.deepEqual(input, { users: [] });
});

test('normalizeData: refuses unexpected shapes instead of silently wiping them', () => {
    assert.throws(() => normalizeData([1, 2]), /Unexpected data/);
    assert.throws(() => normalizeData(42), /Unexpected data/);
    assert.throws(() => normalizeData({ tasks: 'oops' }), /"tasks" is not an array/);
});
