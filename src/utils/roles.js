// Account-level roles. Project data access is separate: see utils/access.js.
//
//   owner  — the project leader: the account whose email equals OWNER_EMAIL.
//            Sees all data; the only one who can share projects, create/delete
//            projects, delete tasks, change roles, and clear/reset data.
//   admin  — account administration only (user list, deleting members, team
//            member names). Sees project data only if the Owner shares it.
//   member — sees only the projects shared with them, with View or Edit access.
//
// Stored `user.role` values: 'admin' | 'member', plus legacy 'edit' (a global
// edit role that was replaced by per-project Edit access; it now acts as
// 'member'). 'owner' is never stored: it is derived from OWNER_EMAIL, so the
// Owner is identified by configuration, not by editable data.

const env = require('../config/env');
const { HttpError } = require('./errors');
const { toPublicUser } = require('./records');

const ROLES = Object.freeze({ OWNER: 'owner', ADMIN: 'admin', MEMBER: 'member' });
/** Stored role values accepted on a user record. */
const VALID_ROLES = Object.freeze(['admin', 'member', 'edit']);
/** Roles the Owner may assign. */
const ASSIGNABLE_ROLES = Object.freeze([ROLES.MEMBER, ROLES.ADMIN]);

const ACCOUNT_REMOVED = Object.freeze({
    code: 'ACCOUNT_REMOVED',
    message: 'Your account has been deleted or access has been revoked.',
});

/** Sent to sessions that started before the user's password was reset. */
const PASSWORD_CHANGED = Object.freeze({
    code: 'PASSWORD_CHANGED',
    message: 'Your password was changed. Please sign in again.',
});

/**
 * True when `session` started before the user's sessions were invalidated
 * (`user.sessionsValidAfter`, set by a password reset). Sessions without a
 * start time (`authAt`) predate this check and count as outdated then.
 */
function isSessionOutdated(session, user) {
    if (!user.sessionsValidAfter) return false;
    return !(Number(session.authAt) >= Number(user.sessionsValidAfter));
}

const isValidRole = role => VALID_ROLES.includes(role);
const isOwner = (user, ownerEmail = env.OWNER_EMAIL) => Boolean(user && ownerEmail && user.email === ownerEmail);

/** 'owner' | 'admin' | 'member' — the role every permission check uses. */
function effectiveRole(user, ownerEmail = env.OWNER_EMAIL) {
    if (isOwner(user, ownerEmail)) return ROLES.OWNER;
    return user.role === ROLES.ADMIN ? ROLES.ADMIN : ROLES.MEMBER;
}

/** Owner or Admin: may administer accounts. */
const isAccountAdmin = user => [ROLES.OWNER, ROLES.ADMIN].includes(effectiveRole(user));

/** Public fields for the client, with the effective role. */
function publicUser(user) {
    return { ...toPublicUser(user), role: effectiveRole(user), avatarVersion: user.avatarUpdatedAt || null };
}

/**
 * Re-check, inside an atomic data update, that the acting user still exists
 * and still passes `allowed(actor)`. requireAuth checks when the request starts;
 * this closes the gap where the user is deleted, demoted or loses access while
 * the request is in flight (the compare-and-set write re-runs this check on the
 * latest data, so a stale permission can never be written through).
 * @param {{ users: Array<object> }} data
 * @param {number} actorId
 * @param {(actor: object) => boolean} allowed
 */
function assertActor(data, actorId, allowed, message = 'You do not have permission to do this') {
    const actor = data.users.find(u => u.id === actorId);
    if (!actor) throw new HttpError(401, ACCOUNT_REMOVED.message, ACCOUNT_REMOVED.code);
    if (!allowed(actor)) throw new HttpError(403, message);
    return actor;
}

module.exports = {
    ROLES, VALID_ROLES, ASSIGNABLE_ROLES, ACCOUNT_REMOVED, PASSWORD_CHANGED,
    isValidRole, isOwner, effectiveRole, isAccountAdmin, publicUser, assertActor, isSessionOutdated,
};
