const express = require('express');
const { requireAuth, requireOwner } = require('../middleware/auth');
const { sanitize } = require('../utils/sanitize');
const { HttpError, sendError } = require('../utils/errors');
const { nextId } = require('../utils/records');
const { assertActor, isOwner } = require('../utils/roles');
const { visibleTasks, canViewTask, canEditTask, accessToProjectName, canWrite } = require('../utils/access');
const { readData, updateData } = require('../store/jsonStore');

const router = express.Router();

// The values the UI uses (Kanban columns / priority pills and selects).
const TASK_STATUSES   = ['To Do', 'In Progress', 'Done'];
const TASK_PRIORITIES = ['Low', 'Medium', 'High'];
const DONE = 'Done';
// One message for "does not exist" and "not yours", so ids can't be probed.
const NO_TASK_ACCESS = 'Task not found or you do not have access to it';

const isNonEmptyString = v => typeof v === 'string' && v.trim() !== '';
const optionalString   = v => v === undefined || v === null || typeof v === 'string';

function validateEnum(value, allowed, field) {
    if (value !== undefined && !allowed.includes(value))
        throw new HttpError(400, `Invalid ${field}. Allowed: ${allowed.join(', ')}`);
}

function validateTaskFields({ title, member, project, description, dueDate, status, priority }, { partial }) {
    if (!partial && (!isNonEmptyString(title) || !isNonEmptyString(member)))
        throw new HttpError(400, 'Title and member are required');
    if (partial && title  !== undefined && !isNonEmptyString(title))  throw new HttpError(400, 'Title cannot be empty');
    if (partial && member !== undefined && !isNonEmptyString(member)) throw new HttpError(400, 'Member cannot be empty');
    if (![project, description, dueDate].every(optionalString)) throw new HttpError(400, 'Invalid task fields');
    validateEnum(status, TASK_STATUSES, 'status');
    validateEnum(priority, TASK_PRIORITIES, 'priority');
}

/**
 * Real completion time, kept in step with the status (used by Activity Trend).
 * Entering Done records `now`; leaving Done removes it; staying Done keeps the
 * original time. Tasks completed before this field existed simply have none.
 * Returns a new task object; `task` is not modified.
 */
function withCompletion(task, previousStatus, now) {
    const { completedAt, ...rest } = task;
    if (task.status !== DONE) return rest;
    if (previousStatus === DONE) return completedAt ? { ...rest, completedAt } : rest;
    return { ...rest, completedAt: now };
}

/** The actor (re-read inside the write) must be able to edit `projectName`. */
function assertCanWriteProject(d, actorId, projectName) {
    return assertActor(d, actorId, actor => canWrite(accessToProjectName(d, actor, projectName)),
        'You do not have edit access to this project');
}

router.get('/', requireAuth, async (req, res) => {
    try { res.json({ success: true, tasks: visibleTasks(await readData(), req.userRecord) }); }
    catch (err) { sendError(res, err, 'Failed to load tasks'); }
});

router.post('/', requireAuth, async (req, res) => {
    try {
        const { title, member, project, status, priority, description, dueDate } = req.body;
        validateTaskFields(req.body, { partial: false });
        const projectName = sanitize(project || '');
        const task = await updateData(d => {
            assertCanWriteProject(d, req.currentUser.id, projectName);
            const now = new Date().toISOString();
            const newTask = withCompletion({
                id: nextId(d.tasks), title: sanitize(title), member: sanitize(member),
                project: projectName, description: sanitize(description || ''),
                dueDate: dueDate || '', status: status || 'To Do', priority: priority || 'Low',
                createdBy: req.currentUser.id, createdAt: now,
            }, null, now);
            return { data: { ...d, tasks: [...d.tasks, newTask] }, result: newTask };
        });
        res.status(201).json({ success: true, task });
    } catch (err) { sendError(res, err, 'Failed to create task'); }
});

router.put('/:id', requireAuth, async (req, res) => {
    try {
        const id = parseInt(req.params.id, 10);
        const { title, member, project, status, priority, description, dueDate } = req.body;
        validateTaskFields(req.body, { partial: true });
        const task = await updateData(d => {
            const actor = assertActor(d, req.currentUser.id, () => true);
            const existing = d.tasks.find(t => t.id === id);
            if (!existing || !canViewTask(d, actor, existing)) throw new HttpError(403, NO_TASK_ACCESS);
            if (!canEditTask(d, actor, existing)) throw new HttpError(403, 'You do not have edit access to this project');
            const now = new Date().toISOString();
            const merged = {
                ...existing,
                ...(title       !== undefined && { title:       sanitize(title)       }),
                ...(member      !== undefined && { member:      sanitize(member)      }),
                ...(project     !== undefined && { project:     sanitize(project)     }),
                ...(description !== undefined && { description: sanitize(description) }),
                ...(dueDate     !== undefined && { dueDate }),
                ...(status      !== undefined && { status }),
                ...(priority    !== undefined && { priority }),
                updatedAt: now,
            };
            // Moving a task needs edit access to the destination project too.
            if (merged.project !== existing.project) assertCanWriteProject(d, actor.id, merged.project);
            const updated = withCompletion(merged, existing.status, now);
            return { data: { ...d, tasks: d.tasks.map(t => (t.id === id ? updated : t)) }, result: updated };
        });
        res.json({ success: true, task });
    } catch (err) { sendError(res, err, 'Failed to update task'); }
});

// Deleting tasks stays with the Owner (project Edit access cannot delete).
router.delete('/:id', requireAuth, requireOwner, async (req, res) => {
    try {
        const id = parseInt(req.params.id, 10);
        await updateData(d => {
            assertActor(d, req.currentUser.id, actor => isOwner(actor));
            if (!d.tasks.some(t => t.id === id)) throw new HttpError(404, 'Task not found');
            return { data: { ...d, tasks: d.tasks.filter(t => t.id !== id) } };
        });
        res.json({ success: true });
    } catch (err) { sendError(res, err, 'Failed to delete task'); }
});

module.exports = router;
module.exports.TASK_STATUSES = TASK_STATUSES;
module.exports.TASK_PRIORITIES = TASK_PRIORITIES;
module.exports.withCompletion = withCompletion;
