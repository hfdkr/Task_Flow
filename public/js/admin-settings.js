// ─── Admin Settings (Owner / Admin) ───────────────────────────────────────────
// Account administration and, for the Owner only, project sharing.
// Personal settings live in the "My Account" modal (admin-account.js) and are
// available to every user. The server enforces every rule shown here.

let adminUsersCache = [];

function openSettingsView() {
    const allowed = isAdmin();
    document.getElementById('settings-locked').style.display = allowed ? 'none' : 'flex';
    document.getElementById('settings-content').style.display = allowed ? 'block' : 'none';
    if (!allowed) return;
    ['access-card', 'danger-card'].forEach(id => {
        const el = document.getElementById(id);
        if (el) el.style.display = isOwner() ? 'block' : 'none';
    });
    renderUsersTable().then(() => { if (isOwner()) renderAccessManager(); });
}

// ─── User Management ──────────────────────────────────────────────────────────
async function renderUsersTable() {
    const table = document.getElementById('users-table');
    const badge = document.getElementById('users-count-badge');
    if (!table) return;
    table.innerHTML = `<div class="settings-muted">Loading…</div>`;
    try {
        const data = await apiFetch(`${API}/admin/users`);
        if (!data.success) throw new Error(data.message);
        adminUsersCache = data.users || [];
        if (badge) badge.textContent = `${adminUsersCache.length} user${adminUsersCache.length !== 1 ? 's' : ''}`;
        if (!adminUsersCache.length) { table.innerHTML = `<p class="settings-muted">No users found.</p>`; return; }
        table.innerHTML = '';
        adminUsersCache.forEach(u => table.appendChild(userRow(u)));
    } catch (err) {
        if (err.message !== 'Session expired') table.innerHTML = `<p class="settings-error">Failed to load users.</p>`;
    }
}

function userRow(u) {
    const isSelf = u.id === currentUser.id;
    const joinDate = new Date(u.createdAt).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
    const canDelete = !isSelf && u.role !== 'owner' && (isOwner() || u.role === 'member');
    const row = document.createElement('div');
    row.className = `user-row${isSelf ? ' is-self' : ''}`;
    row.innerHTML = `
        <div class="user-row-main">
            <span class="user-row-avatar"></span>
            <div class="user-row-text">
                <div class="user-row-name">${escapeHtml(u.name)}${isSelf ? ' <span class="user-row-you">(you)</span>' : ''}</div>
                <div class="user-row-email">${escapeHtml(u.email)}</div>
            </div>
        </div>
        <div class="user-row-actions">
            <span class="user-row-joined">Joined ${joinDate}</span>
            ${roleControl(u, isSelf)}
            ${canDelete
                ? `<button type="button" class="user-row-delete" onclick="adminDeleteUser(${u.id})" aria-label="Delete ${escapeHtml(u.name)}" title="Delete user"><i class="fi fi-rr-trash"></i></button>`
                : `<span class="user-row-delete-placeholder" aria-hidden="true"></span>`}
        </div>`;
    paintAvatar(row.querySelector('.user-row-avatar'), u);
    return row;
}

// Only the Owner changes roles (Member ⇄ Admin). The Owner's own role is fixed
// (set by OWNER_EMAIL); Admins see roles read-only.
const ASSIGNABLE_ROLE_OPTIONS = [['member', 'Member'], ['admin', 'Admin']];

function roleControl(u, isSelf) {
    if (u.role === 'owner' || isSelf || !isOwner()) {
        return `<span class="role-pill role-${u.role}">${roleLabel(u.role)}</span>`;
    }
    const options = ASSIGNABLE_ROLE_OPTIONS
        .map(([value, label]) => `<option value="${value}" ${u.role === value ? 'selected' : ''}>${label}</option>`).join('');
    return `<select class="role-select role-${u.role}" aria-label="Role for ${escapeHtml(u.name)}" onchange="changeUserRole(${u.id}, this.value)">${options}</select>`;
}

async function changeUserRole(userId, newRole) {
    try {
        const res = await apiFetch(`${API}/admin/users/${userId}/role`, { method: 'PUT', body: JSON.stringify({ role: newRole }) });
        if (!res.success) showError(res.message || 'Failed to change role');
        // Re-render either way, so a refused change snaps the selector back.
        await renderUsersTable();
        await renderMembersPanel();
    } catch (err) { if (err.message !== 'Session expired') showError('Failed to change role'); }
}

async function adminDeleteUser(userId) {
    showDangerModal('<i class="fi fi-rr-trash"></i>', 'Delete User?', 'This will permanently remove their account, its project access, and sign them out on every device. Tasks they created will remain.', async () => {
        const res = await apiFetch(`${API}/admin/users/${userId}`, { method: 'DELETE' });
        if (!res.success) { showError(res.message || 'Failed to delete user'); return; }
        await renderUsersTable();
        await renderMembersPanel();
        if (isOwner()) await renderAccessManager();
    });
}

// ─── Project Access (Owner only) ──────────────────────────────────────────────
// Share a project with a REGISTERED email. The server resolves the email to the
// account and stores the grant against that account's id.
const ACCESS_LEVEL_OPTIONS = [['view', 'View'], ['edit', 'Edit']];

