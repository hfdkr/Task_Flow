const { readUsers } = require('../store/jsonStore');
const { sendError } = require('../utils/errors');
const {
    VALID_ROLES, ROLES, ACCOUNT_REMOVED, PASSWORD_CHANGED, isSessionOutdated, publicUser,
} = require('../utils/roles');

// `code` lets the frontend tell "you are not signed in" apart from other 401s
// (e.g. a wrong current password), which must not sign the user out.
const unauthorized = res => res.status(401).json({ success: false, message: 'Unauthorized', code: 'UNAUTHENTICATED' });
const forbidden = (res, message) => res.status(403).json({ success: false, message });
const sessionEnded = (res, reason) => res.status(401).json({ success: false, message: reason.message, code: reason.code });

/** True for a session tombstoned by user deletion (see store/userSessions.js). */
const isRevokedSession = session => Boolean(session && session.revoked);

/**
 * Requires a logged-in user that STILL exists with a valid role. The user is
 * re-read from storage on every request, so deleting a user, changing a role,
 * or revoking project access takes effect immediately, on existing sessions too.
 * Sets req.currentUser (public fields + effective role) and req.userRecord
 * (the full stored record, server-side only) for the route handlers.
 */
async function requireAuth(req, res, next) {
    if (isRevokedSession(req.session)) {
        req.session.destroy(() => {});
        return sessionEnded(res, ACCOUNT_REMOVED);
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
        return sessionEnded(res, ACCOUNT_REMOVED);
    }
    if (isSessionOutdated(req.session, user)) {
        req.session.destroy(() => {});
        return sessionEnded(res, PASSWORD_CHANGED);
    }
    if (!VALID_ROLES.includes(user.role))
        return forbidden(res, 'Your account role is not valid. Contact the owner.');
    // Keep the session's cached copy current (only written back when it changed).
    if (req.session.userRole !== user.role) req.session.userRole = user.role;
    req.currentUser = publicUser(user);
    req.userRecord = user;
    next();
}

/** Owner only. Must run after requireAuth (role comes from storage, not the session). */
function requireOwner(req, res, next) {
    if (req.currentUser && req.currentUser.role === ROLES.OWNER) return next();
    forbidden(res, 'Only the workspace owner can do this');
}

/** Owner or Admin. Must run after requireAuth. */
function requireAccountAdmin(req, res, next) {
    if (req.currentUser && [ROLES.OWNER, ROLES.ADMIN].includes(req.currentUser.role)) return next();
    forbidden(res, 'Admin access required');
}

module.exports = { requireAuth, requireOwner, requireAccountAdmin, isRevokedSession, VALID_ROLES };
