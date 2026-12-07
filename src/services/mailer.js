// Outgoing email over SMTP with Nodemailer (Gmail by default: smtp.gmail.com:465, TLS).
//
// Credentials come only from the server environment (SMTP_USER and
// SMTP_APP_PASSWORD); they are never sent to the browser and never written to
// logs or error messages. Nodemailer's own logger/debug output stays off.
//
// Routes call these through the module object (mailer.sendPasswordResetEmail)
// rather than destructuring, so tests can swap in a fake sender.

const nodemailer = require('nodemailer');
const env = require('../config/env');

const SEND_TIMEOUT_MS = 10 * 1000;
const MAX_DETAIL_LENGTH = 200;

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

// Only Nodemailer's structured fields (error code, SMTP reply code and the
// server's reply text) go into the message; the password and user name are
// redacted in case a server ever echoes them back.
function describeSmtpError(err, secrets) {
    const parts = [err && err.code, err && err.responseCode, err && (err.response || err.message)]
        .filter(v => v !== undefined && v !== null && v !== '')
        .map(String);
    let detail = parts.join(' ').replace(/\s+/g, ' ').trim() || 'unknown error';
    for (const secret of secrets) {
        if (secret) detail = detail.split(secret).join('<redacted>');
    }
    return detail.slice(0, MAX_DETAIL_LENGTH);
}

/**
 * @param {{ host: string, port: number, secure: boolean, user: string, pass: string, from: string,
 *           createTransport?: (options: object) => { sendMail: (mail: object) => Promise<{ messageId?: string }> } }} config
 */
function createMailer({ host, port, secure, user, pass, from, createTransport = options => nodemailer.createTransport(options) }) {
    const isConfigured = () => Boolean(host && user && pass && from);
    let transport = null;

    // Created on first use, so an unconfigured server never opens a connection.
    function getTransport() {
        if (!transport) {
            transport = createTransport({
                host,
                port,
                secure,
                auth: { user, pass },
                // Refuse to downgrade: on 587 (secure=false) STARTTLS is mandatory.
                requireTLS: !secure,
                connectionTimeout: SEND_TIMEOUT_MS,
                greetingTimeout: SEND_TIMEOUT_MS,
                socketTimeout: SEND_TIMEOUT_MS,
                logger: false,
                debug: false,
            });
        }
        return transport;
    }

    async function sendEmail({ to, subject, html, text }) {
        try {
            const info = await getTransport().sendMail({ from, to, subject, html, text });
            return { id: (info && info.messageId) || null };
        } catch (err) {
            throw new EmailDeliveryError(`SMTP send failed: ${describeSmtpError(err, [pass, user])}`);
        }
    }

    async function sendPasswordResetEmail({ to, name, link, expiresInMinutes }) {
        // Raw reset links/tokens are never logged, not even locally: without
        // credentials the email simply isn't sent (set SMTP_USER and
        // SMTP_APP_PASSWORD to test locally).
        if (!isConfigured()) throw new EmailDeliveryError('SMTP is not configured (SMTP_USER / SMTP_APP_PASSWORD)');
        return sendEmail({
            to,
            subject: 'Reset your Task Flow password',
            html: resetEmailHtml(name, link, expiresInMinutes),
            text: resetEmailText(name, link, expiresInMinutes),
        });
    }

    return { isConfigured, sendPasswordResetEmail };
}

const defaultMailer = createMailer(env.SMTP);

module.exports = {
    isConfigured: defaultMailer.isConfigured,
    sendPasswordResetEmail: defaultMailer.sendPasswordResetEmail,
    createMailer,
    EmailDeliveryError,
};
