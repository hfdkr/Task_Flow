// CSRF defence for the JSON API (in addition to SameSite=Lax session cookies
// and JSON-only bodies): a state-changing request must come from this site.
//
// Browsers send `Origin` on every cross-origin POST/PUT/DELETE and
// `Sec-Fetch-Site` on all requests; non-browser clients (tests, curl) send
// neither and have no cookies to abuse, so they are allowed.
//
// The Apple callback is exempt: Apple posts to it cross-site by design, and it
// is protected by its one-time state + browser-binding cookie instead.

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const EXEMPT_PATHS = new Set(['/api/auth/apple/callback']);

function requireSameOrigin(req, res, next) {
    // baseUrl + path: this middleware is mounted under /api, where req.path alone lacks the prefix.
    if (SAFE_METHODS.has(req.method) || EXEMPT_PATHS.has(req.baseUrl + req.path)) return next();
    const reject = () => res.status(403).json({ success: false, message: 'Cross-site request blocked' });

    const fetchSite = req.get('sec-fetch-site');
    if (fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'none') return reject();

    const origin = req.get('origin');
    if (origin) {
        let originHost;
        try { originHost = new URL(origin).host; } catch { return reject(); }
        if (originHost !== req.get('host')) return reject();
    }
    next();
}

module.exports = { requireSameOrigin };
