// ─── Members Panel ────────────────────────────────────────────────────────────
function openMembersPanel() { if (membersPanel) membersPanel.classList.remove('hidden'); }
function closeMembersPanel() { if (membersPanel) membersPanel.classList.add('hidden'); }
if (membersPanel) membersPanel.addEventListener('click', e => { if (e.target === membersPanel) closeMembersPanel(); });
if (newMemberInput) newMemberInput.addEventListener('keydown', e => { if (e.key === 'Enter') addMember(); });

// Six distinct hues; tint, border and text are derived per theme, and the text
// is blended toward the theme's text color so initials stay readable in both.
const AVATAR_HUES = ['var(--brand)', '#f43f5e', '#f59e0b', '#10b981', '#a855f7', '#0ea5e9'];
const AVATAR_COLORS = AVATAR_HUES.map(hue => ({
    bg: `color-mix(in srgb, ${hue} 16%, transparent)`,
    border: `color-mix(in srgb, ${hue} 38%, transparent)`,
    color: `color-mix(in srgb, ${hue} 72%, var(--text-main))`,
}));

function memberAvatarStyle(idx) {
    const c = AVATAR_COLORS[idx % AVATAR_COLORS.length];
    return `background:${c.bg};border:1.5px solid ${c.border};color:${c.color}`;
}

function memberInitials(name) {
    return String(name || '?').trim().split(' ').map(w => w[0]).join('').toUpperCase().slice(0, 2);
}

async function renderMembersPanel() {
    const [members, users] = await Promise.all([fetchMembers(), fetchAllUsers()]);

    memberSelect.innerHTML = '<option value="">Assign to...</option>';
    const modalMemberSelect = document.getElementById('modal-member-select');
    if (modalMemberSelect) modalMemberSelect.innerHTML = '<option value="">Assign to...</option>';

    members.forEach(m => {
        const opt = document.createElement('option');
        opt.value = opt.textContent = m.name;
        memberSelect.appendChild(opt);
        if (modalMemberSelect) {
            const opt2 = document.createElement('option');
            opt2.value = opt2.textContent = m.name;
            modalMemberSelect.appendChild(opt2);
        }
    });

    // ── Show/hide Add input for admin only ──
    const addMemberRow = document.getElementById('add-member-row');
    if (addMemberRow) addMemberRow.style.display = isAdmin() ? 'flex' : 'none';

    membersList.innerHTML = '';
    if (!members.length) {
        membersList.innerHTML = `<p style="font-size:13px;color:var(--text-muted)">No members yet.</p>`;
        return;
    }

    members.forEach((m, idx) => {
        // Roles are only known to Owner/Admin (the users list is admin-only).
        const matchedUser = users.find(u => u.name.toLowerCase().trim() === m.name.toLowerCase().trim());
        const memberRole = matchedUser ? matchedUser.role : 'member';
        const roleHtml = memberRole === 'member'
            ? 'Member'
            : `<span class="flex items-center gap-1" style="color:var(--brand);font-weight:600"><img class="w-[14px] h-[14px]" src="./assets/Icon (2).png" alt=""> ${roleLabel(memberRole)}</span>`;
        const avatarStyle = memberAvatarStyle(idx);
        const row = document.createElement('div');
        row.style.cssText = 'display:flex;align-items:center;justify-content:space-between;background:var(--bg-element);border:1px solid var(--border-strong);border-radius:12px;padding:12px 16px;transition:border-color 0.18s';
        row.innerHTML = `
            <div style="display:flex;align-items:center;gap:12px">
                <span style="width:38px;height:38px;border-radius:50%;display:flex;align-items:center;justify-content:center;font-size:13px;font-weight:700;flex-shrink:0;${avatarStyle}">${memberInitials(m.name)}</span>
                <div>
                    <div style="font-size:14px;font-weight:600;color:var(--text-main)">${escapeHtml(m.name)}</div>
                    <div style="font-size:12px;color:var(--text-muted);margin-top:1px">
                        ${roleHtml}
                    </div>
                </div>
            </div>
            ${isAdmin() ? `<button onclick="deleteMember(${m.id})" class="tap-target" aria-label="Remove ${escapeHtml(m.name)}" style="color:var(--text-muted);font-size:15px;cursor:pointer;background:none;border:none;transition:color 0.18s;padding:4px" onmouseover="this.style.color='var(--status-danger)'" onmouseout="this.style.color='var(--text-muted)'">✕</button>` : ''}`;
        membersList.appendChild(row);
    });
}

