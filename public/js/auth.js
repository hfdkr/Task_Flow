// ─── Auth ─────────────────────────────────────────────────────────────────────
let currentUser = null;

async function checkAuth() {
    initTheme();
    await loadAuthConfig();
    try {
        const res = await fetch(`${API}/me`, { credentials: 'include' });
        const data = await res.json();
        if (!res.ok) {
            // Server reachable but failing (e.g. storage outage): say so,
            // rather than "cannot reach the server".
            showLogin();
            showError(data.message || 'The server is having trouble right now. Please try again shortly.');
            return;
        }
        if (data.authenticated) { currentUser = data.user; linkedProviders = data.linkedProviders || []; showApp(); }
        else if (data.reason && data.message) endSession(data.message); // deleted account, password reset
        else showLogin();
    } catch {
        showLogin();
        showError('Cannot reach the server. Make sure it is running.');
    }
}

function showLogin() {
    loginScreen.classList.remove('hidden');
    appEl.classList.add('hidden');
    switchAuthTab('signin');
}

function showApp() {
    loginScreen.classList.add('hidden');
    appEl.classList.remove('hidden');
    updateUserUI();
    startSessionWatch();
    init();
}

// ─── Session watch ────────────────────────────────────────────────────────────
// Every API call already handles a 401 (api.js). This also catches tabs that
// are just sitting open: it re-checks /api/me periodically and whenever the
// tab becomes visible again, so a deleted user is signed out with an
// explanation and a role change is reflected without a reload.
const SESSION_WATCH_INTERVAL_MS = 60 * 1000;
const ACCOUNT_REMOVED_MESSAGE = 'Your account has been deleted or access has been revoked.';
let sessionWatchTimer = null;

function startSessionWatch() {
    stopSessionWatch();
    sessionWatchTimer = setInterval(checkSessionStillValid, SESSION_WATCH_INTERVAL_MS);
}

function stopSessionWatch() {
    if (sessionWatchTimer) clearInterval(sessionWatchTimer);
    sessionWatchTimer = null;
}

document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && currentUser) checkSessionStillValid();
});

async function checkSessionStillValid() {
    if (!currentUser) return;
    let data;
    try {
        const res = await fetch(`${API}/me`, { credentials: 'include' });
        if (!res.ok) return; // server/storage trouble: not proof the session ended; retry next tick
        data = await res.json();
    } catch {
        return; // offline or unreachable: keep the user where they are and retry next tick
    }
    if (!data.authenticated) {
        endSession(data.reason ? (data.message || ACCOUNT_REMOVED_MESSAGE) : 'Your session has ended. Please sign in again.');
        return;
    }
    const before = currentUser;
    currentUser = data.user;
    linkedProviders = data.linkedProviders || [];
    if (before.role !== data.user.role) await applyRoleChange();
    else if (before.name !== data.user.name || before.email !== data.user.email) updateUserUI();
}

/** Re-render everything whose controls depend on the role. */
async function applyRoleChange() {
    updateUserUI();
    const settingsOpen = document.getElementById('view-settings')?.classList.contains('active');
    if (settingsOpen && !isAdmin()) switchView('dashboard');
    closeTaskModal();
    try { await renderMembersPanel(); await renderProjectsPanel(); await renderTasks(); }
    catch (err) { if (err && err.message !== 'Session expired') showError('Your permissions changed. Please reload the page.'); }
}

/** Return to the sign-in screen and explain why (deleted account, expired session). */
function endSession(message) {
    stopSessionWatch();
    currentUser = null;
    document.querySelectorAll('#task-modal, #danger-modal, #account-modal').forEach(m => m.classList.add('hidden'));
    showLogin();
    if (message) setAuthError('signin', message);
}

function updateUserUI() {
    if (!currentUser) return;
    // Every avatar of the signed-in user: sidebar card, collapsed sidebar, mobile bar.
    ['user-avatar', 'user-avatar-mini', 'mobile-user-avatar'].forEach(id => paintAvatar(document.getElementById(id), currentUser));
    const nameEl = document.getElementById('user-name');
    if (nameEl) nameEl.textContent = currentUser.name;
    const emailEl = document.getElementById('user-email');
    if (emailEl) emailEl.textContent = currentUser.email;
    const badge = document.getElementById('user-role-badge');
    if (badge) {
        badge.textContent = roleLabel(currentUser.role);
        badge.style.display = isAdmin() ? 'block' : 'none';
    }
    // Admin Settings (accounts) is for Owner/Admin. Personal settings ("My Account")
    // are always available to everyone, on desktop and mobile.
    ['nav-settings', 'mob-nav-settings'].forEach(id => {
        const el = document.getElementById(id);
        if (el) el.style.display = isAdmin() ? 'flex' : 'none';
    });
}

