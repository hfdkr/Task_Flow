const { safeErrorMessage } = require('../utils/errors');

/** JSON 404 for unknown /api routes (instead of falling through to HTML). */
function apiNotFound(req, res) {
    res.status(404).json({ success: false, message: 'Not found' });
}

/**
 * Last-resort error handler. Replaces Express's default HTML error page,
 * which (outside production) shows stack traces, file paths and — for
 * session-store failures — the session key. Clients only get a generic
 * JSON message; the server log gets a redacted one-line description.
 */
function errorHandler(err, req, res, next) {
    if (res.headersSent) return next(err); // let Express close the half-sent response
    const status = Number(err && (err.status || err.statusCode));
    if (status >= 400 && status < 500) {
        const message = err.type === 'entity.parse.failed' ? 'Invalid JSON in request body' : 'Bad request';
        return res.status(status).json({ success: false, message });
    }
    console.error(`[TaskFlow] Request failed: ${req.method} ${req.path} —`, safeErrorMessage(err));
    res.status(500).json({ success: false, message: 'Something went wrong. Please try again.' });
}

module.exports = { apiNotFound, errorHandler };
