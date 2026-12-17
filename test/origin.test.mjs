import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { describe, test } from 'node:test';

import { browserCommand, openBrowser } from '../lib/open-browser.mjs';
import { PRODUCTION_ORIGIN, trustedOrigin, verifyGuestUrl } from '../lib/origin.mjs';

const ROOM = 'Abc_DEF-0123456789xyz';
const LAUNCH = `http://127.0.0.1:54321/#${'A'.repeat(43)}`;

describe('the trusted origin', () => {
    test('is bu-ble.com unless a local test origin is set', () => {
        assert.equal(trustedOrigin({}), PRODUCTION_ORIGIN);
        assert.equal(PRODUCTION_ORIGIN, 'https://bu-ble.com');
        assert.equal(trustedOrigin({ BUBLE_DEV_ORIGIN: 'http://127.0.0.1:5173' }), 'http://127.0.0.1:5173');
        assert.equal(trustedOrigin({ BUBLE_DEV_ORIGIN: 'http://127.0.0.1:1024' }), 'http://127.0.0.1:1024');
        assert.equal(trustedOrigin({ BUBLE_DEV_ORIGIN: 'http://127.0.0.1:65535' }), 'http://127.0.0.1:65535');
    });

    test('refuses every other override instead of falling back to production', () => {
        const refused = [
            '', 'http://localhost:5173', 'https://127.0.0.1:5173', 'http://127.0.0.1', 'http://127.0.0.1:80',
            'http://127.0.0.1:1023', 'http://127.0.0.1:65536', 'http://127.0.0.1:05173', 'http://127.0.0.1:5173/',
            'http://127.0.0.1:5173/path', 'http://[::1]:5173', 'https://bu-ble.com', 'https://staging.bu-ble.com',
            'http://127.0.0.2:5173', ' http://127.0.0.1:5173', 'http://user@127.0.0.1:5173'
        ];
        for (const value of refused) {
            assert.throws(() => trustedOrigin({ BUBLE_DEV_ORIGIN: value }), { code: 'bad_dev_origin' }, value);
        }
    });
});

describe('guest links', () => {
    test('are exactly the origin and a room id', () => {
        assert.equal(verifyGuestUrl(`https://bu-ble.com/${ROOM}`, PRODUCTION_ORIGIN), `https://bu-ble.com/${ROOM}`);
        assert.equal(verifyGuestUrl(`https://bu-ble.com/${'a'.repeat(16)}`, PRODUCTION_ORIGIN), `https://bu-ble.com/${'a'.repeat(16)}`);
        assert.equal(verifyGuestUrl(`https://bu-ble.com/${'a'.repeat(64)}`, PRODUCTION_ORIGIN), `https://bu-ble.com/${'a'.repeat(64)}`);
        assert.equal(verifyGuestUrl(`http://127.0.0.1:5173/${ROOM}`, 'http://127.0.0.1:5173'), `http://127.0.0.1:5173/${ROOM}`);
    });

    test('refuse queries, fragments, credentials, paths and other origins', () => {
        const refused = [
            `https://bu-ble.com/${ROOM}?x=1`, `https://bu-ble.com/${ROOM}#k`, `https://bu-ble.com/${ROOM}/`, `https://bu-ble.com/${ROOM}/x`,
            `https://user:pw@bu-ble.com/${ROOM}`, `https://bu-ble.com:443/${ROOM}`, `https://BU-BLE.com/${ROOM}`, `http://bu-ble.com/${ROOM}`,
            `https://bu-ble.com.evil.example/${ROOM}`, `https://evil.example/${ROOM}`, `https://bu-ble.com/${'a'.repeat(15)}`,
            `https://bu-ble.com/${'a'.repeat(65)}`, `https://bu-ble.com/${ROOM}%2F`, `https://bu-ble.com/abc.def.ghijklmnopq`,
            `https://bu-ble.com//${ROOM}`, `https://bu-ble.com/${ROOM} `, 'https://bu-ble.com/', 42, null, undefined
        ];
        for (const value of refused) assert.equal(verifyGuestUrl(value, PRODUCTION_ORIGIN), null, String(value));
        assert.equal(verifyGuestUrl(`http://127.0.0.1:5174/${ROOM}`, 'http://127.0.0.1:5173'), null);
    });
});

describe('opening the browser', () => {
    test('calls the system opener directly, never a shell', () => {
        const windows = browserCommand(LAUNCH, 'win32', { SystemRoot: 'C:\\Windows' });
        assert.equal(windows.file, 'C:\\Windows\\System32\\rundll32.exe');
        assert.deepEqual(windows.args, ['url.dll,FileProtocolHandler', LAUNCH]);
        assert.equal(browserCommand(LAUNCH, 'win32', { SystemRoot: 'evil" & calc' }).file, 'C:\\Windows\\System32\\rundll32.exe');
        assert.equal(browserCommand(LAUNCH, 'win32', {}).file, 'C:\\Windows\\System32\\rundll32.exe');
        assert.deepEqual(browserCommand(LAUNCH, 'darwin', {}), { file: '/usr/bin/open', args: [LAUNCH] });
        assert.deepEqual(browserCommand(LAUNCH, 'linux', {}), { file: 'xdg-open', args: [LAUNCH] });
        assert.deepEqual(browserCommand(LAUNCH, 'freebsd', {}), { file: 'xdg-open', args: [LAUNCH] });
    });

    test('opens only the local share page', () => {
        for (const url of ['https://bu-ble.com/', 'http://127.0.0.1:54321/', `http://localhost:54321/#${'A'.repeat(43)}`,
            `http://127.0.0.1:54321/#${'A'.repeat(43)} --flag`, `file:///etc/passwd#${'A'.repeat(43)}`]) {
            assert.throws(() => browserCommand(url, 'linux', {}), undefined, url);
        }
    });

    const fakeSpawn = (behave) => {
        const calls = [];
        const spawnImpl = (file, args, options) => {
            calls.push({ file, args, options });
            const child = new EventEmitter();
            child.unref = () => { child.unrefed = true; };
            setImmediate(() => behave(child));
            return child;
        };
        return { calls, spawnImpl };
    };

    test('reports success, a missing opener and a failing opener', async () => {
        const ok = fakeSpawn((child) => child.emit('exit', 0));
        assert.equal(await openBrowser(LAUNCH, { spawnImpl: ok.spawnImpl, platform: 'linux' }), true);
        assert.equal(ok.calls[0].options.shell, false);
        assert.equal(ok.calls[0].options.stdio, 'ignore');
        const missing = fakeSpawn((child) => child.emit('error', Object.assign(new Error('nope'), { code: 'ENOENT' })));
        assert.equal(await openBrowser(LAUNCH, { spawnImpl: missing.spawnImpl, platform: 'linux' }), false);
        const failing = fakeSpawn((child) => child.emit('exit', 3));
        assert.equal(await openBrowser(LAUNCH, { spawnImpl: failing.spawnImpl, platform: 'linux' }), false);
        const slow = fakeSpawn(() => {});
        assert.equal(await openBrowser(LAUNCH, { spawnImpl: slow.spawnImpl, platform: 'linux', waitMs: 20 }), true);
        const throwing = { spawnImpl: () => { throw new Error('spawn failed'); } };
        assert.equal(await openBrowser(LAUNCH, { spawnImpl: throwing.spawnImpl, platform: 'linux' }), false);
        assert.equal(await openBrowser('https://bu-ble.com/', { spawnImpl: ok.spawnImpl, platform: 'linux' }), false);
        assert.equal(ok.calls.length, 1);
    });
});
