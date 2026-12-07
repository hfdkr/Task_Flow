// ─── Init ─────────────────────────────────────────────────────────────────────
async function init() {
    setBoardMode(boardMode);
    showLoadingSkeleton();
    try {
        await renderMembersPanel();
        await renderProjectsPanel();
        await renderDashboard();
        await renderTasks();
    } catch (err) {
        if (err && err.message === 'Session expired') return; // login screen already shown
        showError(`Failed to load data: ${(err && err.message) || 'unknown error'}`);
    }
}

// ─── Danger Modal ─────────────────────────────────────────────────────────────
let _dangerCallback = null;
function showDangerModal(icon, title, desc, onConfirm) {
    document.getElementById('danger-icon').innerHTML = icon;
    document.getElementById('danger-title').textContent = title;
    document.getElementById('danger-desc').textContent = desc;
    _dangerCallback = onConfirm;
    document.getElementById('danger-modal').classList.remove('hidden');
}
function closeDangerModal() {
    document.getElementById('danger-modal').classList.add('hidden');
    _dangerCallback = null;
}
document.getElementById('danger-confirm-btn').addEventListener('click', async () => {
    if (_dangerCallback) { const cb = _dangerCallback; closeDangerModal(); await cb(); }
});
document.getElementById('danger-modal').addEventListener('click', e => {
    if (e.target === document.getElementById('danger-modal')) closeDangerModal();
});

// ─── Account Modal ────────────────────────────────────────────────────────────
function openAccountModal() {
    const modal = document.getElementById('account-modal');
    if (!modal || !currentUser) return;
    modal.classList.remove('hidden');
    paintAvatar(document.getElementById('acct-avatar-big'), currentUser);
    const removeBtn  = document.getElementById('acct-avatar-remove');
    if (removeBtn) removeBtn.hidden = !currentUser.avatarVersion;
    const headerName = document.getElementById('acct-header-name');
    if (headerName) headerName.textContent = currentUser.name;
    const headerRole = document.getElementById('acct-header-role');
    if (headerRole) headerRole.textContent = roleLabel(currentUser.role);
    const nameEl  = document.getElementById('acct-name');
    const emailEl = document.getElementById('acct-email');
    if (nameEl)  nameEl.value  = currentUser.name  || '';
    if (emailEl) {
        emailEl.value = currentUser.email || '';
        // The Owner is identified by OWNER_EMAIL, so their email is fixed here.
        emailEl.readOnly = isOwner();
    }
    const ownerNote = document.getElementById('acct-email-owner-note');
    if (ownerNote) ownerNote.hidden = !isOwner();
    toggleEmailPasswordField();
    const roleEl   = document.getElementById('acct-info-role');
    const joinedEl = document.getElementById('acct-info-joined');
    if (roleEl)   roleEl.textContent   = roleLabel(currentUser.role);
    if (joinedEl) joinedEl.textContent = currentUser.createdAt ? new Date(currentUser.createdAt).toLocaleDateString('en-US', { month:'long', day:'numeric', year:'numeric' }) : '—';
    const themeChk   = document.getElementById('acct-theme-check');
    if (themeChk)   themeChk.checked   = (localStorage.getItem('tf-theme') || 'dark') === 'dark';
    const sidebarChk = document.getElementById('acct-sidebar-check');
    if (sidebarChk) sidebarChk.checked = localStorage.getItem('tf-sidebar') === 'collapsed';
    switchAccountTab('profile');
    clearAccountMsgs();
    renderConnectedAccounts();
}

function closeAccountModal() {
    const modal = document.getElementById('account-modal');
    if (modal) modal.classList.add('hidden');
    clearAccountMsgs();
}

document.addEventListener('click', e => {
    const modal = document.getElementById('account-modal');
    if (modal && e.target === modal) closeAccountModal();
});

function clearAccountMsgs() {
    ['acct-profile-msg', 'acct-security-msg'].forEach(id => { const el = document.getElementById(id); if (el) el.style.display = 'none'; });
    ['acct-cur-pwd', 'acct-new-pwd', 'acct-confirm-pwd', 'acct-email-pwd'].forEach(id => { const el = document.getElementById(id); if (el) el.value = ''; });
    updateStrength('');
}

