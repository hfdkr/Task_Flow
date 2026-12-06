// ─── API Helpers ──────────────────────────────────────────────────────────────
// 401 codes that end the session: not signed in, account deleted, or the
// password was reset (which signs the user out everywhere).
const SESSION_END_CODES = ['UNAUTHENTICATED', 'ACCOUNT_REMOVED', 'PASSWORD_CHANGED'];

async function apiFetch(url, options = {}) {
    const res = await fetch(url, {
        ...options, credentials: 'include',
        headers: { 'Content-Type': 'application/json', ...(options.headers || {}) }
    });
    let body;
    try { body = await res.json(); }
    catch { throw new Error(`Unexpected response from server (HTTP ${res.status})`); }
    // Only these 401s mean the session is over. Others (e.g. "Current password
    // is incorrect") are ordinary errors returned to the caller.
    if (res.status === 401 && body && SESSION_END_CODES.includes(body.code)) {
        endSession(body.code === 'UNAUTHENTICATED' ? 'Your session has expired. Please sign in again.' : body.message);
        throw new Error('Session expired');
    }
    return body;
}

// Reads a list endpoint and fails loudly (with the server's message) instead
// of returning `undefined` and crashing later on `.length`.
async function fetchList(path, key) {
    const data = await apiFetch(`${API}${path}`);
    if (!data || !data.success || !Array.isArray(data[key]))
        throw new Error((data && data.message) || `Could not load ${key}`);
    return data[key];
}

async function fetchTasks()   { return fetchList('/tasks', 'tasks'); }
async function fetchMembers() { return fetchList('/members', 'members'); }
async function createTask(task)   { return apiFetch(`${API}/tasks`,       { method: 'POST',   body: JSON.stringify(task) }); }
async function updateTask(id, c)  { return apiFetch(`${API}/tasks/${id}`, { method: 'PUT',    body: JSON.stringify(c) }); }
async function removeTask(id)     { return apiFetch(`${API}/tasks/${id}`, { method: 'DELETE' }); }
async function createMember(name) { return apiFetch(`${API}/members`,       { method: 'POST',   body: JSON.stringify({ name }) }); }
async function removeMember(id)   { return apiFetch(`${API}/members/${id}`, { method: 'DELETE' }); }
async function fetchProjects()    { return fetchList('/projects', 'projects'); }
async function createProject(name){ return apiFetch(`${API}/projects`,       { method: 'POST',   body: JSON.stringify({ name }) }); }
async function removeProject(id)  { return apiFetch(`${API}/projects/${id}`, { method: 'DELETE' }); }

// The account list is admin-only: don't even ask for it otherwise.
async function fetchAllUsers() {
    if (!isAdmin()) return [];
    try { const data = await apiFetch(`${API}/admin/users`); return data.users || []; }
    catch { return []; }
}
