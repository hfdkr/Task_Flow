# Sign-in setup: Gmail SMTP, Turnstile, Google, Apple

Each feature switches on by itself once its environment variables are set, and
stays off (without breaking anything) while they are missing:

| Feature | Turns on when these are set | Without them |
|---|---|---|
| Password-reset emails | `SMTP_USER`, `SMTP_APP_PASSWORD` | "Send reset link" says email reset is unavailable; the security question still works |
| Human verification (Turnstile) | `TURNSTILE_SITE_KEY`, `TURNSTILE_SECRET_KEY` | Sign-in/sign-up work without a CAPTCHA |
| Continue with Google | `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | Button is shown; clicking it says this option hasn't been set up yet |
| Continue with Apple | `APPLE_CLIENT_ID`, `APPLE_TEAM_ID`, `APPLE_KEY_ID`, `APPLE_PRIVATE_KEY` | Button is shown; clicking it says this option hasn't been set up yet |

Never put real values in source files or commit them. Set them in your local
`.env` (gitignored) and in Vercel → Project → Settings → Environment Variables,
marking every secret as **Sensitive**.

Below, `https://YOUR-DOMAIN` is the public address of the app — the same value
as `APP_URL` (on Vercel it defaults to the project's production URL; set
`APP_URL` explicitly if you use a custom domain).

---

## 1. Gmail SMTP (password-reset emails)

1. Sign in to the Gmail account that will send the emails.
2. Turn on **2-Step Verification**: https://myaccount.google.com/security
3. Create an **App Password**: https://myaccount.google.com/apppasswords
   (name it e.g. "Workbase"). Copy the 16-character password. Never use the
   account's normal password.
4. Set:

| Variable | Value |
|---|---|
| `SMTP_HOST` | `smtp.gmail.com` |
| `SMTP_PORT` | `465` |
| `SMTP_SECURE` | `true` |
| `SMTP_USER` | the Gmail address |
| `SMTP_APP_PASSWORD` | the App Password (Sensitive) |
| `FROM_EMAIL` | `Task Flow <the-same-address@gmail.com>` — must be `SMTP_USER` or an alias verified in Gmail's "Send mail as" |

Personal Gmail accounts can send roughly 500 emails per day.

**Apple private relay addresses:** people who choose "Hide My Email" with
Apple get an `@privaterelay.appleid.com` address. Apple only forwards mail to
it from senders you register: Apple Developer → Certificates, Identifiers &
Profiles → Services → **Sign in with Apple for Email Communication** →
add the `SMTP_USER` address. Otherwise their reset emails are dropped.

---

## 2. Cloudflare Turnstile (human verification)

1. Cloudflare dashboard → **Turnstile** → **Add widget**
   (https://dash.cloudflare.com/?to=/:account/turnstile). A Cloudflare account
   is free; your domain does not need to be on Cloudflare.
2. Widget name: `Workbase`. Hostnames: your production domain (e.g.
   `your-project.vercel.app` or your custom domain), plus `localhost` if you
   want it locally.
3. Widget mode: **Managed** (recommended). Pre-clearance: off.
4. Copy the **Site Key** and **Secret Key** and set:

| Variable | Value |
|---|---|
| `TURNSTILE_SITE_KEY` | the Site Key (public; sent to the browser) |
| `TURNSTILE_SECRET_KEY` | the Secret Key (Sensitive) |

How it is enforced: the server sends every token to Cloudflare's siteverify
API and accepts it only if Cloudflare confirms it, it was produced on the
matching form (`login` / `register` action), for this hostname (production),
and it has not been used before. If Cloudflare is unreachable, sign-in and
sign-up are refused (fail closed) with a "try again shortly" message.

For local testing you can use Cloudflare's test keys (site key
`1x00000000000000000000AA`, secret `1x0000000000000000000000000000000AA`),
which always pass.

---

## 3. Google ("Continue with Google")

1. Google Cloud Console → create or pick a project: https://console.cloud.google.com/
2. **APIs & Services → OAuth consent screen** (Google Auth Platform → Branding):
   - User type **External**; app name, support email, logo (optional).
   - Authorized domains: your app's domain. `vercel.app` is a shared domain
     you don't own; if Google won't accept it (or asks you to verify it) when
     you publish the app, use a custom domain for production.
   - Scopes: `openid`, `email`, `profile` (nothing else).
   - While in **Testing**, add your testers under Audience → Test users;
     **Publish** the app when ready for everyone.
