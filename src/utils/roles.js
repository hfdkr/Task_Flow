// Single source of truth for roles and what each one may do.
//
//   admin  — the one workspace leader: everything, incl. users, roles, members, deletes.
//   edit   — may create/edit tasks (incl. status) and create projects. No admin operations.
//   member — read-only access to the shared workspace (plus their own account).
//
// Roles are stored on the user record (`user.role`). Records written before the
// `edit` role existed only contain 'admin' or 'member', which remain valid.

const { HttpError } = require('./errors');

const ROLES = Object.freeze({ ADMIN: 'admin', EDIT: 'edit', MEMBER: 'member' });
const VALID_ROLES = Object.freeze([ROLES.ADMIN, ROLES.EDIT, ROLES.MEMBER]);
/** Roles an admin may hand out. Admin is never assignable: there is only one. */
const ASSIGNABLE_ROLES = Object.freeze([ROLES.MEMBER, ROLES.EDIT]);
const EDITOR_ROLES = Object.freeze([ROLES.ADMIN, ROLES.EDIT]);
const ADMIN_ONLY = Object.freeze([ROLES.ADMIN]);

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
const canEdit = role => EDITOR_ROLES.includes(role);

/**
 * Re-check, inside an atomic data update, that the acting user still exists
 * and still has one of `allowedRoles`. requireAuth checks this when the request
 * starts; this closes the gap where the user is deleted or demoted while their
 * request is still in flight (the compare-and-set write then re-runs this check
 * on the latest data, so a stale permission can never be written through).
 * @param {{ users: Array<{ id: number, role: string }> }} data
 * @param {number} actorId
 * @param {readonly string[]} allowedRoles
 */
function assertActor(data, actorId, allowedRoles) {
    const actor = data.users.find(u => u.id === actorId);
    if (!actor) throw new HttpError(401, ACCOUNT_REMOVED.message, ACCOUNT_REMOVED.code);
    if (!allowedRoles.includes(actor.role)) throw new HttpError(403, 'You do not have permission to do this');
    return actor;
}

module.exports = { ROLES, VALID_ROLES, ASSIGNABLE_ROLES, EDITOR_ROLES, ADMIN_ONLY, ACCOUNT_REMOVED, PASSWORD_CHANGED, isValidRole, canEdit, assertActor, isSessionOutdated };
