import { randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';

import { isSharePackage } from './input.mjs';
import { verifyGuestUrl } from './origin.mjs';

/**
 * The one-shot share page on http://127.0.0.1:PORT (docs/cli-share-v1.md,
 * "Browser handoff"). It serves a fixed launcher with nothing of the page in
 * it, hands the package to the one tab that presents the capability, and
 * takes one outcome back. Then it closes.
 *
 * State is a few fields for one session: no list grows with requests.
 */

const LAUNCHER_DIR = new URL('../launcher/', import.meta.url);
const ASSETS = [
    ['/', 'index.html', 'text/html; charset=utf-8'],
    ['/launcher.css', 'launcher.css', 'text/css; charset=utf-8'],
    ['/launcher.mjs', 'launcher.mjs', 'text/javascript; charset=utf-8'],
    ['/core.mjs', 'core.mjs', 'text/javascript; charset=utf-8'],
    ['/favicon.svg', 'favicon.svg', 'image/svg+xml']
];

const PAGE_POLICY = [
    "default-src 'none'",
    "script-src 'self'",
    "style-src 'self'",
    "img-src 'self'",
    "connect-src 'self'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
    "require-trusted-types-for 'script'",
    "trusted-types 'none'"
].join('; ');
const API_POLICY = "default-src 'none'; frame-ancestors 'none'";

const MAX_BODY_BYTES = 8 * 1024;
const APP_ERROR_CODE = /^[a-z][a-z0-9_-]{0,63}$/;
/** Outcomes the share page may report. `invalid`: bu-ble sent a link the page refused. */
const PLAIN_OUTCOMES = new Map([
    ['cancelled', 'cancelled'],
    ['window_closed', 'window_closed'],
    ['launcher_closed', 'launcher_closed'],
    ['invalid', 'invalid_result']
]);

/** 32 random bytes as 43 unpadded base64url characters. */
export const randomToken = () => randomBytes(32).toString('base64url');

const sameSecret = (given, expected) => {
    if (typeof given !== 'string' || typeof expected !== 'string') return false;
    const a = Buffer.from(given, 'utf8');
    const b = Buffer.from(expected, 'utf8');
    return a.length === b.length && timingSafeEqual(a, b);
};

const isPlainObject = (value) =>
    value !== null && typeof value === 'object' && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;

const COMMON_HEADERS = {
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'cross-origin-resource-policy': 'same-origin',
    'x-frame-options': 'DENY'
};

/**
 * Start the share page. Resolves once it listens.
 *
 * - `outcome` resolves exactly once: `{ outcome: 'live', url }`, `{ outcome: 'error', code }`,
 *   or `{ outcome }` for cancelled, window_closed, launcher_closed, invalid_result, timeout
 *   and whatever `abort(reason)` was given.
 * - `closed` resolves when the server has stopped listening.
 */
export const startShareServer = async ({ pkg, bytes, appOrigin, timeoutMs, onProgress = () => {} }) => {
    if (!isSharePackage(pkg)) throw new Error('Refusing to serve a package outside the share contract.');
    const assets = new Map(ASSETS.map(([route, file, type]) => [route, { body: readFileSync(new URL(file, LAUNCHER_DIR)), type }]));
    const capability = randomToken();
    const nonce = randomToken();
    let session = null;
    /** 'open' → 'claimed' → 'done' */
    let phase = 'open';
    let settle;
    const outcome = new Promise((resolve) => { settle = resolve; });
    let markClosed;
    const closed = new Promise((resolve) => { markClosed = resolve; });

    const server = createServer({ headersTimeout: 10_000, requestTimeout: 15_000, keepAliveTimeout: 2_000, maxHeaderSize: 16 * 1024 });
    server.maxConnections = 32;
    server.on('close', () => markClosed());

    await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen({ host: '127.0.0.1', port: 0, exclusive: true }, () => {
            server.off('error', reject);
            resolve();
        });
    });
    const { port } = server.address();
    if (!(port > 1023)) {
        server.close();
        throw new Error('The system gave a privileged port.');
    }
    const localOrigin = `http://127.0.0.1:${port}`;
    const expectedHost = `127.0.0.1:${port}`;
    const appUrl = `${appOrigin}/?make=1#bu-ble-cli=${port}.${nonce}`;
    const deadline = Date.now() + timeoutMs;

    let stopping = false;
    const shutdown = () => {
        if (stopping) return;
        stopping = true;
        server.close();
        server.closeAllConnections();
    };
    const finish = (result) => {
        if (phase === 'done') return false;
        phase = 'done';
        clearTimeout(timer);
        settle(result);
        return true;
    };
    const timer = setTimeout(() => {
        if (finish({ outcome: 'timeout' })) shutdown();
    }, timeoutMs);

    const send = (res, status, body, { close = false, headers = {} } = {}) => {
        const payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
        res.writeHead(status, {
            ...COMMON_HEADERS,
            'content-security-policy': API_POLICY,
            ...(payload ? { 'content-type': 'application/json; charset=utf-8', 'content-length': payload.length } : {}),
            ...(close ? { connection: 'close' } : {}),
            ...headers
        });
        res.end(payload ?? undefined);
    };

    const readJson = (req) => new Promise((resolve) => {
        const declared = Number(req.headers['content-length']);
        if (declared > MAX_BODY_BYTES) {
            resolve({ status: 413 });
            return;
        }
        const chunks = [];
        let size = 0;
        req.on('data', (chunk) => {
            size += chunk.length;
            if (size > MAX_BODY_BYTES) {
                req.removeAllListeners('data');
                req.pause();
                resolve({ status: 413 });
                return;
            }
            chunks.push(chunk);
        });
        req.on('end', () => {
            if (size > MAX_BODY_BYTES) return;
            try {
                const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
                resolve(isPlainObject(value) ? { value } : { status: 400 });
            } catch {
                resolve({ status: 400 });
            }
        });
        req.on('error', () => resolve({ status: 400 }));
    });

    const claim = (res, body) => {
        if (phase === 'done') return send(res, 410, { error: 'ended' });
        if (!sameSecret(body.capability, capability)) return send(res, 403, { error: 'capability' });
        if (phase === 'claimed') return send(res, 409, { error: 'used' });
        phase = 'claimed';
        session = randomToken();
        onProgress('claimed');
        return send(res, 200, {
            session, nonce, appOrigin, appUrl,
            remainingMs: Math.max(0, deadline - Date.now()),
            title: pkg.title, bytes,
            package: pkg
        });
    };

    const progress = (res, body) => {
        if (body.step !== 'opened' && body.step !== 'offered') return send(res, 400, { error: 'step' });
        onProgress(body.step);
        return send(res, 204);
    };

    const result = (res, body) => {
        let next;
        if (body.outcome === 'live') {
            const url = verifyGuestUrl(body.url, appOrigin);
            next = url ? { outcome: 'live', url } : { outcome: 'invalid_result' };
        } else if (body.outcome === 'error') {
            next = { outcome: 'error', code: typeof body.code === 'string' && APP_ERROR_CODE.test(body.code) ? body.code : 'app_error' };
        } else if (PLAIN_OUTCOMES.has(body.outcome)) {
            next = { outcome: PLAIN_OUTCOMES.get(body.outcome) };
        } else {
            return send(res, 400, { error: 'outcome' });
        }
        finish(next);
        res.once('finish', shutdown);
        res.once('close', shutdown);
        if (next.outcome === 'invalid_result') return send(res, 422, { ok: false }, { close: true });
        return send(res, 200, { ok: true }, { close: true });
    };

    server.on('request', async (req, res) => {
        res.on('error', () => {});
        // Exactly this host: a DNS name that points here (rebinding) is not this page.
        if (req.headers.host !== expectedHost) return send(res, 421, { error: 'host' }, { close: true });
        if (req.method === 'GET' || req.method === 'HEAD') {
            const asset = assets.get(req.url);
            if (!asset) return send(res, 404, { error: 'not_found' });
            const html = req.url === '/';
            res.writeHead(200, {
                ...COMMON_HEADERS,
                'content-type': asset.type,
                'content-length': asset.body.length,
                'content-security-policy': html ? PAGE_POLICY : API_POLICY,
                ...(html ? {
                    // The share page opens bu-ble and must keep that tab as its peer.
                    'cross-origin-opener-policy': 'same-origin-allow-popups',
                    'permissions-policy': 'camera=(), microphone=(), geolocation=()'
                } : {})
            });
            return res.end(req.method === 'HEAD' ? undefined : asset.body);
        }
        if (req.method !== 'POST') return send(res, 405, { error: 'method' }, { headers: { allow: 'GET, HEAD, POST' } });
        // Only the share page itself, from this exact origin.
        if (req.headers.origin !== localOrigin) return send(res, 403, { error: 'origin' }, { close: true });
        const site = req.headers['sec-fetch-site'];
        if (site !== undefined && site !== 'same-origin') return send(res, 403, { error: 'origin' }, { close: true });
        if (!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(req.headers['content-type'] ?? '')) {
            return send(res, 415, { error: 'type' }, { close: true });
        }
        const route = req.url;
        if (route !== '/api/claim' && route !== '/api/progress' && route !== '/api/result') {
            return send(res, 404, { error: 'not_found' }, { close: true });
        }
        const { value: body, status } = await readJson(req);
        if (!body) return send(res, status, { error: 'body' }, { close: true });
        if (route === '/api/claim') return claim(res, body);
        if (phase === 'done') return send(res, 410, { error: 'ended' });
        if (phase !== 'claimed' || !sameSecret(body.session, session)) return send(res, 403, { error: 'session' });
        return route === '/api/progress' ? progress(res, body) : result(res, body);
    });

    return {
        port,
        launchUrl: `${localOrigin}/#${capability}`,
        appUrl,
        outcome,
        closed,
        get claimed() { return phase !== 'open'; },
        remainingMs: () => Math.max(0, deadline - Date.now()),
        /** Stop now, e.g. on Ctrl+C. The first outcome wins. */
        abort(reason) {
            finish({ outcome: reason });
            shutdown();
        }
    };
};
