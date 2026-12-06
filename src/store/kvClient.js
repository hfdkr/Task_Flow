// Thin key/value client used by jsonStore.js, kvSessionStore.js, and the
// forgot-password reset tokens in auth.routes.js.
//
// Vercel's old "KV" product is deprecated — new Redis databases on Vercel
// now come from the Marketplace (an Upstash Redis integration) instead, and
// depending on how you connect it, it can inject different env var names.
// findRedisEnv() accepts the standard names and any custom integration
// prefix, and talks to Redis via @upstash/redis's REST client.
//
// Locally, with no Redis vars set, this falls back to a tiny JSON-file
// store (data/kv-dev.json) with the same get/set/del/expire shape, so
// `npm run dev` and `npm test` need zero setup. On Vercel there is NO
// fallback: requests fail loudly instead of writing to a throwaway /tmp.

const fs = require('fs');
const path = require('path');

function createFileKv(env = process.env) {
    // Honors DATA_DIR (as the old file store did) so tests can point it at
    // an isolated tmp dir instead of sharing state between test files.
    // Never used on Vercel: there, a missing Redis config is a hard error
    // (see createKv) because /tmp is per-instance and wiped on cold start.
    const defaultDir = path.join(__dirname, '..', '..', 'data');
    const dataDir = env.DATA_DIR || defaultDir;
    const file = path.join(dataDir, 'kv-dev.json');

    function load() {
        if (!fs.existsSync(file)) return {};
        try { return JSON.parse(fs.readFileSync(file, 'utf-8')); } catch { return {}; }
    }
    function save(store) {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, JSON.stringify(store, null, 2));
    }

    return {
        async get(key) {
            const store = load();
            const entry = store[key];
            if (!entry) return null;
            if (entry.expiresAt && entry.expiresAt < Date.now()) { delete store[key]; save(store); return null; }
            return entry.value;
        },
        async set(key, value, opts = {}) {
            if (opts.nx && (await this.get(key)) !== null) return null;
            const store = load();
            store[key] = { value, expiresAt: opts.ex ? Date.now() + opts.ex * 1000 : null };
            save(store);
            return 'OK';
        },
        async getdel(key) {
            const value = await this.get(key);
            if (value !== null) await this.del(key);
            return value;
        },
        async incr(key) {
            const store = load();
            const entry = store[key];
            const live  = entry && !(entry.expiresAt && entry.expiresAt < Date.now());
            const value = (live ? Number(entry.value) : 0) + 1;
            store[key]  = { value, expiresAt: live ? entry.expiresAt : null };
            save(store);
            return value;
        },
        async del(key) {
            const store = load();
            delete store[key];
            save(store);
        },
        async expire(key, seconds) {
            const store = load();
            if (store[key]) { store[key].expiresAt = Date.now() + seconds * 1000; save(store); }
        },
        async ping() { return 'PONG'; },
        async getRaw(key) {
            const value = await this.get(key);
            return value === null ? null : JSON.stringify(value);
        },
        // Synchronous read-compare-write, so it is atomic within this process
        // (the file store is only for single-process local dev and tests).
        async compareAndSet(key, expectedRaw, nextRaw) {
            const store = load();
            const entry = store[key];
            const live = entry && !(entry.expiresAt && entry.expiresAt < Date.now());
            const currentRaw = live ? JSON.stringify(entry.value) : null;
            if (currentRaw !== expectedRaw) return 0;
            store[key] = { value: JSON.parse(nextRaw), expiresAt: null };
            save(store);
            return 1;
        },
    };
}

// Atomic compare-and-set, run inside Redis (Upstash supports EVAL).
// Writes ARGV[3] only if the key still holds exactly what the caller read:
//   ARGV[1] = '0' -> caller saw no key;  '1' -> caller saw value ARGV[2].
// Returns 1 if written, 0 if someone else wrote first (caller retries).
const CAS_SCRIPT = `local current = redis.call('GET', KEYS[1])
if ARGV[1] == '0' then
  if current then return 0 end
elseif current ~= ARGV[2] then
  return 0
end
redis.call('SET', KEYS[1], ARGV[3])
return 1`;

function createRedisKv({ url, token }) {
    const { Redis } = require('@upstash/redis');
    const client = new Redis({ url, token });
    // Second client without JSON auto-parsing, so compare-and-set compares
    // the exact stored string rather than a re-serialized copy.
    const raw = new Redis({ url, token, automaticDeserialization: false });
    return {
        get: key => client.get(key),
        set: (key, value, opts) => (opts ? client.set(key, value, opts) : client.set(key, value)),
        getdel: key => client.getdel(key),
        incr: key => client.incr(key),
        del: key => client.del(key),
        expire: (key, seconds) => client.expire(key, seconds),
        ping: () => client.ping(),
        getRaw: key => raw.get(key),
        async compareAndSet(key, expectedRaw, nextRaw) {
            const sawKey = expectedRaw === null;
            const result = await raw.eval(CAS_SCRIPT, [key], [sawKey ? '0' : '1', sawKey ? '' : expectedRaw, nextRaw]);
            return Number(result);
        },
    };
}

