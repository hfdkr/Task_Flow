// Personal settings. Every route acts on the SIGNED-IN account only
// (req.currentUser.id from the session) — never on a user id from the client —
// so any role, including Member, can edit their own profile and nobody else's.
const express = require('express');
const bcrypt = require('bcrypt');
const env = require('../config/env');
const { requireAuth } = require('../middleware/auth');
const { sanitize, isValidEmail } = require('../utils/sanitize');
const { HttpError, sendError } = require('../utils/errors');
const { publicUser, isOwner, isAccountAdmin } = require('../utils/roles');
const { readUsers, updateData } = require('../store/jsonStore');
const { saveAvatar, getAvatar, deleteAvatar, parseAvatarDataUrl } = require('../store/avatars');

const router = express.Router();
const OWNER_EMAIL_LOCKED = "The owner's email is set by the OWNER_EMAIL setting. Change that setting first, then your email.";

// bcrypt work happens before the atomic update; the update itself only
// re-checks fast invariants (user still exists, email still free).
async function verifyCurrentPassword(userId, currentPassword) {
    const user = (await readUsers()).find(u => u.id === userId);
    if (!user) throw new HttpError(404, 'User not found');
    if (!currentPassword || !(await bcrypt.compare(String(currentPassword), user.password)))
        throw new HttpError(401, 'Current password is incorrect');
}

function updateOwnUser(userId, changes, emailLower) {
    return updateData(d => {
        const existing = d.users.find(u => u.id === userId);
        if (!existing) throw new HttpError(404, 'User not found');
        if (emailLower && d.users.some(u => u.email === emailLower && u.id !== userId))
            throw new HttpError(409, 'Email already used by another account');
        const updated = { ...existing, ...changes };
        return { data: { ...d, users: d.users.map(u => (u.id === userId ? updated : u)) }, result: updated };
    });
}

function syncSession(req, user) {
    req.session.userName  = user.name;
    req.session.userEmail = user.email;
}

/**
 * Validate name/email; an email change needs the current password (so a
 * hijacked session can't redirect password resets to another inbox) and is
 * not allowed for the Owner, whose identity is tied to OWNER_EMAIL.
 */
async function profileChanges(req, { alwaysRequirePassword }) {
    const { name, email, currentPassword } = req.body;
    if (typeof name !== 'string' || !name.trim())          throw new HttpError(400, 'Name is required');
    if (typeof email !== 'string' || !isValidEmail(email)) throw new HttpError(400, 'Valid email is required');
    const emailLower = email.toLowerCase().trim();
    const emailChanged = emailLower !== req.userRecord.email;
    if (emailChanged && isOwner(req.userRecord)) throw new HttpError(403, OWNER_EMAIL_LOCKED);
    if (alwaysRequirePassword || emailChanged) {
        if (!currentPassword) throw new HttpError(400, emailChanged ? 'Enter your current password to change your email' : 'Current password is required');
        await verifyCurrentPassword(req.currentUser.id, currentPassword);
    }
    return { changes: { name: sanitize(name.trim()), email: emailLower }, emailLower };
}

router.put('/profile', requireAuth, async (req, res) => {
    try {
        const { changes, emailLower } = await profileChanges(req, { alwaysRequirePassword: false });
        const user = await updateOwnUser(req.currentUser.id, changes, emailLower);
        syncSession(req, user);
        res.json({ success: true, user: publicUser(user) });
    } catch (err) { sendError(res, err, 'Failed to update profile'); }
});

router.put('/password', requireAuth, async (req, res) => {
    try {
        const { currentPassword, newPassword } = req.body;
        if (!currentPassword) return res.status(400).json({ success: false, message: 'Current password is required' });
        if (typeof newPassword !== 'string' || newPassword.length < 6) return res.status(400).json({ success: false, message: 'New password must be at least 6 characters' });
        await verifyCurrentPassword(req.currentUser.id, currentPassword);
        const password = await bcrypt.hash(newPassword, env.SALT_ROUNDS);
        await updateOwnUser(req.currentUser.id, { password });
        res.json({ success: true });
    } catch (err) { sendError(res, err, 'Failed to change password'); }
});

router.put('/', requireAuth, async (req, res) => {
    try {
        const { newPassword } = req.body;
        if (newPassword && (typeof newPassword !== 'string' || newPassword.length < 6))
            return res.status(400).json({ success: false, message: 'New password must be at least 6 characters' });
        const { changes, emailLower } = await profileChanges(req, { alwaysRequirePassword: true });
        const all = { ...changes, ...(newPassword && { password: await bcrypt.hash(newPassword, env.SALT_ROUNDS) }) };
        const user = await updateOwnUser(req.currentUser.id, all, emailLower);
        syncSession(req, user);
        res.json({ success: true, user: publicUser(user) });
    } catch (err) { sendError(res, err, 'Failed to update account'); }
});

// ─── Profile picture ─────────────────────────────────────────────────────────
router.put('/avatar', requireAuth, async (req, res) => {
    try {
        const image = parseAvatarDataUrl(req.body.image);
        await saveAvatar(req.currentUser.id, image);
        const user = await updateOwnUser(req.currentUser.id, { avatarUpdatedAt: Date.now() });
        res.json({ success: true, user: publicUser(user) });
    } catch (err) { sendError(res, err, 'Failed to save profile picture'); }
});

router.delete('/avatar', requireAuth, async (req, res) => {
    try {
        await deleteAvatar(req.currentUser.id);
        const user = await updateData(d => {
            const existing = d.users.find(u => u.id === req.currentUser.id);
            if (!existing) throw new HttpError(404, 'User not found');
            const { avatarUpdatedAt, ...updated } = existing;
            return { data: { ...d, users: d.users.map(u => (u.id === existing.id ? updated : u)) }, result: updated };
        });
        res.json({ success: true, user: publicUser(user) });
    } catch (err) { sendError(res, err, 'Failed to remove profile picture'); }
});

// Your own picture, or any user's for the Owner/Admin (user management).
router.get('/avatar/:userId', requireAuth, async (req, res) => {
    try {
        const userId = parseInt(req.params.userId, 10);
        if (userId !== req.currentUser.id && !isAccountAdmin(req.userRecord))
            return res.status(403).json({ success: false, message: 'You do not have access to this picture' });
        const image = await getAvatar(userId);
        if (!image) return res.status(404).json({ success: false, message: 'No profile picture' });
        res.set({ 'Content-Type': image.type, 'Cache-Control': 'private, max-age=300' });
        res.send(Buffer.from(image.base64, 'base64'));
    } catch (err) { sendError(res, err, 'Failed to load profile picture'); }
});

module.exports = router;
