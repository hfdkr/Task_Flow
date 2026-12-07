require('dotenv').config();

const createApp = require('./app');
const bootstrapAdmin = require('./bootstrapAdmin');
const env = require('./config/env');

bootstrapAdmin()
    .then(() => {
        const app = createApp();
        app.listen(env.PORT, () => {
            console.log(`[TaskFlow] Server running → http://localhost:${env.PORT}`);
            // Names only, never values: explains why a sign-in button is missing.
            const state = on => (on ? 'on' : 'off');
            console.log(`[TaskFlow] Sign-in options: Google ${state(env.OAUTH.google.enabled)} (GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET), ` +
                `Apple ${state(env.OAUTH.apple.enabled)} (APPLE_CLIENT_ID, APPLE_TEAM_ID, APPLE_KEY_ID, APPLE_PRIVATE_KEY), ` +
                `Turnstile ${state(env.TURNSTILE.enabled)} (TURNSTILE_SITE_KEY, TURNSTILE_SECRET_KEY)`);
        });
    })
    .catch(err => {
        console.error('[TaskFlow] Bootstrap error:', err);
        process.exit(1);
    });
