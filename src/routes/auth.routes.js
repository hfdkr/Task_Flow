const express = require('express');
const bcrypt = require('bcrypt');
const crypto = require('crypto');
const rateLimit = require('express-rate-limit');
const { kv } = require('../store/kvClient');
const env = require('../config/env');
const mailer = require('../services/mailer');
const { sanitize, isValidEmail, normalizeEmail } = require('../utils/sanitize');
const { HttpError, sendError } = require('../utils/errors');
const { nextId } = require('../utils/records');
const { readUsers, updateData } = require('../store/jsonStore');
const { ACCOUNT_REMOVED, PASSWORD_CHANGED, isSessionOutdated, publicUser } = require('../utils/roles');
const { safeErrorMessage } = require('../utils/errors');
const { isRevokedSession } = require('../middleware/auth');
const { startSession, authLimiter } = require('../services/authSession');
const { requireHuman } = require('../services/turnstile');
const { linkedProviders } = require('../services/oauthAccounts');

const router = express.Router();

const INVALID_LOGIN_MESSAGE = 'Invalid email or password';
const isNonEmptyString = v => typeof v === 'string' && v.trim() !== '';

// Compared against when the email is unknown, so a login attempt takes about
// as long whether or not the account exists (no timing-based enumeration).
let dummyHashPromise;
const dummyHash = () => (dummyHashPromise ||= bcrypt.hash('taskflow-timing-equalizer', env.SALT_ROUNDS));

// Sign-up and sign-in also require Cloudflare Turnstile when it is configured
// (services/turnstile.js); the check runs before any password hashing.
router.post('/register', authLimiter, requireHuman('register'), async (req, res) => {
    try {
        const { name, email, password, securityQuestion, securityAnswer } = req.body;
        if (!isNonEmptyString(name))                              return res.status(400).json({ success: false, message: 'Name is required' });
        const emailLower = normalizeEmail(email);
        if (!isValidEmail(emailLower))                            return res.status(400).json({ success: false, message: 'Valid email is required' });
        if (typeof password !== 'string' || password.length < 6) return res.status(400).json({ success: false, message: 'Password must be at least 6 characters' });
        if (!isNonEmptyString(securityQuestion)) return res.status(400).json({ success: false, message: 'Please choose a security question' });
        if (!isNonEmptyString(securityAnswer))   return res.status(400).json({ success: false, message: 'Please answer your security question' });

        const DUPLICATE  = 'An account with this email already exists';
        // Cheap early exit before hashing; re-checked atomically below.
        if ((await readUsers()).some(u => u.email === emailLower)) return res.status(409).json({ success: false, message: DUPLICATE });

        const hash       = await bcrypt.hash(password, env.SALT_ROUNDS);
        const answerHash = await bcrypt.hash(securityAnswer.trim().toLowerCase(), env.SALT_ROUNDS);
        const cleanName  = sanitize(name.trim());
        const user = await updateData(d => {
            if (d.users.some(u => u.email === emailLower)) throw new HttpError(409, DUPLICATE);
            const newUser = {
                id: nextId(d.users), name: cleanName, email: emailLower,
                password: hash, securityQuestion: sanitize(securityQuestion.trim()),
                securityAnswer: answerHash,
                // Decided inside the atomic update: exactly one first admin.
                role: d.users.length === 0 ? 'admin' : 'member',
                createdAt: new Date().toISOString(),
            };
            const hasMember = d.members.some(m => m.name.toLowerCase().trim() === cleanName.toLowerCase());
            const members   = hasMember ? d.members : [...d.members, { id: nextId(d.members), name: cleanName }];
            return { data: { ...d, users: [...d.users, newUser], members }, result: newUser };
        });

        await startSession(req, user);
        res.status(201).json({ success: true, user: publicUser(user) });
    } catch (err) { sendError(res, err, 'Registration failed'); }
});

