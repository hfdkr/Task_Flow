// ─── Sign-in providers & human verification ───────────────────────────────────
// The server says which options are configured (GET /api/auth/config):
//   - Google / Apple buttons are plain links to /api/auth/<provider>/start; the
//     whole OAuth exchange and token verification happen on the server.
//   - Turnstile renders a widget per form; its token is sent with the request
//     and verified by the server with Cloudflare. Tokens are single-use, so the
//     widget is reset after every attempt.
let authConfig = { turnstileSiteKey: null, providers: { google: false, apple: false } };
let linkedProviders = [];
const captchaWidgets = {};
const CAPTCHA_ACTIONS = { signin: 'login', signup: 'register' };
const TURNSTILE_SCRIPT_URL = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
const PROVIDER_LABELS = { google: 'Google', apple: 'Apple' };
let turnstileLoading = null;

const AUTH_RESULT_MESSAGES = {
    cancelled:        'Sign-in was cancelled. You can try again or use your email and password.',
    expired:          'That sign-in attempt expired or was opened in another browser. Please try again.',
    failed:           'We couldn’t complete that sign-in. Please try again.',
    unavailable:      'This option hasn’t been set up yet. Please use your email and password for now.',
    rate_limited:     'Too many sign-in attempts. Please wait a few minutes and try again.',
    account_exists:   'An account with this email already exists. Sign in with your password, then connect it in My Account → Security.',
    email_unverified: 'Your email address isn’t verified with that provider. Verify it there, or sign up with email and password.',
    email_missing:    'The provider didn’t share an email address. Please allow email access and try again.',
    signin_required:  'Please sign in first, then connect the account from My Account → Security.',
    already_linked:   'That account is already connected to a different user here.',
    provider_in_use:  'Your account is already connected to a different account with this provider.',
};

async function loadAuthConfig() {
    try {
        const res = await fetch(`${API}/auth/config`, { credentials: 'include' });
        const data = res.ok ? await res.json() : null;
        if (data && data.success) {
            authConfig = {
                turnstileSiteKey: typeof data.turnstileSiteKey === 'string' ? data.turnstileSiteKey : null,
                providers: { google: Boolean(data.providers && data.providers.google), apple: Boolean(data.providers && data.providers.apple) },
            };
        }
    } catch { /* keep defaults: email/password only */ }
    applyAuthConfig();
}

// The buttons are always shown, like on most sites. A provider that isn't
// configured yet is still handled by the server: /api/auth/<provider>/start
// sends the user back with "auth_error=unavailable" and a clear message.
function applyAuthConfig() {
    ['auth-social', 'auth-google-btn', 'auth-apple-btn'].forEach(id => {
        const el = document.getElementById(id);
        if (el) el.hidden = false;
    });
    updateSocialBlock(document.getElementById('form-signup')?.style.display !== 'block');
    if (authConfig.turnstileSiteKey) renderCaptchas();
}

/**
 * One shared block of provider buttons, placed under the active form's main
 * button, labelled "Continue with …" on Sign In and "Sign up with …" on Sign Up
 * (same flow either way).
 */
function updateSocialBlock(isSignin) {
    const block = document.getElementById('auth-social');
    const mainButton = document.getElementById(isSignin ? 'signin-btn' : 'signup-btn');
    if (block && mainButton && mainButton.nextElementSibling !== block) mainButton.after(block);
    for (const [id, name] of [['auth-google-btn', 'Google'], ['auth-apple-btn', 'Apple']]) {
        const label = document.querySelector(`#${id} span`);
        if (label) label.textContent = `${isSignin ? 'Continue' : 'Sign up'} with ${name}`;
    }
}

const AUTH_TAB_KEY = 'tf-auth-tab';

/** Visual feedback while the browser navigates to the provider. */
function markSocialBusy(link) {
    link.setAttribute('aria-busy', 'true');
    // Remember the tab, so an error after the round trip shows where the user was.
    const tab = document.getElementById('form-signup')?.style.display === 'block' ? 'signup' : 'signin';
    try { sessionStorage.setItem(AUTH_TAB_KEY, tab); } catch { /* storage unavailable: falls back to Sign In */ }
}
// Coming back with the Back button restores the page from cache: re-enable.
window.addEventListener('pageshow', () => {
    document.querySelectorAll('.social-btn[aria-busy]').forEach(b => b.removeAttribute('aria-busy'));
});

