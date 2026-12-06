const express = require('express');
const { requireAuth, requireAdmin, requireEditor } = require('../middleware/auth');
const { EDITOR_ROLES, ADMIN_ONLY, assertActor } = require('../utils/roles');
const { sanitize } = require('../utils/sanitize');
const { HttpError, sendError } = require('../utils/errors');
const { nextId } = require('../utils/records');
const { readProjects, updateData } = require('../store/jsonStore');

const router = express.Router();

router.get('/', requireAuth, async (req, res) => {
    try { res.json({ success: true, projects: await readProjects() }); }
    catch (err) { sendError(res, err, 'Failed to load projects'); }
});

router.post('/', requireAuth, requireEditor, async (req, res) => {
    try {
        const { name } = req.body;
        if (typeof name !== 'string' || !name.trim()) return res.status(400).json({ success: false, message: 'Name is required' });
        const clean = sanitize(name.trim());
        const project = await updateData(d => {
            assertActor(d, req.currentUser.id, EDITOR_ROLES);
            if (d.projects.some(p => p.name.toLowerCase() === clean.toLowerCase()))
                throw new HttpError(409, 'Project already exists');
            const newProject = { id: nextId(d.projects), name: clean };
            return { data: { ...d, projects: [...d.projects, newProject] }, result: newProject };
        });
        res.status(201).json({ success: true, project });
    } catch (err) { sendError(res, err, 'Failed to add project'); }
});

router.delete('/:id', requireAuth, requireAdmin, async (req, res) => {
    try {
        const id = parseInt(req.params.id, 10);
        await updateData(d => {
            assertActor(d, req.currentUser.id, ADMIN_ONLY);
            if (!d.projects.some(p => p.id === id)) throw new HttpError(404, 'Project not found');
            return { data: { ...d, projects: d.projects.filter(p => p.id !== id) } };
        });
        res.json({ success: true });
    } catch (err) { sendError(res, err, 'Failed to delete project'); }
});

module.exports = router;
