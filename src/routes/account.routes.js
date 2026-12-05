const express = require('express');
const bcrypt = require('bcrypt');
const env = require('../config/env');
const { requireAuth } = require('../middleware/auth');
const { sanitize, isValidEmail } = require('../utils/sanitize');
const { HttpError, sendError } = require('../utils/errors');
const { toPublicUser } = require('../utils/records');
const { readUsers, updateData } = require('../store/jsonStore');

const router = express.Router();

// bcrypt work happens before the atomic update; the update itself only
// re-checks fast invariants (user still exists, email still free).
async function verifyCurrentPassword(userId, currentPassword) {
    const user = (await readUsers()).find(u => u.id === userId);
    if (!user) throw new HttpError(404, 'User not found');
    if (!(await bcrypt.compare(String(currentPassword), user.password)))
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

router.put('/profile', requireAuth, async (req, res) => {
    try {
        const { name, email } = req.body;
        if (typeof name !== 'string' || !name.trim())                 return res.status(400).json({ success: false, message: 'Name is required' });
        if (typeof email !== 'string' || !isValidEmail(email))        return res.status(400).json({ success: false, message: 'Valid email is required' });
        const emailLower = email.toLowerCase().trim();
        const user = await updateOwnUser(req.currentUser.id, { name: sanitize(name.trim()), email: emailLower }, emailLower);
        syncSession(req, user);
        res.json({ success: true, user: toPublicUser(user) });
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
        const { name, email, currentPassword, newPassword } = req.body;
        if (typeof name !== 'string' || !name.trim())          return res.status(400).json({ success: false, message: 'Name is required' });
        if (typeof email !== 'string' || !isValidEmail(email)) return res.status(400).json({ success: false, message: 'Valid email is required' });
        if (!currentPassword)                                   return res.status(400).json({ success: false, message: 'Current password is required' });
        if (newPassword && (typeof newPassword !== 'string' || newPassword.length < 6))
            return res.status(400).json({ success: false, message: 'New password must be at least 6 characters' });
        await verifyCurrentPassword(req.currentUser.id, currentPassword);
        const emailLower = email.toLowerCase().trim();
        const changes = { name: sanitize(name.trim()), email: emailLower, ...(newPassword && { password: await bcrypt.hash(newPassword, env.SALT_ROUNDS) }) };
        const user = await updateOwnUser(req.currentUser.id, changes, emailLower);
        syncSession(req, user);
        res.json({ success: true, user: toPublicUser(user) });
    } catch (err) { sendError(res, err, 'Failed to update account'); }
});

module.exports = router;
