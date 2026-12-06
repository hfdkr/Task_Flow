const bcrypt = require('bcrypt');
const env = require('./config/env');
const { nextId } = require('./utils/records');
const { readUsers, updateData } = require('./store/jsonStore');

// Creates the ADMIN_EMAIL account once if it does not exist. Never modifies
// an existing user (including that admin's password) and writes nothing when
// the account is already there.
async function bootstrapAdmin() {
    if (!env.ADMIN_EMAIL || !env.ADMIN_PASSWORD) return;
    if ((await readUsers()).some(u => u.email === env.ADMIN_EMAIL)) return;
    const hash = await bcrypt.hash(env.ADMIN_PASSWORD, env.SALT_ROUNDS);
    const created = await updateData(d => {
        if (d.users.some(u => u.email === env.ADMIN_EMAIL)) return { data: d, result: false };
        const admin = {
            id: nextId(d.users), name: env.ADMIN_NAME, email: env.ADMIN_EMAIL,
            password: hash, role: 'admin', createdAt: new Date().toISOString(),
        };
        const adminName = env.ADMIN_NAME.toLowerCase().trim();
        const hasMember = d.members.some(m => m.name.toLowerCase().trim() === adminName);
        const members   = hasMember ? d.members : [...d.members, { id: nextId(d.members), name: env.ADMIN_NAME }];
        return { data: { ...d, users: [admin, ...d.users], members }, result: true };
    });
    if (created) console.info(`[TaskFlow] ✓ Admin created: ${env.ADMIN_EMAIL}`);
}

module.exports = bootstrapAdmin;
