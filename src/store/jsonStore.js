// Data store — one JSON document in Redis (Upstash) under DATA_KEY.
//
// Vercel functions have no persistent disk, so the whole dataset lives in a
// single Redis key. Locally with no Redis env vars, kvClient falls back to
// data/kv-dev.json. The key and the document's shape are unchanged from the
// earlier versions; only the way it is written changed:
//
// Writes go through updateData(), which uses optimistic concurrency:
// read the document, apply a pure change function, and write it back with an
// atomic compare-and-set that only succeeds if nobody else wrote in between.
// On a conflict it re-reads and re-applies the change. This replaces the old
// read-modify-write that let simultaneous requests overwrite each other.

const { kv: defaultKv } = require('./kvClient');
const { StoreBusyError, safeErrorMessage } = require('../utils/errors');

const DATA_KEY = 'taskflow:data';
const COLLECTIONS = ['tasks', 'members', 'projects', 'users'];
const MAX_UPDATE_ATTEMPTS = 30;
const MAX_BACKOFF_MS = 150;

/**
 * Turn whatever is stored at DATA_KEY into a dataset with every collection
 * present. Returns a new object (input is not mutated). Throws on any
 * unexpected shape rather than defaulting it — defaulting would make the
 * next write silently overwrite real data.
 * @param {unknown} raw
 * @returns {{ tasks: any[], members: any[], projects: any[], users: any[] }}
 */
function normalizeData(raw) {
    if (raw === null || raw === undefined) return { tasks: [], members: [], projects: [], users: [] };
    const data = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (typeof data !== 'object' || data === null || Array.isArray(data))
        throw new Error(`Unexpected data at "${DATA_KEY}" — refusing to use or overwrite it`);
    const out = { ...data };
    for (const name of COLLECTIONS) {
        if (out[name] === undefined || out[name] === null) out[name] = [];
        else if (!Array.isArray(out[name]))
            throw new Error(`Unexpected data at "${DATA_KEY}": "${name}" is not an array — refusing to overwrite it`);
    }
    return out;
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
// Full jitter, growing per attempt, so competing instances spread out.
const backoffMs = attempt => Math.random() * Math.min(MAX_BACKOFF_MS, 5 * 2 ** attempt);

/**
 * @param {{ getRaw: Function, compareAndSet: Function }} kv
 * @param {{ maxAttempts?: number }} [options]
 */
function createStore(kv, { maxAttempts = MAX_UPDATE_ATTEMPTS } = {}) {
    async function readRaw() {
        try {
            return await kv.getRaw(DATA_KEY);
        } catch (err) {
            console.error('[TaskFlow] Storage read failed:', safeErrorMessage(err));
            throw err;
        }
    }

    function parse(raw) {
        try {
            return normalizeData(raw === null || raw === undefined ? null : JSON.parse(raw));
        } catch (err) {
            console.error('[TaskFlow] Stored data is unreadable:', safeErrorMessage(err));
            throw err;
        }
    }

    // Reading never writes: a missing document just means "empty".
    async function readData() {
        return parse(await readRaw());
    }

    /**
     * Atomically change the shared document.
     * `mutate(current)` must be fast and side-effect free (it may run more
     * than once) and return `{ data, result }` without modifying `current`.
     * Returning `data === current` means "nothing to change" (no write).
     * Throwing from `mutate` aborts without writing; the error propagates.
     * @template T
     * @param {(current: ReturnType<typeof normalizeData>) => { data: object, result?: T }} mutate
     * @returns {Promise<T>}
     */
    async function updateData(mutate) {
        for (let attempt = 1; attempt <= maxAttempts; attempt++) {
            const raw = await readRaw();
            const current = parse(raw);
            const { data, result } = mutate(current);
            if (data === current) return result;
            let written;
            try {
                written = await kv.compareAndSet(DATA_KEY, raw === undefined ? null : raw, JSON.stringify(normalizeData(data)));
            } catch (err) {
                console.error('[TaskFlow] Storage write failed:', safeErrorMessage(err));
                throw err;
            }
            if (written === 1) return result;
            await sleep(backoffMs(attempt));
        }
        throw new StoreBusyError();
    }

    return {
        readData,
        updateData,
        readTasks:    async () => (await readData()).tasks,
        readMembers:  async () => (await readData()).members,
        readProjects: async () => (await readData()).projects,
        readUsers:    async () => (await readData()).users,
    };
}

module.exports = {
    ...createStore(defaultKv),
    createStore,
    normalizeData,
    DATA_KEY,
};
