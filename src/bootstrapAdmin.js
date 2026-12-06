const bcrypt = require('bcrypt');
const env = require('./config/env');
const { nextId } = require('./utils/records');
const { readUsers, updateData } = require('./store/jsonStore');

const { ROLES } = require('./utils/roles');

// Creates the ADMIN_EMAIL account once, ONLY if the workspace has no admin
// yet (single-admin rule). Never modifies an existing user (including that
// admin's password) and writes nothing when an admin or that account exists.
// `config` defaults to the real environment; tests pass their own.
async function bootstrapAdmin(config = env) {
    if (!config.ADMIN_EMAIL || !config.ADMIN_PASSWORD) return;
    const skip = users => users.some(u => u.email === config.ADMIN_EMAIL || u.role === ROLES.ADMIN);
    if (skip(await readUsers())) return;
    const hash = await bcrypt.hash(config.ADMIN_PASSWORD, config.SALT_ROUNDS);
    const created = await updateData(d => {
        if (skip(d.users)) return { data: d, result: false };
        const admin = {
            id: nextId(d.users), name: config.ADMIN_NAME, email: config.ADMIN_EMAIL,
            password: hash, role: ROLES.ADMIN, createdAt: new Date().toISOString(),
        };
        const adminName = config.ADMIN_NAME.toLowerCase().trim();
        const hasMember = d.members.some(m => m.name.toLowerCase().trim() === adminName);
        const members   = hasMember ? d.members : [...d.members, { id: nextId(d.members), name: config.ADMIN_NAME }];
        return { data: { ...d, users: [admin, ...d.users], members }, result: true };
    });
    if (created) console.info(`[TaskFlow] ✓ Admin created: ${config.ADMIN_EMAIL}`);
}

module.exports = bootstrapAdmin;
