const express = require('express');
const path = require('path');
const session = require('express-session');
const helmet = require('helmet');
const env = require('./config/env');
const KVSessionStore = require('./store/kvSessionStore');
const { kv, storageInfo } = require('./store/kvClient');
const { apiNotFound, errorHandler } = require('./middleware/errorHandler');
const { safeErrorMessage } = require('./utils/errors');
const { requireSameOrigin } = require('./middleware/sameOrigin');

const authRoutes = require('./routes/auth.routes');
const oauthRoutes = require('./routes/oauth.routes');
const taskRoutes = require('./routes/tasks.routes');
const projectRoutes = require('./routes/projects.routes');
const memberRoutes = require('./routes/members.routes');
const accountRoutes = require('./routes/account.routes');
const adminRoutes = require('./routes/admin.routes');

const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const HEALTH_TIMEOUT_MS = 3000;

function createApp() {
    const app = express();

    // Vercel (and most PaaS hosts) sit behind a reverse proxy — required for
    // secure cookies and correct client IPs to work.
    app.set('trust proxy', 1);

    app.use(helmet({ contentSecurityPolicy: false }));
    // No CORS: the frontend is served from this same origin, so no other site
    // needs (or gets) credentialed access to the API.
    app.use('/api', requireSameOrigin);

    // Registered BEFORE the session middleware: neither the health check
    // nor the public page/assets need a session, so they keep working (and
    // the page can show a proper error) even while Redis is unreachable.
    app.get('/api/health', healthCheck);
    app.use(express.static(PUBLIC_DIR));

    // Profile pictures are sent as data URLs (~200 KB max after the store's
    // 150 KB image cap); every other route keeps Express's 100 KB default.
    app.use('/api/account/avatar', express.json({ limit: '256kb' }));
    app.use(express.json());
    app.use(session({
        store: new KVSessionStore(),
        secret: env.SESSION_SECRET,
        resave: false,
        saveUninitialized: false,
        cookie: {
            secure: env.IS_PRODUCTION,
            httpOnly: true,
            sameSite: 'lax',
            maxAge: 24 * 60 * 60 * 1000,
        },
    }));

    app.use('/api', authRoutes);
    app.use('/api', oauthRoutes);
    app.use('/api/tasks', taskRoutes);
    app.use('/api/projects', projectRoutes);
    app.use('/api/members', memberRoutes);
    app.use('/api/account', accountRoutes);
    app.use('/api/admin', adminRoutes);

    app.use('/api', apiNotFound);
    app.use(errorHandler);

    return app;
}

/**
 * Real connectivity check: PINGs the store with a time limit.
 * Response: { status: 'ok'|'error', storage: 'redis'|'file'|'unavailable' } —
 * never env var names, values or error details. 503 when the store fails.
 */
async function healthCheck(req, res) {
    let timer;
    const ping = Promise.resolve().then(() => kv.ping());
    const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Storage ping timed out')), HEALTH_TIMEOUT_MS); });
    ping.catch(() => {}); // a late failure after the timeout must not become an unhandled rejection
    try {
        await Promise.race([ping, timeout]);
        res.status(200).json({ status: 'ok', storage: storageInfo.backend });
    } catch (err) {
        console.error('[TaskFlow] Health check failed:', safeErrorMessage(err));
        res.status(503).json({ status: 'error', storage: storageInfo.backend });
    } finally {
        clearTimeout(timer);
    }
}

module.exports = createApp;
