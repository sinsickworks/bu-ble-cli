import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { adviceFor, capabilityFromHash, createLauncher, isGuestUrl, PROTOCOL, readAppMessage, SLOW_READY_MS } from '../launcher/core.mjs';

const APP = 'http://127.0.0.1:5999';
const NONCE = 'N'.repeat(43);
const SESSION = 'S'.repeat(43);
const CAPABILITY = 'C'.repeat(43);
const ROOM = 'Room_id-0123456789AB';
const PACKAGE = { format: 'bu-ble', version: 1, title: 'Plans', lang: 'html', source: '<p>x</p>', pieces: [] };
const CLAIM = {
    session: SESSION, nonce: NONCE, appOrigin: APP, appUrl: `${APP}/?make=1#bu-ble-cli=54321.${NONCE}`,
    remainingMs: 180_000, title: 'Plans', bytes: 8, package: PACKAGE
};

const fakePopup = () => ({
    closed: false,
    posted: [],
    postMessage(message, targetOrigin) {
        this.posted.push({ message: structuredClone(message), targetOrigin });
    }
});

/** A launcher with every dependency faked: requests, windows, the clock and the view. */
const setup = ({ hash = `#${CAPABILITY}`, claim = { status: 200, body: CLAIM }, result = { status: 200, body: { ok: true } }, popup = fakePopup() } = {}) => {
    const requests = [];
    const views = [];
    const opened = [];
    let clock = 1_000;
    let forgotten = 0;
    const launcher = createLauncher({
        hash,
        request: async (path, body, options) => {
            requests.push({ path, body, options });
            if (path === '/api/claim') {
                if (claim instanceof Error) throw claim;
                return claim;
            }
            if (path === '/api/result') {
                if (result instanceof Error) throw result;
                return result;
            }
            return { status: 204, body: null };
        },
        openWindow: (url) => {
            opened.push(url);
            return popup;
        },
        now: () => clock,
        render: (view) => views.push(view),
        forgetHash: () => { forgotten++; }
    });
    return {
        launcher, requests, views, opened, popup,
        get forgotten() { return forgotten; },
        advance(ms) { clock += ms; },
        last: () => views.at(-1),
        from: (data, { origin = APP, source = popup } = {}) => ({ data, origin, source }),
        results: () => requests.filter((entry) => entry.path === '/api/result').map((entry) => entry.body)
    };
};

const message = (type, extra = {}) => ({ protocol: PROTOCOL, nonce: NONCE, type, ...extra });
const settle = () => new Promise((resolve) => setImmediate(resolve));

/** Claimed, clicked, and offered: the person is reviewing in bu-ble. */
const reviewing = async (options) => {
    const s = setup(options);
    await s.launcher.start();
    s.launcher.review();
    s.launcher.message(s.from(message('ready')));
    assert.equal(s.launcher.state, 'reviewing');
    return s;
};

describe('reading messages from bu-ble', () => {
    const popup = fakePopup();
    const expected = { popup, appOrigin: APP, nonce: NONCE };
    const read = (data, { origin = APP, source = popup } = {}) => readAppMessage({ data, origin, source }, expected);

    test('accepts the protocol messages from the exact window, origin and nonce', () => {
        assert.deepEqual(read(message('ready')), { type: 'ready' });
        assert.deepEqual(read(message('cancelled')), { type: 'cancelled' });
        assert.deepEqual(read(message('live', { url: `${APP}/${ROOM}` })), { type: 'live', url: `${APP}/${ROOM}` });
        for (const code of ['webrtc-unavailable', 'invalid-offer', 'no-offer', 'unavailable', 'host-failed', 'host-closed']) {
            assert.deepEqual(read(message('error', { code })), { type: 'error', code });
        }
    });

    test('ignores everything else', () => {
        assert.equal(read(message('ready'), { origin: 'https://bu-ble.com' }), null);
        assert.equal(read(message('ready'), { origin: '*' }), null);
        assert.equal(read(message('ready'), { source: fakePopup() }), null);
        assert.equal(read(message('ready'), { source: null }), null);
        assert.equal(read({ ...message('ready'), nonce: 'x'.repeat(43) }), null);
        assert.equal(read({ ...message('ready'), protocol: 'bu-ble-cli-v2' }), null);
        assert.equal(read(message('offer', { package: PACKAGE })), null);
        assert.equal(read(message('mystery')), null);
        assert.equal(read('ready'), null);
        assert.equal(read([message('ready')]), null);
        assert.equal(read(null), null);
        assert.equal(readAppMessage({ data: message('ready'), origin: APP, source: null }, { ...expected, popup: null }), null);
    });

    test('keeps a bad live link and a bad error code from going further', () => {
        assert.deepEqual(read(message('live', { url: `${APP}/${ROOM}?admin=1` })), { type: 'live', url: null });
        assert.deepEqual(read(message('live', { url: `https://evil.example/${ROOM}` })), { type: 'live', url: null });
        assert.deepEqual(read(message('live')), { type: 'live', url: null });
        assert.deepEqual(read(message('error', { code: '<b>Oops</b>' })), { type: 'error', code: 'app_error' });
        assert.deepEqual(read(message('error')), { type: 'error', code: 'app_error' });
    });

    test('guest links and capabilities are strict', () => {
        assert.equal(isGuestUrl(`${APP}/${ROOM}`, APP), true);
        assert.equal(isGuestUrl(`${APP}/${ROOM}#x`, APP), false);
        assert.equal(isGuestUrl(`${APP}/short`, APP), false);
        assert.equal(capabilityFromHash(`#${CAPABILITY}`), CAPABILITY);
        assert.equal(capabilityFromHash(`#${CAPABILITY}x`), null);
        assert.equal(capabilityFromHash(CAPABILITY), null);
        assert.equal(capabilityFromHash(''), null);
    });
});

