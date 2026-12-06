// Profile pictures: one small image per user under its own key
// (`avatar:<userId>`), so the main data document stays small.
// The browser resizes the picture before upload; the server re-validates it:
// only PNG / JPEG / WebP, checked by the file's magic bytes (not the claimed
// type), and at most MAX_AVATAR_BYTES.

const { kv: defaultKv } = require('./kvClient');
const { HttpError } = require('../utils/errors');

const MAX_AVATAR_BYTES = 150 * 1024;
const avatarKey = userId => `avatar:${userId}`;

const SIGNATURES = [
    { type: 'image/png',  test: b => b.length > 8 && b[0] === 0x89 && b.toString('ascii', 1, 4) === 'PNG' },
    { type: 'image/jpeg', test: b => b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
    { type: 'image/webp', test: b => b.length > 12 && b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP' },
];

/**
 * Validate a `data:image/...;base64,...` URL. Returns { type, base64 }.
 * @throws {HttpError} 400 for anything that is not a small PNG/JPEG/WebP.
 */
function parseAvatarDataUrl(value) {
    const match = typeof value === 'string' && /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/]+={0,2})$/.exec(value);
    if (!match) throw new HttpError(400, 'Upload a PNG, JPEG or WebP image.');
    const bytes = Buffer.from(match[2], 'base64');
    if (bytes.length > MAX_AVATAR_BYTES) throw new HttpError(400, 'That image is too large. Please choose a smaller one.');
    const actual = SIGNATURES.find(s => s.test(bytes));
    if (!actual) throw new HttpError(400, 'That file is not a valid PNG, JPEG or WebP image.');
    return { type: actual.type, base64: bytes.toString('base64') };
}

function createAvatarStore(kv = defaultKv) {
    return {
        /** @param {{ type: string, base64: string }} image */
        saveAvatar: (userId, image) => kv.set(avatarKey(userId), image),
        getAvatar: async userId => {
            const value = await kv.get(avatarKey(userId));
            return value && value.type && value.base64 ? value : null;
        },
        deleteAvatar: userId => kv.del(avatarKey(userId)),
    };
}

module.exports = { ...createAvatarStore(), createAvatarStore, parseAvatarDataUrl, avatarKey, MAX_AVATAR_BYTES };
