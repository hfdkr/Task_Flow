// Index of which session ids belong to which user, so deleting a user can
// revoke every one of their sessions (all devices/browsers) immediately.
//
// Key: `usersess:<userId>` -> array of session ids (most recent last).
//
// Revoking replaces each session with a tombstone `{ cookie, revoked: CODE }`
// that carries no identity: it can no longer authenticate anything, and the
// next request on it is told *why* (so the UI can explain the sign-out) before
// the tombstone is destroyed. A plain destroy would make the deleted user look
// like an ordinary logged-out visitor.
//
// This index is a best-effort accelerator, not the security boundary: every
// protected request also re-reads the user from storage (middleware/auth.js),
// so a session the index missed (two logins racing, or a session created
// before this index existed) is still rejected on its next request.

const { kv: defaultKv } = require('./kvClient');

const INDEX_PREFIX = 'usersess:';
const MAX_TRACKED_SESSIONS = 50;            // per user; oldest dropped first
const INDEX_TTL_SECONDS = 2 * 24 * 60 * 60; // > session lifetime (24h), refreshed on every login

const indexKey = userId => `${INDEX_PREFIX}${userId}`;

const callStore = (store, method, ...args) =>
    new Promise((resolve, reject) => store[method](...args, (err, value) => (err ? reject(err) : resolve(value))));

/**
 * @param {object} [kv]
 */
function createUserSessions(kv = defaultKv) {
    /** Remember that `sessionId` belongs to `userId`. */
    async function trackSession(userId, sessionId) {
        const current = await kv.get(indexKey(userId));
        const list = Array.isArray(current) ? current : [];
        const next = [...list.filter(id => id !== sessionId), sessionId].slice(-MAX_TRACKED_SESSIONS);
        await kv.set(indexKey(userId), next, { ex: INDEX_TTL_SECONDS });
    }

    /**
     * Revoke every tracked session of `userId`, then drop the index.
     * A session is only touched if it still belongs to `userId`, so another
     * user's session can never be affected. Returns how many were revoked.
     * @param {number} userId
     * @param {import('express-session').Store} sessionStore
     * @param {string} reasonCode
     */
    async function revokeUserSessions(userId, sessionStore, reasonCode) {
        const current = await kv.get(indexKey(userId));
        const ids = Array.isArray(current) ? current : [];
        let revoked = 0;
        for (const sid of ids) {
            const sess = await callStore(sessionStore, 'get', sid);
            if (!sess || sess.userId !== userId) continue;
            await callStore(sessionStore, 'set', sid, { cookie: sess.cookie, revoked: reasonCode });
            revoked++;
        }
        await kv.del(indexKey(userId));
        return revoked;
    }

    return { trackSession, revokeUserSessions };
}

module.exports = { ...createUserSessions(), createUserSessions, indexKey };