document.addEventListener('keydown', e => {
    if (e.key !== 'Enter') return;
    const forgotModal = document.getElementById('forgot-modal');
    if (forgotModal && !forgotModal.classList.contains('hidden')) {
        if (e.target.id === 'forgot-email') sendResetEmail();
        else if (e.target.id === 'forgot-answer') verifySecurityAnswer();
        else if (e.target.id === 'forgot-newpwd' || e.target.id === 'forgot-confirmpwd') submitNewPassword();
        return;
    }
    if (!loginScreen.classList.contains('hidden')) {
        const signinForm = document.getElementById('form-signin');
        if (signinForm && signinForm.style.display !== 'none') handleSignIn();
        else handleSignUp();
    }
});

async function handleSignIn() {
    const email    = (document.getElementById('signin-email')?.value || '').trim();
    const password = (document.getElementById('signin-password')?.value || '');
    setAuthError('signin', '');
    if (!email || !password) { setAuthError('signin', 'Please enter your email and password.'); return; }
    const captchaToken = getCaptchaToken('signin');
    if (captchaToken === '') { setAuthError('signin', 'Please complete the human verification.'); return; }
    setAuthLoading('signin-btn', true);
    try {
        const res = await fetch(`${API}/login`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            credentials: 'include', body: JSON.stringify({ email, password, captchaToken })
        });
        const data = await res.json();
        if (data.success) { currentUser = data.user; await refreshLinkedProviders(); showApp(); }
        else setAuthError('signin', data.message || 'Invalid credentials.');
    } catch { setAuthError('signin', 'Cannot reach server. Is it running?'); }
    finally { setAuthLoading('signin-btn', false); resetCaptcha('signin'); }
}

async function handleSignUp() {
    const name     = (document.getElementById('signup-name')?.value || '').trim();
    const email    = (document.getElementById('signup-email')?.value || '').trim();
    const password = (document.getElementById('signup-password')?.value || '');
    const sq       = (document.getElementById('signup-sq')?.value || '').trim();
    const sa       = (document.getElementById('signup-sa')?.value || '').trim();
    setAuthError('signup', '');
    if (!name)              { setAuthError('signup', 'Please enter your name.'); return; }
    if (!email)             { setAuthError('signup', 'Please enter your email.'); return; }
    if (password.length < 6){ setAuthError('signup', 'Password must be at least 6 characters.'); return; }
    if (!sq)                { setAuthError('signup', 'Please choose a security question.'); return; }
    if (!sa)                { setAuthError('signup', 'Please answer your security question.'); return; }
    const captchaToken = getCaptchaToken('signup');
    if (captchaToken === '') { setAuthError('signup', 'Please complete the human verification.'); return; }
    setAuthLoading('signup-btn', true);
    try {
        const res = await fetch(`${API}/register`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            credentials: 'include',
            body: JSON.stringify({ name, email, password, securityQuestion: sq, securityAnswer: sa, captchaToken })
        });
        const data = await res.json();
        if (data.success) { currentUser = data.user; linkedProviders = []; showApp(); }
        else setAuthError('signup', data.message || 'Registration failed.');
    } catch { setAuthError('signup', 'Cannot reach server. Is it running?'); }
    finally { setAuthLoading('signup-btn', false); resetCaptcha('signup'); }
}

/** Linked Google/Apple accounts come from /api/me (not part of the user object). */
async function refreshLinkedProviders() {
    try {
        const res = await fetch(`${API}/me`, { credentials: 'include' });
        const data = res.ok ? await res.json() : null;
        linkedProviders = (data && data.linkedProviders) || [];
    } catch { linkedProviders = []; }
}

async function logout() {
    await fetch(`${API}/logout`, { method: 'POST', credentials: 'include' });
    stopSessionWatch();
    currentUser = null;
    linkedProviders = [];
    showLogin();
}

// ─── Forgot Password ──────────────────────────────────────────────────────────
let _resetToken = null;

