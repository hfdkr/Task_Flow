// Require this FIRST in any test that loads src/ code.
// Tests must NEVER talk to a real Redis: kvClient picks Redis whenever any
// *KV_REST_API_URL / *UPSTASH_REDIS_REST_URL variable is present, so strip every
// Redis-looking variable and point the file store at a fresh temp directory.
const fs = require('fs');
const os = require('os');
const path = require('path');

for (const key of Object.keys(process.env)) {
    if (/REDIS|UPSTASH|(^|_)KV_/.test(key)) delete process.env[key];
}
delete process.env.VERCEL;
delete process.env.REQUIRE_REDIS;
// Never send real email from tests, even if the developer's shell has a key.
delete process.env.RESEND_API_KEY;
delete process.env.RESEND_FROM_EMAIL;
// The workspace Owner is whatever the test file chose (TEST_OWNER_EMAIL),
// never the developer's own OWNER_EMAIL.
process.env.OWNER_EMAIL = process.env.TEST_OWNER_EMAIL || '';

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'taskflow-test-'));
process.env.SESSION_SECRET = 'test-secret';
process.env.NODE_ENV = 'test';