async function addMember() {
    if (!isAdmin()) return;
    const name = newMemberInput.value.trim();
    if (!name) return;
    const result = await createMember(name);
    if (!result.success) { showError(result.message || 'Failed to add member'); return; }
    newMemberInput.value = '';
    await renderMembersPanel();
    await renderDashboard();
}

async function deleteMember(id) {
    if (!isAdmin()) return;
    const result = await removeMember(id);
    if (!result.success) { showError(result.message || 'Failed to remove member'); return; }
    await renderMembersPanel();
    await renderDashboard();
}

// ─── Projects Panel ───────────────────────────────────────────────────────────
function openProjectsPanel() { if (projectsPanel) projectsPanel.classList.remove('hidden'); }
function closeProjectsPanel() { if (projectsPanel) projectsPanel.classList.add('hidden'); }
if (projectsPanel) projectsPanel.addEventListener('click', e => { if (e.target === projectsPanel) closeProjectsPanel(); });
if (newProjectInput) newProjectInput.addEventListener('keydown', e => { if (e.key === 'Enter') addProject(); });

async function renderProjectsPanel() {
    const projects = await fetchProjects();
    setProjectAccess(projects);
    const current  = projectSelect.value;
    projectSelect.innerHTML = '<option value="">No project...</option>';
    // The task form only offers projects this user can edit ("No project" is Owner-only).
    const modalProjectSelect = document.getElementById('modal-project-select');
    if (modalProjectSelect) modalProjectSelect.innerHTML = isOwner() ? '<option value="">No project...</option>' : '';
    projects.forEach(p => {
        const opt = document.createElement('option');
        opt.value = opt.textContent = p.name;
        projectSelect.appendChild(opt);
        if (modalProjectSelect && canEditProject(p.name)) {
            const opt2 = document.createElement('option');
            opt2.value = opt2.textContent = p.name;
            modalProjectSelect.appendChild(opt2);
        }
    });
    if (projects.some(p => p.name === current)) projectSelect.value = current;

    // ── Creating and deleting projects: Owner only ──
    const addProjectRow = document.getElementById('add-project-row');
    if (addProjectRow) addProjectRow.style.display = isOwner() ? 'flex' : 'none';

    projectsList.innerHTML = '';
    if (!projects.length) {
        projectsList.innerHTML = `<p style="font-size:13px;color:var(--text-muted)">${isOwner() ? 'No projects yet.' : 'No projects have been shared with you yet.'}</p>`;
        return;
    }
    projects.forEach(p => {
        const row = document.createElement('div');
        row.style.cssText = 'display:flex;align-items:center;gap:10px;background:var(--bg-element);border:1px solid var(--border-strong);border-radius:10px;padding:10px 14px';
        row.innerHTML = `
            <div style="display:flex;align-items:center;gap:10px;flex:1;min-width:0">
                <span style="width:30px;height:30px;background:var(--brand-dim);border:1px solid color-mix(in srgb, var(--brand) 20%, transparent);border-radius:8px;display:flex;align-items:center;justify-content:center;font-size:13px;font-weight:700;color:var(--brand)">◫</span>
                <span style="font-size:14px;color:var(--text-main);min-width:0;overflow-wrap:anywhere">${escapeHtml(p.name)}</span>
            </div>
            ${projectAccessBadge(p)}
            ${isOwner() ? `<button onclick="deleteProject(${p.id})" class="tap-target" aria-label="Delete project ${escapeHtml(p.name)}" style="color:var(--text-muted);font-size:16px;cursor:pointer;background:none;border:none;transition:color 0.18s" onmouseover="this.style.color='var(--status-danger)'" onmouseout="this.style.color='var(--text-muted)'">✕</button>` : ''}`;
        projectsList.appendChild(row);
    });
}

function projectAccessBadge(p) {
    if (isOwner()) {
        const n = Object.keys(p.access || {}).length;
        return `<span class="access-badge">${n ? `Shared with ${n}` : 'Private'}</span>`;
    }
    return `<span class="access-badge${p.myAccess === 'edit' ? ' edit' : ''}">${p.myAccess === 'edit' ? 'Can edit' : 'View only'}</span>`;
}

async function addProject() {
    if (!isOwner()) return;
    const name = newProjectInput.value.trim();
    if (!name) return;
    const result = await createProject(name);
    if (!result.success) { showError(result.message || 'Failed to add project'); return; }
    newProjectInput.value = '';
    await renderProjectsPanel();
}

async function deleteProject(id) {
    if (!isOwner()) return;
    const result = await removeProject(id);
    if (!result.success) { showError(result.message || 'Failed to remove project'); return; }
    await renderProjectsPanel();
}