function loadTurnstile() {
    if (window.turnstile) return Promise.resolve(window.turnstile);
    if (!turnstileLoading) {
        turnstileLoading = new Promise((resolve, reject) => {
            const script = document.createElement('script');
            script.src = TURNSTILE_SCRIPT_URL;
            script.async = true;
            script.onload = () => (window.turnstile ? resolve(window.turnstile) : reject(new Error('Turnstile unavailable')));
            script.onerror = () => { turnstileLoading = null; reject(new Error('Turnstile failed to load')); };
            document.head.appendChild(script);
        });
    }
    return turnstileLoading;
}

async function renderCaptchas() {
    let turnstile;
    try { turnstile = await loadTurnstile(); }
    catch {
        setAuthError('signin', 'Human verification could not load. Check your connection (or ad blocker) and reload the page.');
        return;
    }
    const theme = document.documentElement.getAttribute('data-theme') === 'light' ? 'light' : 'dark';
    for (const form of Object.keys(CAPTCHA_ACTIONS)) {
        const el = document.getElementById(`${form}-captcha`);
        if (!el || captchaWidgets[form] !== undefined) continue;
        captchaWidgets[form] = turnstile.render(el, {
            sitekey: authConfig.turnstileSiteKey,
            action: CAPTCHA_ACTIONS[form],
            theme,
            // The flexible widget needs ~300px; very narrow phones get the compact one.
            size: window.innerWidth < 360 ? 'compact' : 'flexible',
            'refresh-expired': 'auto',
            'response-field': false,
            callback: () => setAuthError(form, ''),
            'error-callback': () => { setAuthError(form, 'Human verification failed to load. Please try again.'); },
        });
    }
}

/** null = verification not required; '' = required but not completed yet. */
function getCaptchaToken(form) {
    if (!authConfig.turnstileSiteKey) return null;
    const id = captchaWidgets[form];
    if (id === undefined || !window.turnstile) return '';
    return window.turnstile.getResponse(id) || '';
}

function resetCaptcha(form) {
    const id = captchaWidgets[form];
    if (id !== undefined && window.turnstile) window.turnstile.reset(id);
}

// ─── Results of a Google/Apple round trip (/#auth_error=… or /#auth_linked=…) ──
function handleAuthRedirectResult() {
    const match = /^#auth_(error|linked)=([a-z_]{1,40})$/.exec(window.location.hash);
    if (!match) return;
    history.replaceState(null, '', window.location.pathname + window.location.search);
    const [, kind, value] = match;
    if (kind === 'linked') {
        if (!currentUser) return;
        openAccountModal();
        switchAccountTab('security');
        showConnectionMessage(`✓ ${PROVIDER_LABELS[value] || 'Account'} connected. You can now use it to sign in.`, true);
        return;
    }
    const message = AUTH_RESULT_MESSAGES[value] || AUTH_RESULT_MESSAGES.failed;
    if (currentUser) {
        // Only the "connect" flow returns here while signed in.
        openAccountModal();
        switchAccountTab('security');
        showConnectionMessage(message, false);
    } else {
        let tab = 'signin';
        try { tab = sessionStorage.getItem(AUTH_TAB_KEY) === 'signup' ? 'signup' : 'signin'; sessionStorage.removeItem(AUTH_TAB_KEY); } catch { /* ignore */ }
        switchAuthTab(tab);
        setAuthError(tab, message);
    }
}

// ─── My Account → Security → Connected sign-in methods ────────────────────────
function renderConnectedAccounts() {
    const box = document.getElementById('acct-connected');
    if (!box) return;
    const enabled = Object.keys(PROVIDER_LABELS).filter(p => authConfig.providers[p] || linkedProviders.includes(p));
    box.hidden = enabled.length === 0;
    for (const provider of Object.keys(PROVIDER_LABELS)) {
        const row = document.getElementById(`acct-conn-${provider}`);
        if (!row) continue;
        row.hidden = !enabled.includes(provider);
        const isLinked = linkedProviders.includes(provider);
        row.querySelector('.acct-conn-status').hidden = !isLinked;
        const connect = row.querySelector('a');
        connect.hidden = isLinked || !authConfig.providers[provider];
    }
    showConnectionMessage('', true);
}

function showConnectionMessage(message, ok) {
    const el = document.getElementById('acct-conn-msg');
    if (!el) return;
    el.textContent = message;
    el.style.display = message ? 'block' : 'none';
    el.style.color = ok ? 'var(--status-done)' : 'var(--status-danger)';
    el.style.background = ok ? 'color-mix(in srgb, var(--status-done) 8%, transparent)' : 'color-mix(in srgb, var(--status-danger) 8%, transparent)';
    el.style.border = `1px solid ${ok ? 'color-mix(in srgb, var(--status-done) 20%, transparent)' : 'color-mix(in srgb, var(--status-danger) 20%, transparent)'}`;
}
