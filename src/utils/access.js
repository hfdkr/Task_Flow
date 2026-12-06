// Project-level data access. Pure functions over the data document, so the
// same rules apply to reads, to writes, and to the re-check inside atomic
// writes (utils/roles.js assertActor).
//
// Storage (backward compatible — no migration): each project may carry
//   project.access = { "<userId>": "view" | "edit", ... }
// granted by the Owner, who picks the user by their registered email; the
// grant is stored against the account's id, so it follows that account.
// Projects without `access` are visible to the Owner only.
//
// Tasks reference their project by name (task.project). A task whose project
// is empty or no longer exists is visible to the Owner only.

const { isOwner } = require('./roles');

const LEVELS = Object.freeze({ VIEW: 'view', EDIT: 'edit' });
const GRANT_LEVELS = Object.freeze([LEVELS.VIEW, LEVELS.EDIT]);
const OWNER_ACCESS = 'owner';

const findProjectByName = (data, name) => (name ? data.projects.find(p => p.name === name) : undefined);

/** 'owner' | 'edit' | 'view' | null for one project record. */
function accessToProject(project, user) {
    if (isOwner(user)) return OWNER_ACCESS;
    if (!project || !project.access) return null;
    const level = project.access[String(user.id)];
    return GRANT_LEVELS.includes(level) ? level : null;
}

/** Access to the project a task belongs to (by name). */
function accessToProjectName(data, user, projectName) {
    if (isOwner(user)) return OWNER_ACCESS;
    return accessToProject(findProjectByName(data, projectName), user);
}

const canView = level => Boolean(level);
const canWrite = level => level === OWNER_ACCESS || level === LEVELS.EDIT;

const canViewTask = (data, user, task) => canView(accessToProjectName(data, user, task.project));
const canEditTask = (data, user, task) => canWrite(accessToProjectName(data, user, task.project));

/** Projects the user may see, each annotated with the user's access level. */
function visibleProjects(data, user) {
    return data.projects
        .map(p => ({ project: p, access: accessToProject(p, user) }))
        .filter(({ access }) => canView(access));
}

const visibleTasks = (data, user) => data.tasks.filter(t => canViewTask(data, user, t));

/** True if the user has been given anything at all (used for the team list). */
const hasAnyAccess = (data, user) => isOwner(user) || data.projects.some(p => canView(accessToProject(p, user)));
const hasAnyEditAccess = (data, user) => isOwner(user) || data.projects.some(p => canWrite(accessToProject(p, user)));

/** Project as sent to a client: grants are only included for the Owner. */
function projectForClient(project, user) {
    const { access, ...rest } = project;
    const myAccess = accessToProject(project, user);
    return isOwner(user) ? { ...rest, myAccess, access: access || {} } : { ...rest, myAccess };
}

module.exports = {
    LEVELS, GRANT_LEVELS, OWNER_ACCESS,
    findProjectByName, accessToProject, accessToProjectName, canView, canWrite,
    canViewTask, canEditTask, visibleProjects, visibleTasks, hasAnyAccess, hasAnyEditAccess, projectForClient,
};
