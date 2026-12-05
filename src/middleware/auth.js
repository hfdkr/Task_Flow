const { readUsers } = require('../store/jsonStore');
const { sendError } = require('../utils/errors');
const { toPublicUser } = require('../utils/records');

const VALID_ROLES = ['admin', 'member'];

const unauthorized = res => res.status(401).json({ success: false, message: 'Unauthorized' });

/**
 * Requires a logged-in user that STILL exists with a valid role. The user is
 * re-read from storage on every request, so deleting a user or changing a
 * role takes effect immediately instead of when the session expires.
 * Sets req.currentUser (public fields only) for the route handlers.
 */
async function requireAuth(req, res, next) {
    if (!req.session || !req.session.userId) return unauthorized(res);
    let user;
    try {
        user = (await readUsers()).find(u => u.id === req.session.userId);
    } catch (err) {
        return sendError(res, err, 'Could not verify your session');
    }
    if (!user) {
        req.session.destroy(() => {});
        return unauthorized(res);
    }
    if (!VALID_ROLES.includes(user.role))
        return res.status(403).json({ success: false, message: 'Your account role is not valid. Contact an admin.' });
    // Keep the session's cached copy current (only written back when it changed).
    if (req.session.userRole !== user.role) req.session.userRole = user.role;
    req.currentUser = toPublicUser(user);
    next();
}

/** Must run after requireAuth: checks the role loaded from storage, not the session. */
function requireAdmin(req, res, next) {
    if (req.currentUser && req.currentUser.role === 'admin') return next();
    res.status(403).json({ success: false, message: 'Admin access required' });
}

module.exports = { requireAuth, requireAdmin, VALID_ROLES };
