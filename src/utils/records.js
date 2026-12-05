// Small helpers for records stored in the shared data document.

const PUBLIC_USER_FIELDS = ['id', 'name', 'email', 'role', 'createdAt'];

/**
 * The only user fields ever sent to a client. Allow-list, so new sensitive
 * fields (password hash, security answer, ...) are never leaked by default.
 * @param {Record<string, unknown>} user
 */
function toPublicUser(user) {
    return Object.fromEntries(PUBLIC_USER_FIELDS.filter(k => user[k] !== undefined).map(k => [k, user[k]]));
}

/**
 * A numeric id that is unique within `items`. Keeps the existing
 * Date.now()-style ids, but never collides when two records are created
 * in the same millisecond.
 * @param {Array<{ id?: unknown }>} items
 * @returns {number}
 */
function nextId(items) {
    const maxId = items.reduce((max, item) => Math.max(max, Number(item.id) || 0), 0);
    return Math.max(Date.now(), maxId + 1);
}

module.exports = { toPublicUser, nextId, PUBLIC_USER_FIELDS };
