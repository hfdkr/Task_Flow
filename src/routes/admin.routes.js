const express = require('express');
const { requireAuth, requireAdmin } = require('../middleware/auth');
const { HttpError, sendError } = require('../utils/errors');
const { toPublicUser } = require('../utils/records');
const { readUsers, updateData } = require('../store/jsonStore');

const router = express.Router();

router.get('/users', requireAuth, requireAdmin, async (req, res) => {
    try {
        // Allow-list: never password hashes, security answers, or future secrets.
        const users = (await readUsers()).map(toPublicUser);
        res.json({ success: true, users });
    } catch (err) { sendError(res, err, 'Failed to load users'); }
});

router.put('/users/:id/role', requireAuth, requireAdmin, async (req, res) => {
    try {
        const id = parseInt(req.params.id, 10);
        const { role } = req.body;
        if (!['admin', 'member'].includes(role)) return res.status(400).json({ success: false, message: 'Invalid role' });
        if (id === req.currentUser.id)          return res.status(400).json({ success: false, message: 'Cannot change your own role' });
        await updateData(d => {
            if (!d.users.some(u => u.id === id)) throw new HttpError(404, 'User not found');
            return { data: { ...d, users: d.users.map(u => (u.id === id ? { ...u, role } : u)) } };
        });
        res.json({ success: true });
    } catch (err) { sendError(res, err, 'Failed to update role'); }
});

router.delete('/users/:id', requireAuth, requireAdmin, async (req, res) => {
    try {
        const id = parseInt(req.params.id, 10);
        if (id === req.currentUser.id) return res.status(400).json({ success: false, message: 'Cannot delete your own account' });
        await updateData(d => {
            if (!d.users.some(u => u.id === id)) throw new HttpError(404, 'User not found');
            return { data: { ...d, users: d.users.filter(u => u.id !== id) } };
        });
        res.json({ success: true });
    } catch (err) { sendError(res, err, 'Failed to delete user'); }
});

router.delete('/clear-tasks', requireAuth, requireAdmin, async (req, res) => {
    try {
        await updateData(d => ({ data: { ...d, tasks: [] } }));
        res.json({ success: true });
    } catch (err) { sendError(res, err, 'Failed to clear tasks'); }
});

router.delete('/reset', requireAuth, requireAdmin, async (req, res) => {
    try {
        await updateData(d => ({ data: { ...d, tasks: [], members: [], projects: [] } }));
        res.json({ success: true });
    } catch (err) { sendError(res, err, 'Failed to reset workspace'); }
});

module.exports = router;