// Env var suffixes a Redis REST connection can use. Vercel's Marketplace
// Upstash integration lets you choose a custom prefix when connecting
// (e.g. STORAGE_KV_REST_API_URL), so we match on the suffix and pair each
// URL with the token that has the same prefix. Unprefixed names win.
const URL_TOKEN_SUFFIXES = [
    ['KV_REST_API_URL', 'KV_REST_API_TOKEN'],
    ['UPSTASH_REDIS_REST_URL', 'UPSTASH_REDIS_REST_TOKEN'],
];

const isHttpsUrl = value => typeof value === 'string' && /^https:\/\/\S+$/.test(value.trim());

/**
 * Find a usable Redis REST URL/token pair in `env`. Never logs values.
 * @param {Record<string, string|undefined>} env
 * @returns {{ url: string, token: string, urlKey: string } | null}
 */
function findRedisEnv(env = process.env) {
    const candidates = [];
    for (const key of Object.keys(env)) {
        for (const [urlSuffix, tokenSuffix] of URL_TOKEN_SUFFIXES) {
            if (!key.endsWith(urlSuffix)) continue;
            const prefix   = key.slice(0, key.length - urlSuffix.length);
            const tokenKey = prefix + tokenSuffix;
            if (isHttpsUrl(env[key]) && env[tokenKey]) {
                candidates.push({ prefix, url: env[key].trim(), token: env[tokenKey].trim(), urlKey: key });
            }
        }
    }
    candidates.sort((a, b) => a.prefix.length - b.prefix.length || a.urlKey.localeCompare(b.urlKey));
    if (!candidates.length) return null;
    const { url, token, urlKey } = candidates[0];
    return { url, token, urlKey };
}

// Names (never values) of anything that looks Redis-related, to make a
// misconfigured integration diagnosable from the runtime logs.
function redisLikeEnvNames(env) {
    return Object.keys(env).filter(k => /REDIS|UPSTASH|(^|_)KV_/.test(k)).sort();
}

function createUnavailableKv(message) {
    const fail = async () => { throw new Error(message); };
    return { get: fail, set: fail, getdel: fail, incr: fail, del: fail, expire: fail, ping: fail, getRaw: fail, compareAndSet: fail };
}

/**
 * Build the KV client for the given environment.
 * On Vercel (or with REQUIRE_REDIS=true) a missing Redis config is an error:
 * falling back to /tmp would give every function instance its own throwaway
 * copy of users, tasks and sessions — accounts "disappear" and data fails to load.
 * @param {Record<string, string|undefined>} env
 */
function createKv(env = process.env) {
    const quiet    = env.NODE_ENV === 'test';
    const redisEnv = findRedisEnv(env);

    if (redisEnv) {
        if (!quiet) console.info(`[TaskFlow] Storage: Redis (via ${redisEnv.urlKey})`);
        return {
            kv: createRedisKv(redisEnv),
            storageInfo: { backend: 'redis', source: redisEnv.urlKey },
        };
    }

    const names = redisLikeEnvNames(env);
    const hint  = `Looked for *KV_REST_API_URL + *KV_REST_API_TOKEN or *UPSTASH_REDIS_REST_URL + *UPSTASH_REDIS_REST_TOKEN (HTTPS REST URL). ` +
        `Redis-related env var names present: ${names.length ? names.join(', ') : 'none'}.`;

    if (env.VERCEL || env.REQUIRE_REDIS === 'true') {
        const message = 'Redis is not configured for this deployment. ' + hint +
            ' Connect the Upstash integration to this environment in Vercel and redeploy.';
        if (!quiet) console.error('[TaskFlow] ✖ ' + message);
        return { kv: createUnavailableKv(message), storageInfo: { backend: 'unavailable', source: null } };
    }

    if (!quiet) console.warn('[TaskFlow] ⚠ No Redis env vars found — using a local JSON-file store (data/kv-dev.json) for development only. ' + hint);
    return { kv: createFileKv(env), storageInfo: { backend: 'file', source: null } };
}

const { kv, storageInfo } = createKv(process.env);

module.exports = { kv, storageInfo, createKv, findRedisEnv, createFileKv, CAS_SCRIPT };
