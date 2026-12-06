const express = require('express');
const { requireAuth, requireAdmin, requireEditor } = require('../middleware/auth');
const { sanitize } = require('../utils/sanitize');
const { HttpError, sendError } = require('../utils/errors');
const { nextId } = require('../utils/records');
const { EDITOR_ROLES, ADMIN_ONLY, assertActor } = require('../utils/roles');
const { readTasks, updateData } = require('../store/jsonStore');

const router = express.Router();

// The values the UI uses (Kanban columns / priority pills and selects).
const TASK_STATUSES   = ['To Do', 'In Progress', 'Done'];
const TASK_PRIORITIES = ['Low', 'Medium', 'High'];
const DONE = 'Done';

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

router.get('/', requireAuth, async (req, res) => {
    try { res.json({ success: true, tasks: await readTasks() }); }
    catch (err) { sendError(res, err, 'Failed to load tasks'); }
});

router.post('/', requireAuth, requireEditor, async (req, res) => {
    try {
        const { title, member, project, status, priority, description, dueDate } = req.body;
        validateTaskFields(req.body, { partial: false });
        const task = await updateData(d => {
            assertActor(d, req.currentUser.id, EDITOR_ROLES);
            const now = new Date().toISOString();
            const newTask = withCompletion({
                id: nextId(d.tasks), title: sanitize(title), member: sanitize(member),
                project: sanitize(project || ''), description: sanitize(description || ''),
                dueDate: dueDate || '', status: status || 'To Do', priority: priority || 'Low',
                createdBy: req.currentUser.id, createdAt: now,
            }, null, now);
            return { data: { ...d, tasks: [...d.tasks, newTask] }, result: newTask };
        });
        res.status(201).json({ success: true, task });
    } catch (err) { sendError(res, err, 'Failed to create task'); }
});

router.put('/:id', requireAuth, requireEditor, async (req, res) => {
    try {
        const id = parseInt(req.params.id, 10);
        const { title, member, project, status, priority, description, dueDate } = req.body;
        validateTaskFields(req.body, { partial: true });
        const task = await updateData(d => {
            assertActor(d, req.currentUser.id, EDITOR_ROLES);
            const existing = d.tasks.find(t => t.id === id);
            if (!existing) throw new HttpError(404, 'Task not found');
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
            const updated = withCompletion(merged, existing.status, now);
            return { data: { ...d, tasks: d.tasks.map(t => (t.id === id ? updated : t)) }, result: updated };
        });
        res.json({ success: true, task });
    } catch (err) { sendError(res, err, 'Failed to update task'); }
});

router.delete('/:id', requireAuth, requireAdmin, async (req, res) => {
    try {
        const id = parseInt(req.params.id, 10);
        await updateData(d => {
            assertActor(d, req.currentUser.id, ADMIN_ONLY);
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
