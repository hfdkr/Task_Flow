// Mapping a verified Google/Apple identity to a Workbase account.
//
// Identities are matched by the provider's stable subject id (`sub`), stored
// on the user as `oauth.<provider>.sub` — never by email alone. Rules:
//
//   1. `sub` already linked to an account     -> sign in to that account.
//   2. no link, and the email is unused        -> create a new Member account
//      (the very first account still becomes admin, exactly like sign-up).
//   3. no link, but the email belongs to an existing account -> REFUSE.
//      Workbase never verified the email of password accounts, so linking
//      automatically would let someone pre-register a victim's address and
//      keep access after the victim signs in with Google ("account
//      pre-hijacking"). The owner of the account links it explicitly instead:
//      signed in with their password, via My Account -> Connected accounts.
//
// Roles, project access and ownership are never changed here: an existing
// account keeps everything; the Owner is still decided by OWNER_EMAIL.

const crypto = require('crypto');
const bcrypt = require('bcrypt');
const env = require('../config/env');
const { sanitize } = require('../utils/sanitize');
const { nextId } = require('../utils/records');
const { readUsers, updateData } = require('../store/jsonStore');
const { OAuthError } = require('./oauth');

const linkedSub = (user, provider) => (user && user.oauth && user.oauth[provider] && user.oauth[provider].sub) || null;
const findLinkedUser = (users, provider, sub) => users.find(u => linkedSub(u, provider) === sub) || null;

/** Provider names linked to this account, for the account screen. */
const linkedProviders = user => Object.keys((user && user.oauth) || {}).filter(p => linkedSub(user, p));

const linkRecord = identity => ({
    sub: identity.sub,
    email: identity.email || null,
    ...(identity.isPrivateEmail && { privateRelay: true }),
    linkedAt: new Date().toISOString(),
});

function defaultName(identity) {
    if (identity.name) return identity.name;
    // Apple private relay addresses make a poor display name.
    if (identity.isPrivateEmail) return `${identity.provider === 'apple' ? 'Apple' : 'New'} user`;
    return identity.email.split('@')[0].slice(0, 60) || 'New user';
}

/**
 * @param {{ provider: string, sub: string, email: string, emailVerified: boolean, isPrivateEmail: boolean, name: string }} identity
 * @returns {Promise<{ user: object, created: boolean }>}
 */
async function signInWithIdentity(identity) {
    const { provider, sub } = identity;
    const existing = findLinkedUser(await readUsers(), provider, sub);
    if (existing) return { user: existing, created: false };

    if (!identity.email) throw new OAuthError('email_missing');
    if (!identity.emailVerified) throw new OAuthError('email_unverified');

    // An unguessable password nobody knows: the account signs in with the
    // provider, and can set a real password later through "Forgot password?".
    const password = await bcrypt.hash(crypto.randomBytes(32).toString('hex'), env.SALT_ROUNDS);
    const name = sanitize(defaultName(identity));

    return updateData(d => {
        // Re-checked atomically: a parallel callback may have just linked/created it.
        const linked = findLinkedUser(d.users, provider, sub);
        if (linked) return { data: d, result: { user: linked, created: false } };
        if (d.users.some(u => u.email === identity.email)) throw new OAuthError('account_exists');
        const newUser = {
            id: nextId(d.users),
            name,
            email: identity.email,
            password,
            role: d.users.length === 0 ? 'admin' : 'member',
            createdAt: new Date().toISOString(),
            oauth: { [provider]: linkRecord(identity) },
        };
        const hasMember = d.members.some(m => m.name.toLowerCase().trim() === name.toLowerCase());
        const members = hasMember ? d.members : [...d.members, { id: nextId(d.members), name }];
        return { data: { ...d, users: [...d.users, newUser], members }, result: { user: newUser, created: true } };
    });
}

/**
 * Link a provider identity to an account whose owner is signed in.
 * @param {number} userId
 * @param {number} startedAt  when the link flow began (ms)
 */
async function linkIdentityToUser(userId, startedAt, identity) {
    const { provider, sub } = identity;
    return updateData(d => {
        const user = d.users.find(u => u.id === userId);
        // Deleted, or the password was reset after the flow started: don't trust it.
        if (!user || (user.sessionsValidAfter && Number(user.sessionsValidAfter) > startedAt)) throw new OAuthError('signin_required');
        const owner = findLinkedUser(d.users, provider, sub);
        if (owner && owner.id === userId) return { data: d, result: user };
        if (owner) throw new OAuthError('already_linked');
        if (linkedSub(user, provider)) throw new OAuthError('provider_in_use');
        const updated = { ...user, oauth: { ...(user.oauth || {}), [provider]: linkRecord(identity) } };
        return { data: { ...d, users: d.users.map(u => (u.id === userId ? updated : u)) }, result: updated };
    });
}

module.exports = { signInWithIdentity, linkIdentityToUser, linkedProviders, linkedSub };
