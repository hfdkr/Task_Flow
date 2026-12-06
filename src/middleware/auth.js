const { readUsers } = require('../store/jsonStore');
const { sendError } = require('../utils/errors');
const { toPublicUser } = require('../utils/records');
const { VALID_ROLES, ROLES, ACCOUNT_REMOVED, PASSWORD_CHANGED, canEdit, isSessionOutdated } = require('../utils/roles');

// `code` lets the frontend tell "you are not signed in" apart from other 401s
// (e.g. a wrong current password), which must not sign the user out.
const unauthorized = res => res.status(401).json({ success: false, message: 'Unauthorized', code: 'UNAUTHENTICATED' });
const forbidden = (res, message) => res.status(403).json({ success: false, message });
const sessionEnded = (res, reason) => res.status(401).json({ success: false, message: reason.message, code: reason.code });
const accountRemoved = res => sessionEnded(res, ACCOUNT_REMOVED);

/** True for a session tombstoned by user deletion (see store/userSessions.js). */
const isRevokedSession = session => Boolean(session && session.revoked);

/**
 * Requires a logged-in user that STILL exists with a valid role. The user is
 * re-read from storage on every request, so deleting a user or changing a
 * role takes effect immediately instead of when the session expires.
 * Sets req.currentUser (public fields only) for the route handlers.
 */
async function requireAuth(req, res, next) {
    if (isRevokedSession(req.session)) {
        req.session.destroy(() => {});
        return accountRemoved(res);
    }
    if (!req.session || !req.session.userId) return unauthorized(res);
    let user;
    try {
        user = (await readUsers()).find(u => u.id === req.session.userId);
    } catch (err) {
        return sendError(res, err, 'Could not verify your session');
    }
    if (!user) {
        req.session.destroy(() => {});
        return accountRemoved(res);
    }
    if (isSessionOutdated(req.session, user)) {
        req.session.destroy(() => {});
        return sessionEnded(res, PASSWORD_CHANGED);
    }
    if (!VALID_ROLES.includes(user.role))
        return forbidden(res, 'Your account role is not valid. Contact an admin.');
    // Keep the session's cached copy current (only written back when it changed).
    if (req.session.userRole !== user.role) req.session.userRole = user.role;
    req.currentUser = toPublicUser(user);
    next();
}

/** Must run after requireAuth: checks the role loaded from storage, not the session. */
function requireAdmin(req, res, next) {
    if (req.currentUser && req.currentUser.role === ROLES.ADMIN) return next();
    forbidden(res, 'Admin access required');
}

/** Admin or Edit. Must run after requireAuth. */
function requireEditor(req, res, next) {
    if (req.currentUser && canEdit(req.currentUser.role)) return next();
    forbidden(res, 'Edit access required');
}

module.exports = { requireAuth, requireAdmin, requireEditor, isRevokedSession, VALID_ROLES };