function openForgotPassword() {
    _resetToken = null;
    const step1 = document.getElementById('forgot-step1');
    step1.style.display = 'block';
    step1.style.opacity = '1';
    document.getElementById('forgot-step2').style.display = 'none';
    document.getElementById('forgot-question-block').style.display = 'none';
    document.getElementById('forgot-sq-block').style.display = 'none';
    document.getElementById('forgot-sq-toggle').style.display = 'block';
    document.getElementById('forgot-sent').style.display = 'none';
    document.getElementById('forgot-step2-subtitle').textContent = 'Identity verified — choose a strong password';
    document.getElementById('forgot-email').value = '';
    document.getElementById('forgot-answer').value = '';
    document.getElementById('forgot-error').style.display = 'none';
    const newpwd = document.getElementById('forgot-newpwd');
    const confirmpwd = document.getElementById('forgot-confirmpwd');
    if (newpwd) newpwd.value = '';
    if (confirmpwd) confirmpwd.value = '';
    const resetErr = document.getElementById('forgot-reset-error');
    if (resetErr) resetErr.style.display = 'none';
    const restart = document.getElementById('forgot-restart');
    if (restart) restart.style.display = 'none';
    updateStrength('');
    document.getElementById('forgot-modal').classList.remove('hidden');
    setTimeout(() => document.getElementById('forgot-email')?.focus(), 80);
}

function closeForgotPassword() {
    document.getElementById('forgot-modal').classList.add('hidden');
    _resetToken = null;
}

document.addEventListener('click', e => {
    const modal = document.getElementById('forgot-modal');
    if (modal && e.target === modal) closeForgotPassword();
});

document.addEventListener('keydown', e => {
    if (e.key === 'Escape') { closeForgotPassword(); closeTaskModal(); closeAccountModal(); }
});

// Enter-key submits bypass the disabled button, so check it explicitly.
function isForgotBusy(btnId) {
    return Boolean(document.getElementById(btnId)?.disabled);
}

function setForgotLoading(btnId, loading, originalText) {
    const btn = document.getElementById(btnId);
    if (!btn) return;
    btn.disabled = loading;
    btn.style.opacity = loading ? '0.65' : '1';
    btn.style.cursor = loading ? 'not-allowed' : 'pointer';
    if (loading) btn.textContent = 'Please wait...';
    else if (originalText) btn.textContent = originalText;
}

async function sendResetEmail() {
    if (isForgotBusy('forgot-send-btn')) return;
    const email  = (document.getElementById('forgot-email')?.value || '').trim();
    const errEl  = document.getElementById('forgot-error');
    const sentEl = document.getElementById('forgot-sent');
    errEl.style.display = 'none';
    sentEl.style.display = 'none';
    if (!email) { errEl.textContent = 'Please enter your email address.'; errEl.style.display = 'block'; return; }
    setForgotLoading('forgot-send-btn', true, 'Send reset link ✉');
    try {
        const res  = await fetch(`${API}/forgot-password/email`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email }) });
        const data = await res.json();
        if (!data.success) { errEl.textContent = data.message || 'Could not send the reset email.'; errEl.style.display = 'block'; return; }
        sentEl.textContent = '✓ ' + data.message;
        sentEl.style.display = 'block';
    } catch { errEl.textContent = 'Server error. Please try again.'; errEl.style.display = 'block'; }
    finally { setForgotLoading('forgot-send-btn', false, 'Send reset link ✉'); }
}

function showSecurityQuestionOption() {
    document.getElementById('forgot-sq-toggle').style.display = 'none';
    document.getElementById('forgot-sq-block').style.display = 'block';
}

// Reset emails link to "/#reset=<token>". The token lives in the URL
// fragment so it never reaches server logs; it's wiped from the address bar
// as soon as it's read.
async function openResetFromLink() {
    const match = /^#reset=([a-f0-9]{64})$/.exec(window.location.hash);
    if (!match) return;
    history.replaceState(null, '', window.location.pathname + window.location.search);
    // The link may be for a different account than the one signed in here,
    // and the success message is shown on the sign-in screen.
    if (currentUser) await logout();
    openForgotPassword();
    _resetToken = match[1];
    document.getElementById('forgot-step1').style.display = 'none';
    document.getElementById('forgot-step2').style.display = 'block';
    document.getElementById('forgot-step2-subtitle').textContent = 'Choose a new password for your account';
    setTimeout(() => document.getElementById('forgot-newpwd')?.focus(), 150);
}

window.addEventListener('hashchange', openResetFromLink);

