const { test } = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');
const app = require('./testApp');
const { findRedisEnv, createKv } = require('../src/store/kvClient');

const URL_A = 'https://example-a.upstash.io';
const URL_B = 'https://example-b.upstash.io';

test('findRedisEnv: detects the standard Vercel KV names', () => {
    const found = findRedisEnv({ KV_REST_API_URL: URL_A, KV_REST_API_TOKEN: 't' });
    assert.equal(found.url, URL_A);
    assert.equal(found.urlKey, 'KV_REST_API_URL');
});

test('findRedisEnv: detects the standard Upstash names', () => {
    const found = findRedisEnv({ UPSTASH_REDIS_REST_URL: URL_A, UPSTASH_REDIS_REST_TOKEN: 't' });
    assert.equal(found.urlKey, 'UPSTASH_REDIS_REST_URL');
});

test('findRedisEnv: detects a custom integration prefix (e.g. STORAGE_)', () => {
    const found = findRedisEnv({ STORAGE_KV_REST_API_URL: URL_A, STORAGE_KV_REST_API_TOKEN: 't' });
    assert.ok(found, 'prefixed vars should be detected');
    assert.equal(found.urlKey, 'STORAGE_KV_REST_API_URL');
    assert.equal(found.token, 't');
});

test('findRedisEnv: prefers unprefixed names over prefixed ones', () => {
    const found = findRedisEnv({
        AAA_KV_REST_API_URL: URL_B, AAA_KV_REST_API_TOKEN: 'b',
        KV_REST_API_URL: URL_A, KV_REST_API_TOKEN: 'a',
    });
    assert.equal(found.urlKey, 'KV_REST_API_URL');
});

test('findRedisEnv: ignores a URL without its token, and the read-only token', () => {
    assert.equal(findRedisEnv({ KV_REST_API_URL: URL_A, KV_REST_API_READ_ONLY_TOKEN: 'ro' }), null);
});

test('findRedisEnv: ignores non-HTTPS URLs (a TCP redis:// URL is not a REST URL)', () => {
    assert.equal(findRedisEnv({ KV_REST_API_URL: 'rediss://default:x@host:6379', KV_REST_API_TOKEN: 't' }), null);
});

test('createKv: on Vercel without Redis vars, refuses to fall back to /tmp', async () => {
    const { kv, storageInfo } = createKv({ VERCEL: '1', NODE_ENV: 'test' });
    assert.equal(storageInfo.backend, 'unavailable');
    await assert.rejects(() => kv.get('anything'), /Redis is not configured/);
    await assert.rejects(() => kv.set('anything', 1), /Redis is not configured/);
});

test('createKv: locally without Redis vars, uses the file store', () => {
    const { storageInfo } = createKv({ NODE_ENV: 'test' });
    assert.equal(storageInfo.backend, 'file');
});

test('createKv: with Redis vars, uses Redis and reports the source var name only', () => {
    const { storageInfo } = createKv({ NODE_ENV: 'test', STORAGE_KV_REST_API_URL: URL_A, STORAGE_KV_REST_API_TOKEN: 'secret-token' });
    assert.equal(storageInfo.backend, 'redis');
    assert.equal(storageInfo.source, 'STORAGE_KV_REST_API_URL');
    assert.ok(!JSON.stringify(storageInfo).includes('secret-token'), 'token must never be exposed');
});

test('file store compareAndSet: writes only when the caller saw the current value', async () => {
    const fs = require('fs'), os = require('os'), path = require('path');
    const { createFileKv } = require('../src/store/kvClient');
    const kv = createFileKv({ DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'taskflow-cas-')) });
    assert.equal(await kv.getRaw('k'), null);
    assert.equal(await kv.compareAndSet('k', null, '{"v":1}'), 1, 'absent -> absent expected: written');
    assert.equal(await kv.compareAndSet('k', null, '{"v":2}'), 0, 'key now exists: refused');
    const raw = await kv.getRaw('k');
    assert.equal(await kv.compareAndSet('k', '{"v":999}', '{"v":3}'), 0, 'stale expected value: refused');
    assert.equal(await kv.compareAndSet('k', raw, '{"v":4,"s":"ü"}'), 1, 'current expected value: written');
    assert.deepEqual(await kv.get('k'), { v: 4, s: 'ü' });
    assert.equal(await kv.ping(), 'PONG');
});

test('unavailable store also refuses ping/getRaw/compareAndSet', async () => {
    const { kv } = createKv({ VERCEL: '1', NODE_ENV: 'test' });
    for (const m of ['ping', 'getRaw', 'compareAndSet']) await assert.rejects(() => kv[m]('k', null, '{}'), /Redis is not configured/);
});

test('GET /api/health reports the storage backend without secrets', async () => {
    const res = await request(app).get('/api/health');
    assert.equal(res.status, 200);
    assert.equal(res.body.status, 'ok');
    assert.equal(res.body.storage, 'file');
    assert.equal(res.body.source, undefined);
});
