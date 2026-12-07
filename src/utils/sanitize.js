function sanitize(str) {
    if (typeof str !== 'string') return str;
    return str
        .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;').replace(/'/g, '&#x27;');
}

// RFC 5321 caps a forward-path at 254 characters.
const MAX_EMAIL_LENGTH = 254;

// Plain addresses only: no quoting, comments, display names or address lists
// (<>()[]\,;:" and whitespace). Those are what mail address parsers
// misinterpret, so they are refused before any address reaches the mailer.
const EMAIL_PATTERN = /^[^\s@<>()[\]\\,;:"]+@[^\s@<>()[\]\\,;:"]+\.[^\s@<>()[\]\\,;:"]+$/;

function isValidEmail(email) {
    return typeof email === 'string' && email.length <= MAX_EMAIL_LENGTH && EMAIL_PATTERN.test(email);
}

/**
 * The one canonical form of an email address used for storage and lookups:
 * surrounding whitespace removed, lower-cased. Non-strings become ''.
 * @param {unknown} email
 * @returns {string}
 */
function normalizeEmail(email) {
    return typeof email === 'string' ? email.trim().toLowerCase() : '';
}

module.exports = { sanitize, isValidEmail, normalizeEmail, MAX_EMAIL_LENGTH };