async function loadSecurityQuestion() {
    if (isForgotBusy('forgot-find-btn')) return;
    const email = (document.getElementById('forgot-email')?.value || '').trim();
    const errEl = document.getElementById('forgot-error');
    errEl.style.display = 'none';
    if (!email) { errEl.textContent = 'Please enter your email address.'; errEl.style.display = 'block'; return; }
    setForgotLoading('forgot-find-btn', true, 'Show my security question →');
    try {
        const res  = await fetch(`${API}/forgot-password/question?email=${encodeURIComponent(email)}`);
        const data = await res.json();
        if (!data.success) { errEl.textContent = data.message || 'No account found with that email.'; errEl.style.display = 'block'; return; }
        document.getElementById('forgot-question-text').textContent = data.question;
        document.getElementById('forgot-question-block').style.display = 'block';
        const block = document.getElementById('forgot-question-block');
        block.style.opacity = '0'; block.style.transform = 'translateY(8px)'; block.style.transition = 'opacity 0.25s, transform 0.25s';
        setTimeout(() => { block.style.opacity = '1'; block.style.transform = 'translateY(0)'; }, 20);
        setTimeout(() => document.getElementById('forgot-answer')?.focus(), 150);
    } catch { errEl.textContent = 'Server error. Is the server running?'; errEl.style.display = 'block'; }
    finally { setForgotLoading('forgot-find-btn', false, 'Show my security question →'); }
}

async function verifySecurityAnswer() {
    if (isForgotBusy('forgot-verify-btn')) return;
    const email  = (document.getElementById('forgot-email')?.value || '').trim();
    const answer = (document.getElementById('forgot-answer')?.value || '').trim();
    const errEl  = document.getElementById('forgot-error');
    errEl.style.display = 'none';
    if (!answer) { errEl.textContent = 'Please enter your answer.'; errEl.style.display = 'block'; return; }
    setForgotLoading('forgot-verify-btn', true, 'Verify Answer →');
    try {
        const res  = await fetch(`${API}/forgot-password/verify`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, answer }) });
        const data = await res.json();
        if (!data.success) {
            errEl.textContent = data.message || 'Incorrect answer. Please try again.'; errEl.style.display = 'block';
            const inp = document.getElementById('forgot-answer');
            if (inp) { inp.style.borderColor = 'var(--status-danger)'; setTimeout(() => inp.style.borderColor = '', 1500); }
            return;
        }
        _resetToken = data.token;
        const step1 = document.getElementById('forgot-step1');
        const step2 = document.getElementById('forgot-step2');
        step1.style.transition = 'opacity 0.2s'; step1.style.opacity = '0';
        setTimeout(() => {
            step1.style.display = 'none'; step2.style.display = 'block'; step2.style.opacity = '0'; step2.style.transition = 'opacity 0.25s';
            setTimeout(() => { step2.style.opacity = '1'; }, 20);
            setTimeout(() => document.getElementById('forgot-newpwd')?.focus(), 150);
        }, 200);
    } catch { errEl.textContent = 'Server error. Please try again.'; errEl.style.display = 'block'; }
    finally { setForgotLoading('forgot-verify-btn', false, 'Verify Answer →'); }
}

async function submitNewPassword() {
    if (isForgotBusy('forgot-reset-btn')) return;
    const newPwd     = document.getElementById('forgot-newpwd')?.value || '';
    const confirmPwd = document.getElementById('forgot-confirmpwd')?.value || '';
    const errEl      = document.getElementById('forgot-reset-error');
    errEl.style.display = 'none';
    if (newPwd.length < 6) { errEl.textContent = 'Password must be at least 6 characters.'; errEl.style.display = 'block'; return; }
    if (newPwd !== confirmPwd) { errEl.textContent = 'Passwords do not match.'; errEl.style.display = 'block'; return; }
    setForgotLoading('forgot-reset-btn', true, 'Reset Password ✓');
    try {
        const res  = await fetch(`${API}/forgot-password/reset`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: _resetToken, newPassword: newPwd }) });
        const data = await res.json();
        if (!data.success) {
            errEl.textContent = data.message || 'Reset failed. Please start over.'; errEl.style.display = 'block';
            // A dead link can't be retried: offer a fresh one instead.
            const deadLink = data.code === 'RESET_TOKEN_EXPIRED' || data.code === 'RESET_TOKEN_INVALID';
            const restart = document.getElementById('forgot-restart');
            if (restart) restart.style.display = deadLink ? 'block' : 'none';
            return;
        }
        closeForgotPassword();
        const signinErr = document.getElementById('signin-error');
        if (signinErr) {
            signinErr.textContent = '✓ Password reset. You have been signed out on all devices — sign in with your new password.';
            signinErr.style.color = 'var(--status-done)'; signinErr.style.background = 'color-mix(in srgb, var(--status-done) 8%, transparent)';
            signinErr.style.border = '1px solid color-mix(in srgb, var(--status-done) 20%, transparent)'; signinErr.style.display = 'block';
            setTimeout(() => { signinErr.style.display = 'none'; }, 6000);
        }
        switchAuthTab('signin'); updateStrength('');
    } catch { errEl.textContent = 'Server error. Please try again.'; errEl.style.display = 'block'; }
    finally { setForgotLoading('forgot-reset-btn', false, 'Reset Password ✓'); }
}