router.post('/login', authLimiter, requireHuman('login'), async (req, res) => {
    try {
        const { email, password } = req.body;
        if (!isNonEmptyString(email) || typeof password !== 'string' || !password)
            return res.status(400).json({ success: false, message: 'Email and password are required' });
        const emailLower = normalizeEmail(email);
        const user  = (await readUsers()).find(u => u.email === emailLower);
        const match = await bcrypt.compare(password, user ? user.password : await dummyHash());
        // Same status and message for "no such email" and "wrong password".
        if (!user || !match) return res.status(401).json({ success: false, message: INVALID_LOGIN_MESSAGE });
        await startSession(req, user);
        res.json({ success: true, user: publicUser(user) });
    } catch (err) { sendError(res, err, 'Login failed'); }
});

router.post('/logout', (req, res) => {
    req.session.destroy(err => {
        if (err) return sendError(res, err, 'Logout failed');
        res.json({ success: true });
    });
});

// Reflects the user's CURRENT record, so a deleted user is logged out and a
// role change shows up immediately in the UI.
router.get('/me', async (req, res) => {
    const ended = reason => {
        req.session.destroy(() => {});
        return res.json({ authenticated: false, reason: reason.code, message: reason.message });
    };
    if (isRevokedSession(req.session)) return ended(ACCOUNT_REMOVED);
    if (!req.session || !req.session.userId) return res.json({ authenticated: false });
    try {
        const user = (await readUsers()).find(u => u.id === req.session.userId);
        if (!user) return ended(ACCOUNT_REMOVED);
        if (isSessionOutdated(req.session, user)) return ended(PASSWORD_CHANGED);
        res.json({ authenticated: true, user: publicUser(user), linkedProviders: linkedProviders(user) });
    } catch (err) { sendError(res, err, 'Could not check your session'); }
});

// ─── Forgot Password ──────────────────────────────────────────────────────────
// Tokens: 32 random bytes (crypto.randomBytes), sent to the user once, never
// stored or logged raw. Redis holds only `resettoken:<sha256(token)>` ->
// { userId, pwd, expiresAt }:
//   - expiresAt: 15 min for email links, 10 min for the security-question flow.
//     The record itself lives a day longer, only so an expired link can be told
//     apart from a wrong one; it can never be used once expiresAt has passed.
//   - pwd: a fingerprint of the password hash the token was issued against, so
//     once the password changes every other outstanding link stops working.
//   - single use: the reset consumes the record atomically (GETDEL).
// A successful reset also sets user.sessionsValidAfter, which signs the user
// out of every existing session (see middleware/auth.js).
const RESET_TOKEN_TTL_SECONDS = 10 * 60;
const EMAIL_RESET_TTL_SECONDS = 15 * 60;
const RESET_RECORD_GRACE_SECONDS = 24 * 60 * 60;
const EMAIL_RESET_COOLDOWN_SECONDS = 60;
const EMAIL_RESET_DAILY_LIMIT = 5;
const SQ_MAX_FAILURES = 5;
const SQ_LOCKOUT_SECONDS = 15 * 60;
const DAY_SECONDS = 24 * 60 * 60;
const RESET_TOKEN_PATTERN = /^[a-f0-9]{64}$/;
const sha256 = value => crypto.createHash('sha256').update(value).digest('hex');
const resetTokenKey      = token => `resettoken:${sha256(token)}`;
const resetCooldownKey   = email => `resetmail:${email}`;
const resetDailyCountKey = email => `resetmail-day:${email}`;
const sqFailuresKey      = email => `sqfail:${email}`;
const passwordFingerprint = hash => sha256(hash).slice(0, 16);
const EMAIL_SENT_MESSAGE = 'If an account exists with this email, you will receive a password reset link.';
const RESET_INVALID = { code: 'RESET_TOKEN_INVALID', message: 'This reset link is invalid or has already been used. Please request a new one.' };
const RESET_EXPIRED = { code: 'RESET_TOKEN_EXPIRED', message: 'This reset link has expired. Please request a new one.' };

