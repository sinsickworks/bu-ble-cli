import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { describe, test } from 'node:test';

import { CliError } from '../lib/errors.mjs';
import { buildPackage } from '../lib/input.mjs';
import { BROWSER_ERRORS, manualLinkText, share } from '../lib/share.mjs';
import { call, capture, claim, delay, LINK } from './helpers.mjs';

const APP = 'http://127.0.0.1:5999';
const ROOM = 'Room_id-0123456789AB';
const pkg = buildPackage('Plans', '<main><p>SECRET-SOURCE-MARKER</p></main>');
const env = { BUBLE_DEV_ORIGIN: APP };

/** The exact manual-mode block: three lines, the link alone on the second. */
const MANUAL_BLOCK = /bu-ble: Open this one-time link in your browser to review and share your page:\n(http:\/\/127\.0\.0\.1:([0-9]{4,5})\/#([A-Za-z0-9_-]{43}))\nbu-ble: Keep this terminal open\. Waiting up to ([0-9]+) seconds\.\n/;

const run = (options = {}) => {
    const stderr = capture();
    const signals = new EventEmitter();
    const promise = share({ pkg, bytes: 41, env, stderr, signals, open: false, timeoutSeconds: 30, ...options });
    // Handled here too: a test may still be acting as the browser when the share ends.
    promise.catch(() => {});
    return { stderr, signals, promise };
};

/** Read the link from stderr and act as the share page: claim, then report `body`. */
const finishWith = async (stderr, body) => {
    const [, , port, capability] = await stderr.waitFor(MANUAL_BLOCK);
    const claimed = await claim(Number(port), capability);
    assert.equal(claimed.status, 200);
    const response = await call(Number(port), { path: '/api/result', body: { session: claimed.json.session, ...body } });
    return { port: Number(port), response };
};

const failure = async (promise) => {
    try {
        await promise;
    } catch (error) {
        assert.ok(error instanceof CliError, String(error));
        return error;
    }
    assert.fail('expected the share to fail');
};

describe('share', () => {
    test('manual mode prints exactly the documented block, then reports live', async () => {
        const { stderr, promise } = run();
        const [block, link, , , seconds] = await stderr.waitFor(MANUAL_BLOCK);
        assert.equal(block, manualLinkText(link, Number(seconds)));
        assert.equal(Number(seconds), 30);
        assert.match(link, LINK);
        const { port } = await finishWith(stderr, { outcome: 'live', url: `${APP}/${ROOM}` });
        const result = await promise;
        assert.deepEqual(result, { ok: true, status: 'live', url: `${APP}/${ROOM}`, hosting: 'browser', requiresOpenTab: true });
        assert.deepEqual(Object.keys(result), ['ok', 'status', 'url', 'hosting', 'requiresOpenTab']);
        assert.match(stderr.text, /The share page is open in your browser/);
        assert.ok(!stderr.text.includes('SECRET-SOURCE-MARKER'));
        await assert.rejects(call(port, { method: 'GET', path: '/' }), 'the local server is closed afterwards');
    });

    test('opens the browser itself and prints no link once a tab claims it', async () => {
        const stderr = capture();
        let opened;
        const promise = share({
            pkg, bytes: 41, env, stderr, signals: new EventEmitter(), timeoutSeconds: 30, fallbackMs: 200,
            openBrowser: async (url) => {
                opened = url;
                const [, port, capability] = LINK.exec(url);
                const claimed = await claim(Number(port), capability);
                setTimeout(() => {
                    call(Number(port), { path: '/api/result', body: { session: claimed.json.session, outcome: 'live', url: `${APP}/${ROOM}` } });
                }, 300);
                return true;
            }
        });
        const result = await promise;
        assert.match(opened, LINK);
        assert.equal(result.url, `${APP}/${ROOM}`);
        assert.ok(!stderr.text.includes(opened), 'the one-time link is not printed when the browser took it');
        assert.ok(!MANUAL_BLOCK.test(stderr.text));
    });

    test('prints the link when the browser cannot be opened', async () => {
        const { stderr, promise } = run({ open: true, openBrowser: async () => false });
        await stderr.waitFor(MANUAL_BLOCK);
        assert.match(stderr.text, /Could not open a browser\.\n/);
        await finishWith(stderr, { outcome: 'cancelled' });
        await failure(promise);
    });

    test('prints the link when no tab claims it soon after opening', async () => {
        const { stderr, promise } = run({ open: true, openBrowser: async () => true, fallbackMs: 50 });
        await stderr.waitFor(MANUAL_BLOCK);
        assert.match(stderr.text, /No browser tab has opened the share page yet\.\n/);
        await finishWith(stderr, { outcome: 'cancelled' });
        await failure(promise);
    });

    test('a cancel in bu-ble is an error with nothing published', async () => {
        const { stderr, promise } = run();
        await finishWith(stderr, { outcome: 'cancelled' });
        const error = await failure(promise);
        assert.equal(error.code, 'cancelled');
        assert.equal(error.exitCode, 1);
        assert.match(error.message, /Nothing was published/);
    });

    test("surfaces bu-ble's own error codes exactly, with a useful message", async () => {
        assert.deepEqual(Object.keys(BROWSER_ERRORS).sort(),
            ['host-closed', 'host-failed', 'invalid-offer', 'no-offer', 'unavailable', 'webrtc-unavailable']);
        for (const code of Object.keys(BROWSER_ERRORS)) {
            const { stderr, promise } = run();
            await finishWith(stderr, { outcome: 'error', code });
            const error = await failure(promise);
            assert.equal(error.code, code);
            assert.equal(error.message, BROWSER_ERRORS[code]);
            assert.equal(error.exitCode, 1);
        }
        for (const code of ['webrtc-unavailable', 'invalid-offer', 'no-offer', 'unavailable']) {
            assert.match(BROWSER_ERRORS[code], /nothing was shared/, code);
        }
        assert.match(BROWSER_ERRORS['webrtc-unavailable'], /WebRTC.*--no-open.*Chrome, Edge, Firefox or Safari/);
        // After these a bubble may exist: never "not live", always look before sharing again.
        for (const code of ['host-failed', 'host-closed']) {
            assert.match(BROWSER_ERRORS[code], /may still be/, code);
            assert.match(BROWSER_ERRORS[code], /Copy link there before you run bu-ble share again/, code);
            assert.doesNotMatch(BROWSER_ERRORS[code], /not live|offline|nothing was shared/i, code);
        }
    });

    test('passes on an unknown but well-formed code, and replaces a malformed one', async () => {
        const unknown = run();
        await finishWith(unknown.stderr, { outcome: 'error', code: 'room-full' });
        const error = await failure(unknown.promise);
        assert.equal(error.code, 'room-full');
        assert.match(error.message, /\(room-full\)/);
        const malformed = run();
        await finishWith(malformed.stderr, { outcome: 'error', code: 'Room Full!' });
        assert.equal((await failure(malformed.promise)).code, 'app_error');
    });

    test('closing either tab ends the wait with its own code', async () => {
        for (const outcome of ['window_closed', 'launcher_closed']) {
            const { stderr, promise } = run();
            await finishWith(stderr, { outcome });
            const error = await failure(promise);
            assert.equal(error.code, outcome);
            assert.match(error.message, /may (?:still )?be live/);
            assert.match(error.message, /Copy link there before you run bu-ble share again/);
            assert.doesNotMatch(error.message, /offline|not live/i);
        }
    });

    test('a link that fails the check is not reported', async () => {
        const { stderr, promise } = run();
        const { response } = await finishWith(stderr, { outcome: 'live', url: `${APP}/${ROOM}?admin=1` });
        assert.equal(response.status, 422);
        const error = await failure(promise);
        assert.equal(error.code, 'invalid_result');
        assert.ok(!error.message.includes('admin'));
    });

    test('times out without retrying and without claiming the room is absent', async () => {
        const { stderr, promise } = run({ timeoutSeconds: 0.2 });
        await stderr.waitFor(MANUAL_BLOCK);
        const error = await failure(promise);
        assert.equal(error.code, 'timeout');
        assert.match(error.message, /nothing was retried/);
        assert.match(error.message, /may already be live/);
        assert.match(error.message, /before you run bu-ble share again/);
    });

    test('Ctrl+C stops the share with exit code 130 and removes its handlers', async () => {
        const { stderr, signals, promise } = run();
        const [, , port] = await stderr.waitFor(MANUAL_BLOCK);
        assert.equal(signals.listenerCount('SIGINT'), 1);
        signals.emit('SIGINT');
        const error = await failure(promise);
        assert.equal(error.code, 'interrupted');
        assert.equal(error.exitCode, 130);
        assert.equal(signals.listenerCount('SIGINT'), 0);
        assert.equal(signals.listenerCount('SIGTERM'), 0);
        await assert.rejects(call(Number(port), { method: 'GET', path: '/' }));
    });

    test('refuses a bad test origin before anything listens', async () => {
        const stderr = capture();
        const error = await failure(share({ pkg, bytes: 41, env: { BUBLE_DEV_ORIGIN: 'http://localhost:5173' }, stderr, open: false, signals: new EventEmitter() }));
        assert.equal(error.code, 'bad_dev_origin');
        assert.equal(stderr.text, '');
    });

    test('a second tab with the same link, or a wrong session, changes nothing', async () => {
        const { stderr, signals, promise } = run();
        const [, , port, capability] = await stderr.waitFor(MANUAL_BLOCK);
        assert.equal((await claim(Number(port), capability)).status, 200);
        assert.equal((await claim(Number(port), capability)).status, 409);
        const wrong = await call(Number(port), { path: '/api/result', body: { session: 'x'.repeat(43), outcome: 'cancelled' } });
        assert.equal(wrong.status, 403);
        await delay(20);
        signals.emit('SIGINT');
        assert.equal((await failure(promise)).code, 'interrupted');
    });
});