async function renderAccessManager() {
    const list = document.getElementById('access-list');
    const projectSelect = document.getElementById('access-project');
    if (!list || !projectSelect || !isOwner()) return;
    let projects;
    try { projects = await fetchProjects(); } catch { return; }
    const previous = projectSelect.value;
    projectSelect.innerHTML = projects.map(p => `<option value="${p.id}">${escapeHtml(p.name)}</option>`).join('');
    if (projects.some(p => String(p.id) === previous)) projectSelect.value = previous;
    document.getElementById('access-form').style.display = projects.length ? '' : 'none';
    if (!projects.length) { list.innerHTML = `<p class="settings-muted">Create a project first (Projects panel), then share it here.</p>`; return; }

    const userById = new Map(adminUsersCache.map(u => [String(u.id), u]));
    list.innerHTML = projects.map(p => {
        const grants = Object.entries(p.access || {});
        const rows = grants.map(([userId, level]) => {
            const user = userById.get(userId);
            const label = user ? `${escapeHtml(user.name)} <span class="access-email">${escapeHtml(user.email)}</span>` : `<span class="access-email">Account #${escapeHtml(userId)}</span>`;
            const options = ACCESS_LEVEL_OPTIONS.map(([v, l]) => `<option value="${v}" ${level === v ? 'selected' : ''}>${l}</option>`).join('');
            return `
                <div class="access-row">
                    <div class="access-who">${label}</div>
                    <div class="access-row-actions">
                        ${user ? `<select class="role-select" aria-label="Access level" onchange="setProjectAccessLevel(${p.id}, ${Number(userId)}, this.value)">${options}</select>` : ''}
                        <button type="button" class="access-remove" onclick="revokeProjectAccess(${p.id}, ${Number(userId)})">Remove</button>
                    </div>
                </div>`;
        }).join('');
        return `
            <div class="access-project">
                <div class="access-project-head"><span class="access-project-name">${escapeHtml(p.name)}</span><span class="access-badge">${grants.length ? `${grants.length} with access` : 'Private'}</span></div>
                ${rows || '<p class="settings-muted">Only you can see this project.</p>'}
            </div>`;
    }).join('');
}

function showAccessMsg(text, ok) {
    const el = document.getElementById('access-msg');
    if (!el) return;
    el.textContent = text;
    el.className = `access-msg ${ok ? 'ok' : 'err'}`;
    el.hidden = !text;
}

async function shareProject() {
    const btn = document.getElementById('access-share-btn');
    const projectId = document.getElementById('access-project')?.value;
    const email = (document.getElementById('access-email')?.value || '').trim();
    const level = document.getElementById('access-level')?.value || 'view';
    if (!projectId) { showAccessMsg('Choose a project.', false); return; }
    if (!email) { showAccessMsg('Enter the email the user registered with.', false); return; }
    if (btn) btn.disabled = true;
    try {
        const res = await apiFetch(`${API}/projects/${projectId}/access`, { method: 'PUT', body: JSON.stringify({ email, level }) });
        if (!res.success) { showAccessMsg(res.message || 'Could not share the project.', false); return; }
        document.getElementById('access-email').value = '';
        showAccessMsg(`✓ ${res.user.name} can now ${level === 'edit' ? 'view and edit' : 'view'} ${res.project.name}.`, true);
        await renderAccessManager();
    } catch (err) { if (err.message !== 'Session expired') showAccessMsg('Server error. Please try again.', false); }
    finally { if (btn) btn.disabled = false; }
}

async function setProjectAccessLevel(projectId, userId, level) {
    const user = adminUsersCache.find(u => u.id === userId);
    if (!user) return;
    try {
        const res = await apiFetch(`${API}/projects/${projectId}/access`, { method: 'PUT', body: JSON.stringify({ email: user.email, level }) });
        showAccessMsg(res.success ? '✓ Access updated.' : (res.message || 'Could not update access.'), res.success);
        await renderAccessManager();
    } catch (err) { if (err.message !== 'Session expired') showAccessMsg('Server error. Please try again.', false); }
}

async function revokeProjectAccess(projectId, userId) {
    try {
        const res = await apiFetch(`${API}/projects/${projectId}/access/${userId}`, { method: 'DELETE' });
        showAccessMsg(res.success ? '✓ Access removed. It applies immediately.' : (res.message || 'Could not remove access.'), res.success);
        await renderAccessManager();
    } catch (err) { if (err.message !== 'Session expired') showAccessMsg('Server error. Please try again.', false); }
}

// ─── Danger zone (Owner only) ─────────────────────────────────────────────────
function adminClearTasks() {
    showDangerModal('<i class="fi fi-rr-trash"></i>', 'Clear All Tasks?', 'Every task in the workspace will be permanently deleted. This cannot be undone.', async () => {
        const res = await apiFetch(`${API}/admin/clear-tasks`, { method: 'DELETE' });
        if (res.success) { showError('✓ All tasks cleared.'); await renderDashboard(); await renderTasks(); }
        else showError(res.message || 'Failed to clear tasks.');
    });
}

function adminResetWorkspace() {
    showDangerModal('<i class="fi fi-rr-trash"></i>', 'Reset Workspace?', 'All tasks, members and projects will be permanently deleted. User accounts will be kept.', async () => {
        const res = await apiFetch(`${API}/admin/reset`, { method: 'DELETE' });
        if (res.success) { showError('✓ Workspace reset.'); await init(); }
        else showError(res.message || 'Failed to reset workspace.');
    });
}