async function issueResetToken(user, ttlSeconds) {
    const token = crypto.randomBytes(32).toString('hex');
    const record = { userId: user.id, pwd: passwordFingerprint(user.password), expiresAt: Date.now() + ttlSeconds * 1000 };
    await kv.set(resetTokenKey(token), record, { ex: ttlSeconds + RESET_RECORD_GRACE_SECONDS });
    return token;
}

// Counter that starts expiring from its first hit (fixed window).
async function bumpCounter(key, windowSeconds) {
    const count = await kv.incr(key);
    if (count === 1) await kv.expire(key, windowSeconds);
    return count;
}

// Per-IP limit. It is held in memory, so on Vercel each function instance
// counts separately — the Redis-backed per-email limits below (1/minute,
// 5/day) are what actually protect an inbox from being flooded.
const resetEmailLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 5,
    standardHeaders: true,
    legacyHeaders: false,
    message: { success: false, message: 'Too many reset requests. Please try again later.' },
});

// Same response for every well-formed email, whether or not an account exists,
// whether or not a limit was hit, and whether or not delivery succeeded.
router.post('/forgot-password/email', resetEmailLimiter, async (req, res) => {
    const generic = () => res.json({ success: true, message: EMAIL_SENT_MESSAGE });
    try {
        const email = normalizeEmail(req.body.email);
        if (!isValidEmail(email)) return res.status(400).json({ success: false, message: 'Please enter a valid email address.' });
        if (!mailer.isConfigured()) {
            // Configuration problem, reported identically for every address.
            console.error('[TaskFlow] Password reset email requested but SMTP is not configured (SMTP_USER / SMTP_APP_PASSWORD).');
            return res.status(503).json({ success: false, message: 'Email reset is temporarily unavailable. Please use your security question instead.' });
        }

        const user = (await readUsers()).find(u => u.email === email);
        if (!user) return generic();

        // At most one email per minute (atomic via NX) and a few per day per address.
        const gotSlot = await kv.set(resetCooldownKey(email), 1, { ex: EMAIL_RESET_COOLDOWN_SECONDS, nx: true });
        if (!gotSlot) return generic();
        if (await bumpCounter(resetDailyCountKey(email), DAY_SECONDS) > EMAIL_RESET_DAILY_LIMIT) return generic();

        const token = await issueResetToken(user, EMAIL_RESET_TTL_SECONDS);
        try {
            await mailer.sendPasswordResetEmail({
                to: user.email,
                name: user.name,
                link: `${env.APP_URL}/#reset=${token}`,
                expiresInMinutes: EMAIL_RESET_TTL_SECONDS / 60,
            });
        } catch (err) {
            // Logged without the link or token. Still the generic answer, so a
            // delivery failure can't be used to tell that the account exists.
            console.error('[TaskFlow] Password reset email could not be sent:', safeErrorMessage(err));
            await kv.del(resetTokenKey(token));
        }
        return generic();
    } catch (err) {
        console.error('[TaskFlow] Password reset request failed:', safeErrorMessage(err));
        res.status(500).json({ success: false, message: 'Something went wrong. Please try again later.' });
    }
});

// The security-question flow must not reveal which emails have accounts.
// For an unknown email (or an account without a question, e.g. one created
// with Google/Apple) it shows a decoy: one of the sign-up questions, picked by
// a keyed hash of the email so the same address always gets the same one.
// Answers to a decoy are always "incorrect", take as long as a real check,
// and count towards the same per-email lockout.
const SIGNUP_QUESTIONS = [
    'What is your favorite car?',
    'What is your favorite color?',
    'What is the name of your first pet?',
    "What is your mother's maiden name?",
    'What city were you born in?',
].map(sanitize); // stored questions are HTML-escaped, so decoys must be too

function decoyQuestion(email) {
    const digest = crypto.createHmac('sha256', env.SESSION_SECRET).update(`sq-decoy:${email}`).digest();
    return SIGNUP_QUESTIONS[digest.readUInt32BE(0) % SIGNUP_QUESTIONS.length];
}

