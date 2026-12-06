const express = require('express');
const { requireAuth, requireOwner } = require('../middleware/auth');
const { sanitize, isValidEmail } = require('../utils/sanitize');
const { HttpError, sendError } = require('../utils/errors');
const { nextId } = require('../utils/records');
const { assertActor, isOwner, publicUser } = require('../utils/roles');
const { visibleProjects, projectForClient, GRANT_LEVELS } = require('../utils/access');
const { readData, updateData } = require('../store/jsonStore');

const router = express.Router();
const ownerOnly = actor => isOwner(actor);

// Only the projects this user may see; grants are included for the Owner only.
router.get('/', requireAuth, async (req, res) => {
    try {
        const projects = visibleProjects(await readData(), req.userRecord).map(({ project }) => projectForClient(project, req.userRecord));
        res.json({ success: true, projects });
    } catch (err) { sendError(res, err, 'Failed to load projects'); }
});

router.post('/', requireAuth, requireOwner, async (req, res) => {
    try {
        const { name } = req.body;
        if (typeof name !== 'string' || !name.trim()) return res.status(400).json({ success: false, message: 'Name is required' });
        const clean = sanitize(name.trim());
        const project = await updateData(d => {
            assertActor(d, req.currentUser.id, ownerOnly);
            if (d.projects.some(p => p.name.toLowerCase() === clean.toLowerCase()))
                throw new HttpError(409, 'Project already exists');
            const newProject = { id: nextId(d.projects), name: clean, createdAt: new Date().toISOString(), access: {} };
            return { data: { ...d, projects: [...d.projects, newProject] }, result: newProject };
        });
        res.status(201).json({ success: true, project: projectForClient(project, req.userRecord) });
    } catch (err) { sendError(res, err, 'Failed to add project'); }
});

router.delete('/:id', requireAuth, requireOwner, async (req, res) => {
    try {
        const id = parseInt(req.params.id, 10);
        await updateData(d => {
            assertActor(d, req.currentUser.id, ownerOnly);
            if (!d.projects.some(p => p.id === id)) throw new HttpError(404, 'Project not found');
            return { data: { ...d, projects: d.projects.filter(p => p.id !== id) } };
        });
        res.json({ success: true });
    } catch (err) { sendError(res, err, 'Failed to delete project'); }
});

// ─── Sharing (Owner only) ─────────────────────────────────────────────────────
// The Owner names a REGISTERED email; the grant is stored against that
// account's user id, so only someone signed in to that account gets it.

function updateProjectAccess(d, projectId, change) {
    const project = d.projects.find(p => p.id === projectId);
    if (!project) throw new HttpError(404, 'Project not found');
    const updated = { ...project, access: change({ ...(project.access || {}) }) };
    return { data: { ...d, projects: d.projects.map(p => (p.id === projectId ? updated : p)) }, result: updated };
}

router.put('/:id/access', requireAuth, requireOwner, async (req, res) => {
    try {
        const id = parseInt(req.params.id, 10);
        const email = typeof req.body.email === 'string' ? req.body.email.toLowerCase().trim() : '';
        const { level } = req.body;
        if (!isValidEmail(email)) return res.status(400).json({ success: false, message: 'Enter the registered email address of the user.' });
        if (!GRANT_LEVELS.includes(level)) return res.status(400).json({ success: false, message: 'Access must be "view" or "edit".' });
        let grantee;
        const project = await updateData(d => {
            assertActor(d, req.currentUser.id, ownerOnly);
            grantee = d.users.find(u => u.email === email);
            if (!grantee) throw new HttpError(404, 'No registered account uses that email. Ask them to sign up first.');
            if (isOwner(grantee)) throw new HttpError(400, 'The owner already has full access.');
            return updateProjectAccess(d, id, access => ({ ...access, [String(grantee.id)]: level }));
        });
        res.json({ success: true, project: projectForClient(project, req.userRecord), user: publicUser(grantee) });
    } catch (err) { sendError(res, err, 'Failed to share project'); }
});

router.delete('/:id/access/:userId', requireAuth, requireOwner, async (req, res) => {
    try {
        const id = parseInt(req.params.id, 10);
        const userKey = String(parseInt(req.params.userId, 10));
        const project = await updateData(d => {
            assertActor(d, req.currentUser.id, ownerOnly);
            return updateProjectAccess(d, id, access => {
                const { [userKey]: _removed, ...rest } = access;
                return rest;
            });
        });
        res.json({ success: true, project: projectForClient(project, req.userRecord) });
    } catch (err) { sendError(res, err, 'Failed to revoke access'); }
});

module.exports = router;