3. **APIs & Services → Credentials → Create credentials → OAuth client ID**:
   - Application type: **Web application**.
   - Authorized JavaScript origins: `https://YOUR-DOMAIN`
   - Authorized redirect URIs: `https://YOUR-DOMAIN/api/auth/google/callback`
     (add `http://localhost:3000/api/auth/google/callback` for local testing).
4. Set:

| Variable | Value |
|---|---|
| `GOOGLE_CLIENT_ID` | `….apps.googleusercontent.com` |
| `GOOGLE_CLIENT_SECRET` | the client secret (Sensitive) |

Vercel Preview deployments use their own branch URLs; Google only accepts
redirect URIs registered in step 3, so either register the Preview URL too or
leave the Google variables unset for Preview.

---

## 4. Apple ("Continue with Apple")

Requires a paid Apple Developer Program membership.

1. https://developer.apple.com/account → **Certificates, Identifiers & Profiles**.
2. **Identifiers → App IDs → +**: create an App ID (e.g. `com.yourname.workbase`)
   with the **Sign in with Apple** capability enabled.
3. **Identifiers → Services IDs → +**: create a Services ID
   (e.g. `com.yourname.workbase.web`). This is `APPLE_CLIENT_ID`.
   Enable **Sign in with Apple → Configure**:
   - Primary App ID: the App ID from step 2.
   - Domains and Subdomains: `YOUR-DOMAIN` (no `https://`).
   - Return URLs: `https://YOUR-DOMAIN/api/auth/apple/callback`
   Apple requires HTTPS and a real domain — `localhost` cannot be used, so
   Apple sign-in can only be tried on a deployed site.
4. **Keys → +**: create a key with **Sign in with Apple** enabled, linked to the
   App ID. Download the `.p8` file (only possible once) and note the **Key ID**.
5. Your **Team ID** is shown at the top right of the developer portal (Membership).
6. Set:

| Variable | Value |
|---|---|
| `APPLE_CLIENT_ID` | the Services ID, e.g. `com.yourname.workbase.web` |
| `APPLE_TEAM_ID` | 10-character Team ID |
| `APPLE_KEY_ID` | 10-character Key ID |
| `APPLE_PRIVATE_KEY` | the full contents of the `.p8` file, including the `-----BEGIN PRIVATE KEY-----` / `-----END PRIVATE KEY-----` lines (Sensitive). Real line breaks or `\n` sequences both work. |

7. **Register your sender with Apple's Private Email Relay.** Users who choose
   "Hide My Email" sign up with a `…@privaterelay.appleid.com` address. Apple
   only forwards mail to those addresses from senders you have registered, and
   silently drops everything else, so password-reset emails would never arrive.
   - Go to **Certificates, Identifiers & Profiles → Services → Sign in with
     Apple for Email Communication → Configure**.
   - Under **Email Sources**, add the exact address that sends the emails: the
     address in `FROM_EMAIL`, which is `SMTP_USER` by default (section 1). If
     you send from your own domain, you can register the domain instead.
   - Apple checks that the source passes SPF (and DKIM for domains). Gmail
     sent through `smtp.gmail.com` already passes. For a custom domain, publish
     the SPF/DKIM records your email provider gives you.
   - If `FROM_EMAIL` changes later, register the new address too.

The server creates Apple's client secret itself (a 5-minute ES256 JWT signed
with the `.p8` key) for each sign-in; you never need to generate one.

---

## 5. How accounts are matched (Google & Apple)

- A provider account is identified by its stable ID (`sub`), never by email alone.
- **First time, email not used here** → a new **Member** account is created
  (the first account in an empty workspace still becomes admin; the Owner is
  still whoever's email equals `OWNER_EMAIL`). It gets a random unusable
  password; the person can set one later with "Forgot password?".
- **First time, email already belongs to an account** → refused with
  "An account with this email already exists…". Accounts are **not** linked
  automatically, because email addresses of password accounts were never
  verified: someone could otherwise pre-register a victim's address and keep
  access after the victim signs in with Google. To link, the person signs in
  with their password and uses **My Account → Security → Connect**.
- Apple shares the email (often a private relay address) only on the first
  authorization; later sign-ins are matched by `sub`.
- Roles, project access and ownership are never changed by signing in with a provider.

## 6. Vercel

Vercel → Project → **Settings → Environment Variables**, environment
**Production** (and Preview only if you want the feature there — remember
Preview shares the production database). Add the variables from the sections
above; tick **Sensitive** for `SMTP_APP_PASSWORD`, `TURNSTILE_SECRET_KEY`,
`GOOGLE_CLIENT_SECRET` and `APPLE_PRIVATE_KEY`. Environment variable changes
only apply to new deployments, so redeploy afterwards.