function switchAccountTab(tab) {
    ['profile','security','preferences'].forEach(t => {
        const panel = document.getElementById(`acct-panel-${t}`);
        const btn   = document.getElementById(`acct-tab-${t}`);
        if (panel) panel.style.display = t === tab ? 'block' : 'none';
        if (btn) { btn.style.borderBottomColor = t === tab ? 'var(--brand)' : 'transparent'; btn.style.color = t === tab ? 'var(--brand)' : 'var(--text-muted)'; }
    });
}

function showAccountMsg(panelId, text, ok) {
    const el = document.getElementById(panelId);
    if (!el) return;
    el.textContent = text; el.style.display = 'block';
    el.style.color      = ok ? 'var(--status-done)'        : 'var(--status-danger)';
    el.style.background = ok ? 'color-mix(in srgb, var(--status-done) 8%, transparent)'     : 'color-mix(in srgb, var(--status-danger) 8%, transparent)';
    el.style.border     = `1px solid ${ok ? 'color-mix(in srgb, var(--status-done) 20%, transparent)' : 'color-mix(in srgb, var(--status-danger) 20%, transparent)'}`;
    if (ok) setTimeout(() => { el.style.display = 'none'; }, 4000);
}

/** Changing the email needs the current password; show that field only then. */
function emailIsChanging() {
    const email = (document.getElementById('acct-email')?.value || '').trim().toLowerCase();
    return Boolean(currentUser) && email !== '' && email !== currentUser.email;
}
function toggleEmailPasswordField() {
    const row = document.getElementById('acct-email-pwd-row');
    if (row) row.hidden = !emailIsChanging();
}

async function saveProfile() {
    const name  = (document.getElementById('acct-name')?.value  || '').trim();
    const email = (document.getElementById('acct-email')?.value || '').trim();
    if (!name)  { showAccountMsg('acct-profile-msg', 'Name is required.', false); return; }
    if (!email) { showAccountMsg('acct-profile-msg', 'Email is required.', false); return; }
    const body = { name, email };
    if (emailIsChanging()) {
        body.currentPassword = document.getElementById('acct-email-pwd')?.value || '';
        if (!body.currentPassword) { showAccountMsg('acct-profile-msg', 'Enter your current password to change your email.', false); return; }
    }
    try {
        const res = await apiFetch(`${API}/account/profile`, { method: 'PUT', body: JSON.stringify(body) });
        if (res.success) {
            applyMyUser(res.user);
            const pwd = document.getElementById('acct-email-pwd'); if (pwd) pwd.value = '';
            toggleEmailPasswordField();
            showAccountMsg('acct-profile-msg', '✓ Profile saved successfully.', true);
        } else { showAccountMsg('acct-profile-msg', res.message || 'Update failed.', false); }
    } catch (err) { if (err.message !== 'Session expired') showAccountMsg('acct-profile-msg', 'Server connection error.', false); }
}

/** Update the signed-in user everywhere it is shown. */
function applyMyUser(user) {
    currentUser = { ...currentUser, ...user };
    updateUserUI();
    const headerName = document.getElementById('acct-header-name'); if (headerName) headerName.textContent = currentUser.name;
    paintAvatar(document.getElementById('acct-avatar-big'), currentUser);
    const removeBtn = document.getElementById('acct-avatar-remove'); if (removeBtn) removeBtn.hidden = !currentUser.avatarVersion;
}

// ─── Profile picture ──────────────────────────────────────────────────────────
// Resized in the browser (max 256px, JPEG) before upload, so the stored image
// stays small; the server re-checks type and size.
const AVATAR_MAX_PX = 256;
const AVATAR_JPEG_QUALITY = 0.85;