const hasSecurityQuestion = user => Boolean(user && user.securityQuestion && user.securityAnswer);

router.get('/forgot-password/question', authLimiter, async (req, res) => {
    try {
        const email = normalizeEmail(req.query.email);
        if (!isValidEmail(email)) return res.status(400).json({ success: false, message: 'Please enter a valid email address.' });
        const user = (await readUsers()).find(u => u.email === email);
        res.json({ success: true, question: hasSecurityQuestion(user) ? user.securityQuestion : decoyQuestion(email) });
    } catch (err) { res.status(500).json({ success: false, message: 'Something went wrong.' }); }
});

router.post('/forgot-password/verify', authLimiter, async (req, res) => {
    try {
        const email  = normalizeEmail(req.body.email);
        const answer = typeof req.body.answer === 'string' ? req.body.answer.trim().toLowerCase() : '';
        if (!isValidEmail(email) || !answer) return res.status(400).json({ success: false, message: 'Email and answer are required.' });
        // Per-account lockout in KV, so guessing can't be spread across IPs or instances.
        if (Number(await kv.get(sqFailuresKey(email))) >= SQ_MAX_FAILURES)
            return res.status(429).json({ success: false, message: 'Too many wrong answers. Try again in 15 minutes, or reset by email.' });
        const found = (await readUsers()).find(u => u.email === email);
        const user = hasSecurityQuestion(found) ? found : null;
        // Always one bcrypt comparison, so unknown emails take as long as wrong answers.
        const match = await bcrypt.compare(answer, user ? user.securityAnswer : await dummyHash());
        if (!user || !match) {
            await bumpCounter(sqFailuresKey(email), SQ_LOCKOUT_SECONDS);
            return res.status(401).json({ success: false, message: 'Incorrect answer. Please try again.' });
        }
        await kv.del(sqFailuresKey(email));
        const token = await issueResetToken(user, RESET_TOKEN_TTL_SECONDS);
        res.json({ success: true, token });
    } catch (err) { res.status(500).json({ success: false, message: 'Something went wrong.' }); }
});

const resetError = (res, reason) => res.status(400).json({ success: false, message: reason.message, code: reason.code });

router.post('/forgot-password/reset', authLimiter, async (req, res) => {
    try {
        const { token, newPassword } = req.body;
        if (typeof token !== 'string' || typeof newPassword !== 'string' || !token || !newPassword)
            return res.status(400).json({ success: false, message: 'Missing token or new password.' });
        if (newPassword.length < 6) return res.status(400).json({ success: false, message: 'Password must be at least 6 characters.' });
        if (!RESET_TOKEN_PATTERN.test(token)) return resetError(res, RESET_INVALID);

        // GETDEL reads and consumes the token atomically, so a link can't be used twice.
        const entry = await kv.getdel(resetTokenKey(token));
        if (!entry) return resetError(res, RESET_INVALID);
        if (entry.expiresAt && Date.now() > entry.expiresAt) return resetError(res, RESET_EXPIRED);

        const password = await bcrypt.hash(newPassword, env.SALT_ROUNDS);
        const user = await updateData(d => {
            const existing = d.users.find(u => u.id === entry.userId);
            if (!existing || entry.pwd !== passwordFingerprint(existing.password)) throw new HttpError(400, RESET_INVALID.message, RESET_INVALID.code);
            // sessionsValidAfter signs the user out everywhere (middleware/auth.js).
            const updated = { ...existing, password, sessionsValidAfter: Date.now() };
            return { data: { ...d, users: d.users.map(u => (u.id === updated.id ? updated : u)) }, result: updated };
        });
        await kv.del(sqFailuresKey(user.email));
        res.json({ success: true, message: 'Your password has been reset. Sign in with your new password.' });
    } catch (err) { sendError(res, err, 'Something went wrong.'); }
});

module.exports = router;
module.exports.EMAIL_RESET_TTL_SECONDS = EMAIL_RESET_TTL_SECONDS;
