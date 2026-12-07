// Session creation shared by every sign-in method (password, Google, Apple),
// so they all get the same protections.

const rateLimit = require('express-rate-limit');
const { trackSession } = require('../store/userSessions');

// New session ID on every login/registration (prevents session fixation),
// then store the identity on the fresh session and index it under the user,
// so deleting the user can destroy all of their sessions at once.
function startSession(req, user) {
    return new Promise((resolve, reject) => {
        req.session.regenerate(err => {
            if (err) return reject(err);
            req.session.userId      = user.id;
            req.session.userName    = user.name;
            req.session.userEmail   = user.email;
            req.session.userRole    = user.role;
            req.session.userCreated = user.createdAt;
            req.session.authAt      = Date.now(); // compared with user.sessionsValidAfter
            trackSession(user.id, req.sessionID).then(resolve, reject);
        });
    });
}

const authLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 20,
    standardHeaders: true,
    legacyHeaders: false,
    message: { success: false, message: 'Too many attempts. Please try again later.' },
});

module.exports = { startSession, authLimiter };
