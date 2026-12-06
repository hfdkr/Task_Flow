// Outgoing email through Resend's HTTPS API (https://resend.com/docs/api-reference/emails/send-email).
//
// Uses the built-in fetch, so no extra dependency. The API key comes only from
// the server environment (RESEND_API_KEY); it is never sent to the browser and
// never written to logs or error messages.
//
// Routes call these through the module object (mailer.sendPasswordResetEmail)
// rather than destructuring, so tests can swap in a fake sender.

const env = require('../config/env');
const { safeErrorMessage } = require('../utils/errors');

const RESEND_ENDPOINT = 'https://api.resend.com/emails';
const SEND_TIMEOUT_MS = 10 * 1000;

/** A send failure whose message is safe to log (no key, no link, no token). */
class EmailDeliveryError extends Error {
    constructor(message) {
        super(message);
        this.name = 'EmailDeliveryError';
    }
}

function resetEmailHtml(name, link, minutes) {
    // `name` is stored HTML-escaped already (see utils/sanitize.js) and
    // `link` is our own URL with a hex token, so both are safe to embed.
    return `
<div style="font-family:Arial,Helvetica,sans-serif;max-width:480px;margin:0 auto;padding:24px;color:#1f2937">
  <h2 style="margin:0 0 16px">Reset your Task Flow password</h2>
  <p>Hi ${name},</p>
  <p>We received a request to reset the password for your Task Flow account. Click the button below to choose a new one.</p>
  <p style="text-align:center;margin:28px 0">
    <a href="${link}" style="background:#6c8fff;color:#fff;text-decoration:none;padding:12px 24px;border-radius:10px;font-weight:bold;display:inline-block">Set a new password</a>
  </p>
  <p style="font-size:13px;color:#6b7280">This link expires in ${minutes} minutes and can only be used once. Resetting your password signs you out on every device.</p>
  <p style="font-size:13px;color:#6b7280">If you didn't ask for this, you can ignore this email — your password won't change.</p>
  <p style="font-size:12px;color:#9ca3af;word-break:break-all">If the button doesn't work, paste this link into your browser:<br>${link}</p>
</div>`;
}

// Reverses utils/sanitize.js for the plain-text part of an email.
function unescapeHtml(str) {
    return String(str)
        .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
        .replace(/&#x27;/g, "'").replace(/&amp;/g, '&');
}

function resetEmailText(name, link, minutes) {
    return `Hi ${unescapeHtml(name)},\n\nOpen this link to choose a new Task Flow password:\n${link}\n\n` +
        `It expires in ${minutes} minutes and can only be used once. Resetting your password signs you out on every device.\n` +
        `If you didn't ask for this, ignore this email — your password won't change.`;
}

/**
 * @param {{ apiKey: string, from: string, fetchImpl?: typeof fetch }} config
 */
function createMailer({ apiKey, from, fetchImpl = (...args) => fetch(...args) }) {
    const isConfigured = () => Boolean(apiKey);

    async function sendEmail({ to, subject, html, text }) {
        let res;
        try {
            res = await fetchImpl(RESEND_ENDPOINT, {
                method: 'POST',
                headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
                body: JSON.stringify({ from, to: [to], subject, html, text }),
                signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
            });
        } catch (err) {
            throw new EmailDeliveryError(`Resend request failed: ${safeErrorMessage(err)}`);
        }
        if (!res.ok) {
            // Resend's error body has { name, message }; it never echoes the key.
            let detail = '';
            try { const body = await res.json(); detail = `${body.name || ''} ${body.message || ''}`.trim(); } catch { /* non-JSON error body */ }
            throw new EmailDeliveryError(`Resend rejected the email: HTTP ${res.status}${detail ? ` (${detail.slice(0, 200)})` : ''}`);
        }
        const body = await res.json().catch(() => ({}));
        return { id: body.id || null };
    }

    async function sendPasswordResetEmail({ to, name, link, expiresInMinutes }) {
        // Raw reset links/tokens are never logged, not even locally: without a
        // key the email simply isn't sent (set RESEND_API_KEY to test locally).
        if (!isConfigured()) throw new EmailDeliveryError('RESEND_API_KEY is not set');
        return sendEmail({
            to,
            subject: 'Reset your Task Flow password',
            html: resetEmailHtml(name, link, expiresInMinutes),
            text: resetEmailText(name, link, expiresInMinutes),
        });
    }

    return { isConfigured, sendPasswordResetEmail };
}

const defaultMailer = createMailer({ apiKey: env.RESEND_API_KEY, from: env.RESEND_FROM_EMAIL });

module.exports = {
    isConfigured: defaultMailer.isConfigured,
    sendPasswordResetEmail: defaultMailer.sendPasswordResetEmail,
    createMailer,
    EmailDeliveryError,
    RESEND_ENDPOINT,
};