describe('the share page', () => {
    test('claims once, forgets the capability, and shows the page it shares', async () => {
        const s = setup();
        await s.launcher.start();
        assert.equal(s.forgotten, 1);
        assert.deepEqual(s.requests[0], { path: '/api/claim', body: { capability: CAPABILITY }, options: undefined });
        assert.equal(s.launcher.state, 'ready');
        assert.equal(s.last().title, 'Plans');
        assert.equal(s.last().bytes, 8);
        assert.equal(s.last().remainingMs, 180_000);
        assert.deepEqual(s.opened, [], 'nothing opens without a click');
    });

    test('says why it cannot start', async () => {
        const cases = [
            [{ hash: '' }, 'link_invalid'],
            [{ hash: '#short' }, 'link_invalid'],
            [{ claim: { status: 403, body: { error: 'capability' } } }, 'link_invalid'],
            [{ claim: { status: 409, body: { error: 'used' } } }, 'link_used'],
            [{ claim: { status: 410, body: { error: 'ended' } } }, 'server_gone'],
            [{ claim: new TypeError('Failed to fetch') }, 'server_gone'],
            [{ claim: { status: 200, body: { ...CLAIM, appOrigin: 'https://evil.example' } } }, 'link_invalid'],
            [{ claim: { status: 200, body: { ...CLAIM, appUrl: `${APP}/?make=1#bu-ble-cli=54321.${'x'.repeat(43)}` } } }, 'link_invalid'],
            [{ claim: { status: 200, body: { ...CLAIM, session: 'short' } } }, 'link_invalid']
        ];
        for (const [options, state] of cases) {
            const s = setup(options);
            await s.launcher.start();
            assert.equal(s.launcher.state, state, JSON.stringify(options));
            assert.equal(s.forgotten, 1);
            s.launcher.review();
            assert.deepEqual(s.opened, []);
        }
    });

    test('opens bu-ble on the click, answers ready with exactly one offer, and reports live', async () => {
        const s = setup();
        await s.launcher.start();
        s.launcher.review();
        assert.deepEqual(s.opened, [CLAIM.appUrl]);
        assert.equal(s.launcher.state, 'waiting');
        assert.ok(s.launcher.shouldConfirmLeave());
        // Nothing but ready from the right window gets the offer.
        s.launcher.message(s.from(message('ready'), { origin: 'https://evil.example' }));
        s.launcher.message(s.from(message('ready'), { source: fakePopup() }));
        s.launcher.message(s.from(message('live', { url: `${APP}/${ROOM}` })));
        assert.equal(s.popup.posted.length, 0);
        assert.equal(s.launcher.state, 'waiting');
        s.launcher.message(s.from(message('ready')));
        s.launcher.message(s.from(message('ready')));
        assert.equal(s.popup.posted.length, 1);
        assert.deepEqual(s.popup.posted[0], {
            message: { protocol: PROTOCOL, nonce: NONCE, type: 'offer', package: PACKAGE },
            targetOrigin: APP
        });
        assert.equal(s.launcher.state, 'reviewing');
        s.launcher.message(s.from(message('live', { url: `${APP}/${ROOM}` })));
        assert.equal(s.launcher.state, 'reporting');
        await settle();
        assert.equal(s.launcher.state, 'live');
        assert.equal(s.last().url, `${APP}/${ROOM}`);
        assert.deepEqual(s.results(), [{ session: SESSION, outcome: 'live', url: `${APP}/${ROOM}` }]);
        assert.deepEqual(s.requests.filter((entry) => entry.path === '/api/progress').map((entry) => entry.body.step), ['opened', 'offered']);
        assert.equal(s.launcher.shouldConfirmLeave(), false);
        // Done: later messages and a closed window change nothing.
        s.launcher.message(s.from(message('cancelled')));
        s.popup.closed = true;
        s.launcher.tick();
        s.launcher.leaving();
        assert.equal(s.launcher.state, 'live');
        assert.equal(s.results().length, 1);
    });

    test('reports a cancel and each of bu-ble’s error codes', async () => {
        const cancelled = await reviewing();
        cancelled.launcher.message(cancelled.from(message('cancelled')));
        await settle();
        assert.equal(cancelled.launcher.state, 'cancelled');
        assert.deepEqual(cancelled.results(), [{ session: SESSION, outcome: 'cancelled' }]);
        for (const code of ['webrtc-unavailable', 'invalid-offer', 'no-offer', 'unavailable', 'host-failed', 'host-closed', 'something_new']) {
            const s = await reviewing();
            s.launcher.message(s.from(message('error', { code })));
            await settle();
            assert.equal(s.launcher.state, 'failed');
            assert.equal(s.last().code, code);
            assert.equal(s.last().advice, adviceFor(code));
            assert.deepEqual(s.results(), [{ session: SESSION, outcome: 'error', code }]);
        }
    });

    test('ends on a verified error or cancel before the offer, but never goes live before it', async () => {
        for (const code of ['unavailable', 'webrtc-unavailable', 'no-offer']) {
            const s = setup();
            await s.launcher.start();
            // Before the click there is no bu-ble window to hear from.
            s.launcher.message(s.from(message('error', { code })));
            assert.equal(s.launcher.state, 'ready');
            s.launcher.review();
            // Not from bu-ble's window, origin, session or protocol; or a live link with no offer made.
            s.launcher.message(s.from(message('error', { code }), { origin: 'https://evil.example' }));
            s.launcher.message(s.from(message('error', { code }), { source: fakePopup() }));
            s.launcher.message(s.from({ ...message('error', { code }), nonce: 'x'.repeat(43) }));
            s.launcher.message(s.from({ ...message('error', { code }), protocol: 'bu-ble-cli-v2' }));
            s.launcher.message(s.from(message('live', { url: `${APP}/${ROOM}` })));
            await settle();
            assert.equal(s.launcher.state, 'waiting', code);
            assert.deepEqual(s.results(), []);
            s.launcher.message(s.from(message('error', { code })));
            await settle();
            assert.equal(s.launcher.state, 'failed');
            assert.equal(s.last().code, code);
            assert.equal(s.last().advice, adviceFor(code));
            assert.deepEqual(s.results(), [{ session: SESSION, outcome: 'error', code }]);
            // One result: nothing after it is offered, reported or shown.
            s.launcher.message(s.from(message('ready')));
            s.launcher.message(s.from(message('live', { url: `${APP}/${ROOM}` })));
            s.launcher.message(s.from(message('error', { code: 'host-failed' })));
            s.popup.closed = true;
            s.launcher.tick();
            await settle();
            assert.equal(s.launcher.state, 'failed');
            assert.equal(s.last().code, code);
            assert.equal(s.popup.posted.length, 0, 'no offer after the end');
            assert.equal(s.results().length, 1);
        }

        const cancelled = setup();
        await cancelled.launcher.start();
        cancelled.launcher.review();
        cancelled.launcher.message(cancelled.from(message('cancelled')));
        await settle();
        assert.equal(cancelled.launcher.state, 'cancelled');
        assert.deepEqual(cancelled.results(), [{ session: SESSION, outcome: 'cancelled' }]);

        const malformed = setup();
        await malformed.launcher.start();
        malformed.launcher.review();
        malformed.launcher.message(malformed.from(message('error', { code: 'Not A Code' })));
        await settle();
        assert.equal(malformed.last().code, 'app_error');
        assert.equal(malformed.last().advice, 'check_tab');
        assert.deepEqual(malformed.results(), [{ session: SESSION, outcome: 'error', code: 'app_error' }]);
    });

    test('gives advice that fits the error: another browser, nothing shared, or check the tab', () => {
        assert.equal(adviceFor('webrtc-unavailable'), 'browser');
        for (const code of ['invalid-offer', 'no-offer', 'unavailable']) assert.equal(adviceFor(code), 'not_shared');
        // A bubble may exist after these, live or recoverable.
        for (const code of ['host-failed', 'host-closed', 'something_new', 'app_error']) assert.equal(adviceFor(code), 'check_tab');
    });

    test('does not show or pass on a live link it cannot verify', async () => {
        const s = await reviewing();
        s.launcher.message(s.from(message('live', { url: `https://bu-ble.com/${ROOM}` })));
        await settle();
        assert.equal(s.launcher.state, 'invalid');
        assert.equal(s.last().url, null);
        assert.deepEqual(s.results(), [{ session: SESSION, outcome: 'invalid' }]);
    });

    test('shows the link when the CLI is gone, or refuses it when the CLI does', async () => {
        const gone = await reviewing({ result: new TypeError('Failed to fetch') });
        gone.launcher.message(gone.from(message('live', { url: `${APP}/${ROOM}` })));
        await settle();
        assert.equal(gone.launcher.state, 'report_failed');
        assert.equal(gone.last().url, `${APP}/${ROOM}`);
        const refused = await reviewing({ result: { status: 422, body: { ok: false } } });
        refused.launcher.message(refused.from(message('live', { url: `${APP}/${ROOM}` })));
        await settle();
        assert.equal(refused.launcher.state, 'invalid');
        assert.equal(refused.last().url, null);
    });

    test('a blocked window can be tried again', async () => {
        const s = setup({ popup: null });
        await s.launcher.start();
        s.launcher.review();
        assert.equal(s.launcher.state, 'popup_blocked');
        s.launcher.review();
        assert.equal(s.opened.length, 2);
    });

    test('a bu-ble tab closed before the offer can be opened again; after it, the CLI is told', async () => {
        const s = setup();
        await s.launcher.start();
        s.launcher.review();
        s.popup.closed = true;
        s.launcher.tick();
        assert.equal(s.launcher.state, 'closed_early');
        assert.deepEqual(s.results(), []);
        s.popup.closed = false;
        s.launcher.review();
        assert.equal(s.launcher.state, 'waiting');
        s.launcher.message(s.from(message('ready')));
        s.popup.closed = true;
        s.launcher.tick();
        await settle();
        assert.equal(s.launcher.state, 'window_closed');
        assert.deepEqual(s.results(), [{ session: SESSION, outcome: 'window_closed' }]);
        s.launcher.review();
        assert.equal(s.opened.length, 2, 'no new window after an offer was made');
    });

    test('suggests what to check when bu-ble does not answer', async () => {
        const s = setup();
        await s.launcher.start();
        s.launcher.review();
        s.advance(SLOW_READY_MS - 1);
        s.launcher.tick();
        assert.equal(s.last().slow, false);
        s.advance(1);
        s.launcher.tick();
        assert.equal(s.launcher.state, 'waiting');
        assert.equal(s.last().slow, true);
    });

    test('counts down and stops at the time limit, then ignores bu-ble', async () => {
        const s = await reviewing();
        s.advance(60_000);
        s.launcher.tick();
        assert.equal(s.last().remainingMs, 120_000);
        s.advance(120_000);
        s.launcher.tick();
        assert.equal(s.launcher.state, 'timed_out');
        s.launcher.message(s.from(message('live', { url: `${APP}/${ROOM}` })));
        await settle();
        assert.equal(s.launcher.state, 'timed_out');
        assert.deepEqual(s.results(), []);
        const late = setup();
        await late.launcher.start();
        late.advance(180_000);
        late.launcher.review();
        assert.equal(late.launcher.state, 'timed_out');
        assert.deepEqual(late.opened, []);
    });

    test('tells the CLI when the share page goes away mid-share', async () => {
        for (const step of ['ready', 'waiting', 'reviewing']) {
            const s = setup();
            await s.launcher.start();
            if (step !== 'ready') s.launcher.review();
            if (step === 'reviewing') s.launcher.message(s.from(message('ready')));
            s.launcher.leaving();
            const sent = s.requests.at(-1);
            assert.deepEqual(sent, { path: '/api/result', body: { session: SESSION, outcome: 'launcher_closed' }, options: { keepalive: true } });
            s.launcher.leaving();
            assert.equal(s.results().length, 1);
        }
        const unclaimed = setup({ hash: '' });
        await unclaimed.launcher.start();
        unclaimed.launcher.leaving();
        assert.deepEqual(unclaimed.results(), []);
    });
});
