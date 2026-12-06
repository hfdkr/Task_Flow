const express = require('express');
const { requireAuth, requireAccountAdmin } = require('../middleware/auth');
const { sanitize } = require('../utils/sanitize');
const { HttpError, sendError } = require('../utils/errors');
const { nextId } = require('../utils/records');
const { assertActor, isAccountAdmin } = require('../utils/roles');
const { hasAnyAccess } = require('../utils/access');
const { readData, updateData } = require('../store/jsonStore');

const router = express.Router();

// Team member names (task assignees). Owner/Admin see the full list; other
// users see it only once at least one project has been shared with them.
router.get('/', requireAuth, async (req, res) => {
    try {
        const d = await readData();
        const members = isAccountAdmin(req.userRecord) || hasAnyAccess(d, req.userRecord) ? d.members : [];
        res.json({ success: true, members });
    } catch (err) { sendError(res, err, 'Failed to load members'); }
});

router.post('/', requireAuth, requireAccountAdmin, async (req, res) => {
    try {
        const { name } = req.body;
        if (typeof name !== 'string' || !name.trim()) return res.status(400).json({ success: false, message: 'Name is required' });
        const clean = sanitize(name.trim());
        const member = await updateData(d => {
            assertActor(d, req.currentUser.id, isAccountAdmin);
            if (d.members.some(m => m.name.toLowerCase() === clean.toLowerCase()))
                throw new HttpError(409, 'Member already exists');
            const newMember = { id: nextId(d.members), name: clean };
            return { data: { ...d, members: [...d.members, newMember] }, result: newMember };
        });
        res.status(201).json({ success: true, member });
    } catch (err) { sendError(res, err, 'Failed to add member'); }
});

router.delete('/:id', requireAuth, requireAccountAdmin, async (req, res) => {
    try {
        const id = parseInt(req.params.id, 10);
        await updateData(d => {
            assertActor(d, req.currentUser.id, isAccountAdmin);
            if (!d.members.some(m => m.id === id)) throw new HttpError(404, 'Member not found');
            return { data: { ...d, members: d.members.filter(m => m.id !== id) } };
        });
        res.json({ success: true });
    } catch (err) { sendError(res, err, 'Failed to delete member'); }
});

module.exports = router;