function resizeImageToDataUrl(file) {
    return new Promise((resolve, reject) => {
        const url = URL.createObjectURL(file);
        const img = new Image();
        img.onload = () => {
            const scale = Math.min(1, AVATAR_MAX_PX / Math.max(img.width, img.height));
            const canvas = document.createElement('canvas');
            canvas.width = Math.max(1, Math.round(img.width * scale));
            canvas.height = Math.max(1, Math.round(img.height * scale));
            const ctx = canvas.getContext('2d');
            ctx.fillStyle = '#ffffff'; // JPEG has no transparency
            ctx.fillRect(0, 0, canvas.width, canvas.height);
            ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
            URL.revokeObjectURL(url);
            resolve(canvas.toDataURL('image/jpeg', AVATAR_JPEG_QUALITY));
        };
        img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('That file could not be read as an image.')); };
        img.src = url;
    });
}

async function onAvatarFileChosen(input) {
    const file = input.files && input.files[0];
    input.value = ''; // allow choosing the same file again
    if (!file) return;
    if (!/^image\/(png|jpeg|webp)$/.test(file.type)) { showAccountMsg('acct-profile-msg', 'Choose a PNG, JPEG or WebP image.', false); return; }
    const btn = document.getElementById('acct-avatar-change');
    if (btn) { btn.disabled = true; btn.textContent = 'Uploading…'; }
    try {
        const image = await resizeImageToDataUrl(file);
        const res = await apiFetch(`${API}/account/avatar`, { method: 'PUT', body: JSON.stringify({ image }) });
        if (!res.success) { showAccountMsg('acct-profile-msg', res.message || 'Could not save the picture.', false); return; }
        applyMyUser(res.user);
        showAccountMsg('acct-profile-msg', '✓ Profile picture updated.', true);
    } catch (err) {
        if (err.message !== 'Session expired') showAccountMsg('acct-profile-msg', err.message || 'Could not save the picture.', false);
    } finally {
        if (btn) { btn.disabled = false; btn.textContent = 'Change photo'; }
    }
}

async function removeAvatar() {
    try {
        const res = await apiFetch(`${API}/account/avatar`, { method: 'DELETE' });
        if (!res.success) { showAccountMsg('acct-profile-msg', res.message || 'Could not remove the picture.', false); return; }
        applyMyUser({ ...res.user, avatarVersion: null });
        showAccountMsg('acct-profile-msg', '✓ Profile picture removed.', true);
    } catch (err) { if (err.message !== 'Session expired') showAccountMsg('acct-profile-msg', 'Server connection error.', false); }
}

async function savePassword() {
    const curPwd     = document.getElementById('acct-cur-pwd')?.value     || '';
    const newPwd     = document.getElementById('acct-new-pwd')?.value     || '';
    const confirmPwd = document.getElementById('acct-confirm-pwd')?.value || '';
    if (!curPwd)            { showAccountMsg('acct-security-msg', 'Enter your current password.', false); return; }
    if (newPwd.length < 6)  { showAccountMsg('acct-security-msg', 'New password must be at least 6 characters.', false); return; }
    if (newPwd !== confirmPwd){ showAccountMsg('acct-security-msg', 'Passwords do not match.', false); return; }
    try {
        const res = await apiFetch(`${API}/account/password`, { method: 'PUT', body: JSON.stringify({ currentPassword: curPwd, newPassword: newPwd }) });
        if (res.success) {
            document.getElementById('acct-cur-pwd').value = '';
            document.getElementById('acct-new-pwd').value = '';
            document.getElementById('acct-confirm-pwd').value = '';
            updateStrength('');
            showAccountMsg('acct-security-msg', '✓ Password changed successfully.', true);
        } else { showAccountMsg('acct-security-msg', res.message || 'Password change failed.', false); }
    } catch { showAccountMsg('acct-security-msg', 'Server connection error.', false); }
}

function setPrefSidebar(collapsed) {
    const sidebar = document.getElementById('sidebar');
    if (collapsed) { sidebar.classList.add('collapsed'); localStorage.setItem('tf-sidebar', 'collapsed'); }
    else           { sidebar.classList.remove('collapsed'); localStorage.setItem('tf-sidebar', 'expanded'); }
}
