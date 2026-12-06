const express = require('express');
const { requireAuth, requireOwner, requireAccountAdmin } = require('../middleware/auth');
const { HttpError, sendError, safeErrorMessage } = require('../utils/errors');
const {
    ASSIGNABLE_ROLES, ROLES, ACCOUNT_REMOVED, assertActor, isOwner, isAccountAdmin, effectiveRole, publicUser,
} = require('../utils/roles');
const { readUsers, updateData } = require('../store/jsonStore');
const { revokeUserSessions } = require('../store/userSessions');
const { deleteAvatar } = require('../store/avatars');

const router = express.Router();

// Account list for Owner and Admins. Public fields only (never hashes or answers).
router.get('/users', requireAuth, requireAccountAdmin, async (req, res) => {
    try {
        const users = (await readUsers()).map(publicUser);
        res.json({ success: true, users });
    } catch (err) { sendError(res, err, 'Failed to load users'); }
});

// Only the Owner changes roles, and only between Member and Admin. The Owner's
// own role is fixed (it comes from OWNER_EMAIL, not from a stored role).
router.put('/users/:id/role', requireAuth, requireOwner, async (req, res) => {
    try {
        const id = parseInt(req.params.id, 10);
        const { role } = req.body;
        if (!ASSIGNABLE_ROLES.includes(role)) return res.status(400).json({ success: false, message: 'Invalid role' });
        if (id === req.currentUser.id)        return res.status(400).json({ success: false, message: 'Cannot change your own role' });
        const user = await updateData(d => {
            assertActor(d, req.currentUser.id, actor => isOwner(actor));
            const target = d.users.find(u => u.id === id);
            if (!target) throw new HttpError(404, 'User not found');
            if (isOwner(target)) throw new HttpError(403, "The owner's role cannot be changed");
            const updated = { ...target, role };
            return { data: { ...d, users: d.users.map(u => (u.id === id ? updated : u)) }, result: updated };
        });
        res.json({ success: true, user: publicUser(user) });
    } catch (err) { sendError(res, err, 'Failed to update role'); }
});

// Owner may delete anyone but themself; an Admin may delete Members only.
router.delete('/users/:id', requireAuth, requireAccountAdmin, async (req, res) => {
    try {
        const id = parseInt(req.params.id, 10);
        if (id === req.currentUser.id) return res.status(400).json({ success: false, message: 'Cannot delete your own account' });
        await updateData(d => {
            const actor = assertActor(d, req.currentUser.id, isAccountAdmin);
            const target = d.users.find(u => u.id === id);
            if (!target) throw new HttpError(404, 'User not found');
            if (isOwner(target)) throw new HttpError(403, 'The owner account cannot be deleted');
            if (!isOwner(actor) && effectiveRole(target) !== ROLES.MEMBER)
                throw new HttpError(403, 'Only the owner can delete an admin');
            // Remove the account and every project grant it held.
            const projects = d.projects.map(p => {
                if (!p.access || !(String(id) in p.access)) return p;
                const { [String(id)]: _removed, ...access } = p.access;
                return { ...p, access };
            });
            return { data: { ...d, users: d.users.filter(u => u.id !== id), projects } };
        });
        // The account is gone, so every request on its sessions is already
        // rejected (requireAuth re-reads the user). Revoking the sessions too
        // strips their identity right away and lets each device be told why.
        let sessionsRevoked = 0;
        try { sessionsRevoked = await revokeUserSessions(id, req.sessionStore, ACCOUNT_REMOVED.code); }
        catch (err) { console.error('[TaskFlow] Session cleanup after user deletion failed:', safeErrorMessage(err)); }
        try { await deleteAvatar(id); }
        catch (err) { console.error('[TaskFlow] Avatar cleanup after user deletion failed:', safeErrorMessage(err)); }
        res.json({ success: true, sessionsRevoked });
    } catch (err) { sendError(res, err, 'Failed to delete user'); }
});

router.delete('/clear-tasks', requireAuth, requireOwner, async (req, res) => {
    try {
        await updateData(d => {
            assertActor(d, req.currentUser.id, actor => isOwner(actor));
            return { data: { ...d, tasks: [] } };
        });
        res.json({ success: true });
    } catch (err) { sendError(res, err, 'Failed to clear tasks'); }
});

router.delete('/reset', requireAuth, requireOwner, async (req, res) => {
    try {
        await updateData(d => {
            assertActor(d, req.currentUser.id, actor => isOwner(actor));
            return { data: { ...d, tasks: [], members: [], projects: [] } };
        });
        res.json({ success: true });
    } catch (err) { sendError(res, err, 'Failed to reset workspace'); }
});

module.exports = router;
