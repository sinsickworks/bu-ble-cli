import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { describe, test } from 'node:test';

import { buildPackage } from '../lib/input.mjs';
import { startShareServer } from '../lib/server.mjs';
import { call, claim, CLI_ROOT, delay } from './helpers.mjs';

const APP = 'http://127.0.0.1:5999';
const ROOM = 'Room_id-0123456789AB';
const SECRET_SOURCE = '<main><h1>Plans</h1><p>SECRET-SOURCE-MARKER</p></main>';
const pkg = buildPackage('Plans <b>&amp;</b> notes', SECRET_SOURCE);

const start = async (t, options = {}) => {
    const steps = [];
    const server = await startShareServer({
        pkg, bytes: Buffer.byteLength(pkg.source), appOrigin: APP, timeoutMs: 5_000,
        onProgress: (step) => steps.push(step), ...options
    });
    t.after(() => {
        server.abort('test_end');
        return server.closed;
    });
    const capability = server.launchUrl.split('#')[1];
    return { server, port: server.port, capability, steps };
};

describe('the share page server', () => {
    test('listens on 127.0.0.1 above 1023 with a capability and a separate nonce', async (t) => {
        const { server, port, capability } = await start(t);
        assert.ok(port > 1023);
        assert.match(server.launchUrl, /^http:\/\/127\.0\.0\.1:[0-9]{4,5}\/#[A-Za-z0-9_-]{43}$/);
        assert.match(server.appUrl, new RegExp(`^${APP.replaceAll('.', '\\.')}/\\?make=1#bu-ble-cli=${port}\\.[A-Za-z0-9_-]{43}$`));
        const nonce = server.appUrl.split('.').pop();
        assert.notEqual(nonce, capability);
        assert.ok(!server.appUrl.includes(capability));
        assert.ok(!server.appUrl.includes('Plans'));
    });

    test('serves the fixed launcher with a strict policy and nothing of the page', async (t) => {
        const { port } = await start(t);
        const response = await call(port, { method: 'GET', path: '/' });
        assert.equal(response.status, 200);
        assert.equal(response.text, await readFile(new URL('launcher/index.html', `file:///${CLI_ROOT.replaceAll('\\', '/')}/`), 'utf8'));
        assert.ok(!response.text.includes('SECRET-SOURCE-MARKER'));
        assert.ok(!response.text.includes('Plans'));
        const policy = response.headers['content-security-policy'];
        for (const rule of ["default-src 'none'", "script-src 'self'", "connect-src 'self'", "frame-ancestors 'none'", "require-trusted-types-for 'script'"]) {
            assert.ok(policy.includes(rule), rule);
        }
        assert.ok(!policy.includes('unsafe'));
        assert.equal(response.headers['cache-control'], 'no-store');
        assert.equal(response.headers['referrer-policy'], 'no-referrer');
        assert.equal(response.headers['x-content-type-options'], 'nosniff');
        assert.equal(response.headers['x-frame-options'], 'DENY');
        assert.equal(response.headers['cross-origin-opener-policy'], 'same-origin-allow-popups');
        for (const asset of ['/launcher.mjs', '/core.mjs']) {
            const script = await call(port, { method: 'GET', path: asset });
            assert.equal(script.status, 200);
            assert.match(script.headers['content-type'], /^text\/javascript/);
        }
        assert.equal((await call(port, { method: 'GET', path: '/launcher.css' })).status, 200);
        assert.equal((await call(port, { method: 'GET', path: '/favicon.svg' })).status, 200);
        for (const missing of ['/index.html', '/../lib/server.mjs', '/%2e%2e/lib/server.mjs', '/?x=1', '/api/claim', '/package.json']) {
            assert.equal((await call(port, { method: 'GET', path: missing })).status, 404, missing);
        }
    });

    test('refuses any other host name, including a rebinding one', async (t) => {
        const { port, capability } = await start(t);
        for (const host of [`localhost:${port}`, `evil.example:${port}`, '127.0.0.1', `127.0.0.1:${port + 1}`, `[::1]:${port}`]) {
            assert.equal((await call(port, { method: 'GET', path: '/', headers: { host } })).status, 421, host);
            assert.equal((await call(port, { path: '/api/claim', headers: { host }, body: { capability } })).status, 421, host);
        }
    });

    test('takes calls only from its own exact origin, as JSON', async (t) => {
        const { port, capability, server } = await start(t);
        const origins = [undefined, 'null', `http://localhost:${port}`, `http://127.0.0.1:${port + 1}`, 'https://bu-ble.com', APP];
        for (const origin of origins) {
            assert.equal((await call(port, { path: '/api/claim', headers: { origin }, body: { capability } })).status, 403, String(origin));
        }
        assert.equal((await call(port, { path: '/api/claim', headers: { 'sec-fetch-site': 'cross-site' }, body: { capability } })).status, 403);
        assert.equal((await call(port, { path: '/api/claim', headers: { 'content-type': 'text/plain' }, body: { capability } })).status, 415);
        assert.equal((await call(port, { method: 'PUT', path: '/api/claim', body: { capability } })).status, 405);
        assert.equal((await call(port, { path: '/api/other', body: { capability } })).status, 404);
        assert.equal((await call(port, { path: '/api/claim', body: '[1]' })).status, 400);
        assert.equal((await call(port, { path: '/api/claim', body: '{oops' })).status, 400);
        assert.equal((await call(port, { path: '/api/claim', body: { capability: 'x'.repeat(9000) } })).status, 413);
        assert.equal(server.claimed, false);
        // Still claimable by the right page after all that.
        assert.equal((await claim(port, capability)).status, 200);
    });

    test('hands the package to the first tab with the capability, once', async (t) => {
        const { port, capability, steps, server } = await start(t);
        assert.equal((await claim(port, 'A'.repeat(43))).status, 403);
        assert.equal((await claim(port, `${capability.slice(0, -1)}${capability.endsWith('A') ? 'B' : 'A'}`)).status, 403);
        assert.equal((await claim(port, '€'.repeat(43))).status, 403);
        const first = await claim(port, capability);
        assert.equal(first.status, 200);
        assert.deepEqual(Object.keys(first.json).sort(), ['appOrigin', 'appUrl', 'bytes', 'nonce', 'package', 'remainingMs', 'session', 'title']);
        assert.deepEqual(first.json.package, pkg);
        assert.equal(first.json.appOrigin, APP);
        assert.equal(first.json.appUrl, server.appUrl);
        assert.match(first.json.session, /^[A-Za-z0-9_-]{43}$/);
        assert.match(first.json.nonce, /^[A-Za-z0-9_-]{43}$/);
        assert.notEqual(first.json.session, capability);
        assert.ok(first.json.remainingMs > 4_000 && first.json.remainingMs <= 5_000);
        assert.deepEqual(steps, ['claimed']);
        const second = await claim(port, capability);
        assert.equal(second.status, 409);
        assert.ok(!second.text.includes('SECRET-SOURCE-MARKER'));
    });

    test('needs the session for progress and results', async (t) => {
        const { port, capability, steps } = await start(t);
        assert.equal((await call(port, { path: '/api/progress', body: { session: capability, step: 'opened' } })).status, 403);
        const { json } = await claim(port, capability);
        assert.equal((await call(port, { path: '/api/progress', body: { session: 'A'.repeat(43), step: 'opened' } })).status, 403);
        assert.equal((await call(port, { path: '/api/result', body: { session: capability, outcome: 'cancelled' } })).status, 403);
        assert.equal((await call(port, { path: '/api/progress', body: { session: json.session, step: 'nope' } })).status, 400);
        assert.equal((await call(port, { path: '/api/progress', body: { session: json.session, step: 'opened' } })).status, 204);
        assert.equal((await call(port, { path: '/api/progress', body: { session: json.session, step: 'offered' } })).status, 204);
        assert.equal((await call(port, { path: '/api/result', body: { session: json.session, outcome: 'maybe' } })).status, 400);
        assert.deepEqual(steps, ['claimed', 'opened', 'offered']);
    });

    test('a verified live link ends the session and closes the server', async (t) => {
        const { port, capability, server } = await start(t);
        const { json } = await claim(port, capability);
        const response = await call(port, { path: '/api/result', body: { session: json.session, outcome: 'live', url: `${APP}/${ROOM}` } });
        assert.equal(response.status, 200);
        assert.deepEqual(await server.outcome, { outcome: 'live', url: `${APP}/${ROOM}` });
        await server.closed;
        await assert.rejects(call(port, { method: 'GET', path: '/' }));
    });

    for (const [name, url] of [
        ['another origin', `https://bu-ble.com/${ROOM}`],
        ['a query', `${APP}/${ROOM}?owner=1`],
        ['a fragment', `${APP}/${ROOM}#key`],
        ['a short id', `${APP}/short`],
        ['no link', undefined]
    ]) {
        test(`a live link with ${name} is not used`, async (t) => {
            const { port, capability, server } = await start(t);
            const { json } = await claim(port, capability);
            const response = await call(port, { path: '/api/result', body: { session: json.session, outcome: 'live', url } });
            assert.equal(response.status, 422);
            assert.deepEqual(await server.outcome, { outcome: 'invalid_result' });
        });
    }

    test('passes on cancellation, closing and bu-ble errors', async (t) => {
        const cases = [
            [{ outcome: 'cancelled' }, { outcome: 'cancelled' }],
            [{ outcome: 'window_closed' }, { outcome: 'window_closed' }],
            [{ outcome: 'launcher_closed' }, { outcome: 'launcher_closed' }],
            [{ outcome: 'invalid' }, { outcome: 'invalid_result' }],
            [{ outcome: 'error', code: 'mint_failed' }, { outcome: 'error', code: 'mint_failed' }],
            [{ outcome: 'error', code: 'host-failed' }, { outcome: 'error', code: 'host-failed' }],
            [{ outcome: 'error', code: 'webrtc-unavailable' }, { outcome: 'error', code: 'webrtc-unavailable' }],
            [{ outcome: 'error', code: 'Bad Code!' }, { outcome: 'error', code: 'app_error' }],
            [{ outcome: 'error' }, { outcome: 'error', code: 'app_error' }]
        ];
        for (const [body, expected] of cases) {
            const { port, capability, server } = await start(t);
            const { json } = await claim(port, capability);
            const response = await call(port, { path: '/api/result', body: { session: json.session, ...body } });
            assert.equal(response.status, expected.outcome === 'invalid_result' ? 422 : 200);
            assert.deepEqual(await server.outcome, expected);
            await server.closed;
        }
    });

    test('times out by itself and stops listening', async (t) => {
        const { port, capability, server } = await start(t, { timeoutMs: 150 });
        await claim(port, capability);
        assert.deepEqual(await server.outcome, { outcome: 'timeout' });
        await server.closed;
        await assert.rejects(claim(port, capability));
    });

    test('the first outcome wins', async (t) => {
        const { port, capability, server } = await start(t);
        const { json } = await claim(port, capability);
        server.abort('interrupted');
        assert.deepEqual(await server.outcome, { outcome: 'interrupted' });
        await server.closed;
        await assert.rejects(call(port, { path: '/api/result', body: { session: json.session, outcome: 'cancelled' } }));
    });

    test('a timeout before the claim needs no browser at all', async (t) => {
        const { server } = await start(t, { timeoutMs: 50 });
        await delay(10);
        assert.equal(server.claimed, false);
        assert.deepEqual(await server.outcome, { outcome: 'timeout' });
    });

    test('refuses to serve anything but a share package', async () => {
        await assert.rejects(startShareServer({ pkg: { ...pkg, pieces: [{ id: 'mail', version: 1 }] }, bytes: 1, appOrigin: APP, timeoutMs: 1000 }));
    });
});
