const express = require('express');
const { requireAuth, requireAdmin } = require('../middleware/auth');
const { sanitize } = require('../utils/sanitize');
const { HttpError, sendError } = require('../utils/errors');
const { nextId } = require('../utils/records');
const { readMembers, updateData } = require('../store/jsonStore');
const { ADMIN_ONLY, assertActor } = require('../utils/roles');

const router = express.Router();

router.get('/', requireAuth, async (req, res) => {
    try { res.json({ success: true, members: await readMembers() }); }
    catch (err) { sendError(res, err, 'Failed to load members'); }
});

router.post('/', requireAuth, requireAdmin, async (req, res) => {
    try {
        const { name } = req.body;
        if (typeof name !== 'string' || !name.trim()) return res.status(400).json({ success: false, message: 'Name is required' });
        const clean = sanitize(name.trim());
        const member = await updateData(d => {
            assertActor(d, req.currentUser.id, ADMIN_ONLY);
            if (d.members.some(m => m.name.toLowerCase() === clean.toLowerCase()))
                throw new HttpError(409, 'Member already exists');
            const newMember = { id: nextId(d.members), name: clean };
            return { data: { ...d, members: [...d.members, newMember] }, result: newMember };
        });
        res.status(201).json({ success: true, member });
    } catch (err) { sendError(res, err, 'Failed to add member'); }
});

router.delete('/:id', requireAuth, requireAdmin, async (req, res) => {
    try {
        const id = parseInt(req.params.id, 10);
        await updateData(d => {
            assertActor(d, req.currentUser.id, ADMIN_ONLY);
            if (!d.members.some(m => m.id === id)) throw new HttpError(404, 'Member not found');
            return { data: { ...d, members: d.members.filter(m => m.id !== id) } };
        });
        res.json({ success: true });
    } catch (err) { sendError(res, err, 'Failed to delete member'); }
});

module.exports = router;
