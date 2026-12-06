// Shared error types and helpers for routes and middleware.

/**
 * A failure with a status and a message that is safe to show the client.
 * `code` is an optional machine-readable reason the frontend can act on.
 */
class HttpError extends Error {
    constructor(status, message, code) {
        super(message);
        this.name = 'HttpError';
        this.status = status;
        if (code) this.code = code;
    }
}

/** Raised when an atomic update keeps losing the race to concurrent writers. */
class StoreBusyError extends Error {
    constructor() {
        super('Data store is busy (too many concurrent updates)');
        this.name = 'StoreBusyError';
    }
}

/**
 * Error text that is safe for server logs: Upstash errors echo the command
 * they failed on, which can contain session IDs or whole data documents.
 * @param {unknown} err
 * @returns {string}
 */
function safeErrorMessage(err) {
    const name = err && err.name ? err.name : 'Error';
    const message = err && err.message ? String(err.message) : String(err);
    return `${name}: ${message}`
        .replace(/,?\s*command was:[\s\S]*$/i, '')
        .replace(/sess:[A-Za-z0-9_-]+/g, 'sess:<redacted>')
        .slice(0, 500);
}

/**
 * Send a JSON error response for anything a route handler caught.
 * HttpError -> its own status/message; store contention -> 503; else 500.
 * @param {import('express').Response} res
 * @param {unknown} err
 * @param {string} fallbackMessage generic message for unexpected failures
 */
function sendError(res, err, fallbackMessage) {
    if (err instanceof HttpError)
        return res.status(err.status).json({ success: false, message: err.message, ...(err.code && { code: err.code }) });
    if (err instanceof StoreBusyError) {
        console.error('[TaskFlow] ' + safeErrorMessage(err));
        return res.status(503).json({ success: false, message: 'The server is busy. Please try again.' });
    }
    console.error(`[TaskFlow] ${fallbackMessage}:`, safeErrorMessage(err));
    return res.status(500).json({ success: false, message: fallbackMessage });
}

module.exports = { HttpError, StoreBusyError, safeErrorMessage, sendError };
