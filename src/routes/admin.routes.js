const express = require('express');
const { requireAuth, requireAdmin } = require('../middleware/auth');
const { HttpError, sendError, safeErrorMessage } = require('../utils/errors');
const { toPublicUser } = require('../utils/records');
const { ADMIN_ONLY, ASSIGNABLE_ROLES, ROLES, ACCOUNT_REMOVED, assertActor } = require('../utils/roles');
const { readUsers, updateData } = require('../store/jsonStore');
const { revokeUserSessions } = require('../store/userSessions');

const router = express.Router();

router.get('/users', requireAuth, requireAdmin, async (req, res) => {
    try {
        // Allow-list: never password hashes, security answers, or future secrets.
        const users = (await readUsers()).map(toPublicUser);
        res.json({ success: true, users });
    } catch (err) { sendError(res, err, 'Failed to load users'); }
});

// Admin may switch other users between Member and Edit. Admin is never
// assignable (single-admin workspace). Demoting a *legacy* extra admin is
// allowed, so a workspace that predates this rule can get back to one admin.
router.put('/users/:id/role', requireAuth, requireAdmin, async (req, res) => {
    try {
        const id = parseInt(req.params.id, 10);
        const { role } = req.body;
        if (role === ROLES.ADMIN)
            return res.status(403).json({ success: false, message: 'The Admin role cannot be assigned. There can only be one Admin.' });
        if (!ASSIGNABLE_ROLES.includes(role)) return res.status(400).json({ success: false, message: 'Invalid role' });
        if (id === req.currentUser.id)        return res.status(400).json({ success: false, message: 'Cannot change your own role' });
        const user = await updateData(d => {
            assertActor(d, req.currentUser.id, ADMIN_ONLY);
            const target = d.users.find(u => u.id === id);
            if (!target) throw new HttpError(404, 'User not found');
            const updated = { ...target, role };
            return { data: { ...d, users: d.users.map(u => (u.id === id ? updated : u)) }, result: updated };
        });
        res.json({ success: true, user: toPublicUser(user) });
    } catch (err) { sendError(res, err, 'Failed to update role'); }
});

router.delete('/users/:id', requireAuth, requireAdmin, async (req, res) => {
    try {
        const id = parseInt(req.params.id, 10);
        if (id === req.currentUser.id) return res.status(400).json({ success: false, message: 'Cannot delete your own account' });
        await updateData(d => {
            assertActor(d, req.currentUser.id, ADMIN_ONLY);
            if (!d.users.some(u => u.id === id)) throw new HttpError(404, 'User not found');
            return { data: { ...d, users: d.users.filter(u => u.id !== id) } };
        });
        // The account is gone, so every request on its sessions is already
        // rejected (requireAuth re-reads the user). Revoking the sessions too
        // strips their identity right away and lets each device be told why.
        let sessionsRevoked = 0;
        try { sessionsRevoked = await revokeUserSessions(id, req.sessionStore, ACCOUNT_REMOVED.code); }
        catch (err) { console.error('[TaskFlow] Session cleanup after user deletion failed:', safeErrorMessage(err)); }
        res.json({ success: true, sessionsRevoked });
    } catch (err) { sendError(res, err, 'Failed to delete user'); }
});

router.delete('/clear-tasks', requireAuth, requireAdmin, async (req, res) => {
    try {
        await updateData(d => {
            assertActor(d, req.currentUser.id, ADMIN_ONLY);
            return { data: { ...d, tasks: [] } };
        });
        res.json({ success: true });
    } catch (err) { sendError(res, err, 'Failed to clear tasks'); }
});

router.delete('/reset', requireAuth, requireAdmin, async (req, res) => {
    try {
        await updateData(d => {
            assertActor(d, req.currentUser.id, ADMIN_ONLY);
            return { data: { ...d, tasks: [], members: [], projects: [] } };
        });
        res.json({ success: true });
    } catch (err) { sendError(res, err, 'Failed to reset workspace'); }
});

module.exports = router;
