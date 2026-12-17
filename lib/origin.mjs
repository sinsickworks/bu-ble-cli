import { CliError } from './errors.mjs';

/** The only destination outside local tests. */
export const PRODUCTION_ORIGIN = 'https://bu-ble.com';

/** A room id as the guest URL carries it (docs/cli-share-v1.md). */
export const ROOM_ID = /^[A-Za-z0-9_-]{16,64}$/;

const DEV_ORIGIN = /^http:\/\/127\.0\.0\.1:([1-9][0-9]{3,4})$/;

/**
 * Where the browser handoff goes: https://bu-ble.com, or for local tests only
 * BUBLE_DEV_ORIGIN=http://127.0.0.1:PORT with an explicit port from 1024 to
 * 65535. Any other value is refused rather than ignored, so a test input never
 * falls through to production.
 */
export const trustedOrigin = (env) => {
    const dev = env.BUBLE_DEV_ORIGIN;
    if (dev === undefined) return PRODUCTION_ORIGIN;
    const match = typeof dev === 'string' ? DEV_ORIGIN.exec(dev) : null;
    const port = match ? Number(match[1]) : 0;
    if (port < 1024 || port > 65535) {
        throw new CliError('bad_dev_origin',
            'BUBLE_DEV_ORIGIN must be exactly http://127.0.0.1:PORT with a port from 1024 to 65535. It is for local tests only; unset it to use https://bu-ble.com.');
    }
    return dev;
};

/**
 * The guest address, or null. Exactly `<origin>/<roomId>`: no other origin,
 * port, path, query, fragment or credentials. Checked again here, whatever the
 * share page in the browser already checked.
 */
export const verifyGuestUrl = (url, origin) => {
    if (typeof url !== 'string' || !url.startsWith(`${origin}/`)) return null;
    const id = url.slice(origin.length + 1);
    if (!ROOM_ID.test(id)) return null;
    let parsed;
    try {
        parsed = new URL(url);
    } catch {
        return null;
    }
    if (parsed.origin !== origin || parsed.pathname !== `/${id}` || parsed.search !== '' || parsed.hash !== '' ||
        parsed.username !== '' || parsed.password !== '' || parsed.href !== url) {
        return null;
    }
    return url;
};
