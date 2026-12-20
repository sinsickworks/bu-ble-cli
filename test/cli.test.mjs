import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, test } from 'node:test';
import { pathToFileURL } from 'node:url';

import { EXAMPLE, call, claim, LINK, NO_NETWORK, page, runCli, tempDir, writePage } from './helpers.mjs';

const APP = 'http://127.0.0.1:5999';
const ROOM = 'Room_id-0123456789AB';
const offline = ['--import', pathToFileURL(NO_NETWORK).href];

/** stdout must be exactly one JSON line. */
const oneJson = (stdout) => {
    assert.ok(stdout.endsWith('\n'), 'ends with a newline');
    const lines = stdout.trimEnd().split('\n');
    assert.equal(lines.length, 1, `exactly one line on stdout, got: ${stdout}`);
    return JSON.parse(lines[0]);
};

/** Run `share`, act as the share page as soon as the link is printed, then report `body`. */
const shareThrough = (args, body, { env = { BUBLE_DEV_ORIGIN: APP } } = {}) => {
    let acted = false;
    return runCli(['share', ...args], {
        env,
        onStderr: (text) => {
            const match = LINK.exec(text);
            if (!match || acted || body === null) return;
            acted = true;
            (async () => {
                const port = Number(match[1]);
                const claimed = await claim(port, match[2]);
                await call(port, { path: '/api/result', body: { session: claimed.json.session, ...body } });
            })().catch(() => {});
        }
    });
};

describe('bu-ble check', () => {
    test('prints one JSON result for a good page, offline', async () => {
        const { code, stdout, stderr } = await runCli(['check', EXAMPLE, '--json'], { nodeArgs: offline });
        assert.equal(code, 0);
        assert.equal(stderr, '');
        const result = oneJson(stdout);
        assert.deepEqual(result, { ok: true, status: 'checked', title: 'Question board', lang: 'html', bytes: result.bytes, maxBytes: 262144, warnings: [] });
        assert.ok(result.bytes > 1000);
    });

    test('speaks plainly without --json', async () => {
        const { code, stdout } = await runCli(['check', EXAMPLE, '--title', 'Ask me anything']);
        assert.equal(code, 0);
        assert.match(stdout, /^Ready to share “Ask me anything” \(HTML, [0-9.]+ KB of 256 KB\)\.\n$/);
    });

    test('gives warnings in the result and on stderr', async (t) => {
        const dir = await tempDir(t);
        const file = await writePage(dir, 'pic.html', page('<img src="me.png" alt="">'));
        const json = oneJson((await runCli(['check', file, '--json'])).stdout);
        assert.deepEqual(json.warnings.map((warning) => warning.code), ['local_files']);
        const human = await runCli(['check', file]);
        assert.equal(human.code, 0);
        assert.match(human.stderr, /^bu-ble: Warning: The page refers to a file next to it/);
    });

    test('fails with a code, a sentence, and no local path', async (t) => {
        const dir = await tempDir(t);
        const file = await writePage(dir, 'app.html', page('<script type="module" src="/src/main.tsx"></script>'));
        const json = await runCli(['check', file, '--json']);
        assert.equal(json.code, 1);
        assert.equal(json.stderr, '');
        const result = oneJson(json.stdout);
        assert.deepEqual(Object.keys(result), ['ok', 'status', 'code', 'message']);
        assert.equal(result.ok, false);
        assert.equal(result.status, 'error');
        assert.equal(result.code, 'multi_file');
        const human = await runCli(['check', file]);
        assert.equal(human.code, 1);
        assert.equal(human.stdout, '');
        assert.match(human.stderr, /^bu-ble: This is the entry page of an app that has not been built/);
        for (const output of [json.stdout, human.stderr]) {
            assert.ok(!output.includes(dir), 'no local path');
            assert.ok(!output.includes('main.tsx'), 'no page source');
        }
    });
});

describe('bu-ble pack', () => {
    test('writes an importable package to a new file, offline', async (t) => {
        const dir = await tempDir(t);
        const out = path.join(dir, 'bubble.json');
        const { code, stdout, stderr } = await runCli(['pack', EXAMPLE, '--out', out, '--json'], { nodeArgs: offline });
        assert.equal(code, 0);
        assert.equal(stderr, '');
        const result = oneJson(stdout);
        assert.equal(result.ok, true);
        assert.equal(result.status, 'packed');
        assert.equal(result.path, out);
        const written = JSON.parse(await readFile(out, 'utf8'));
        assert.deepEqual(written, {
            format: 'bu-ble', version: 1, title: 'Question board', lang: 'html', source: await readFile(EXAMPLE, 'utf8'), pieces: []
        });
    });

    test('never replaces an existing file', async (t) => {
        const dir = await tempDir(t);
        const out = path.join(dir, 'keep.json');
        await writeFile(out, 'precious');
        const { code, stdout } = await runCli(['pack', EXAMPLE, '--out', out, '--json']);
        assert.equal(code, 1);
        assert.equal(oneJson(stdout).code, 'output_exists');
        assert.equal(await readFile(out, 'utf8'), 'precious');
    });

    test('needs a .json name in a folder that exists', async (t) => {
        const dir = await tempDir(t);
        const noExtension = await runCli(['pack', EXAMPLE, '--out', path.join(dir, 'bubble.txt'), '--json']);
        assert.equal(noExtension.code, 2);
        assert.equal(oneJson(noExtension.stdout).code, 'usage');
        const missingFolder = await runCli(['pack', EXAMPLE, '--out', path.join(dir, 'no', 'such', 'bubble.json'), '--json']);
        assert.equal(missingFolder.code, 1);
        assert.equal(oneJson(missingFolder.stdout).code, 'output_failed');
        assert.ok(!missingFolder.stdout.includes(dir));
        const noOut = await runCli(['pack', EXAMPLE, '--json']);
        assert.equal(noOut.code, 2);
        assert.match(oneJson(noOut.stdout).message, /--out/);
    });

    test('a page that fails the check writes nothing', async (t) => {
        const dir = await tempDir(t);
        const file = await writePage(dir, 'bad.html', page('<link rel="stylesheet" href="site.css">'));
        const out = path.join(dir, 'bad.json');
        const { code } = await runCli(['pack', file, '--out', out]);
        assert.equal(code, 1);
        await assert.rejects(readFile(out));
    });
});

describe('usage', () => {
    test('help and version', async () => {
        for (const args of [[], ['--help'], ['-h'], ['help'], ['check', '--help'], ['share', '-h']]) {
            const { code, stdout } = await runCli(args);
            assert.equal(code, 0, args.join(' '));
            assert.match(stdout, /bu-ble share FILE \[--title TITLE\] \[--json\] \[--no-open\] \[--timeout SECONDS\]/);
            assert.match(stdout, /bu-ble bundle PAGE --out DEST\.html \[--json\]/);
        }
        assert.match((await runCli(['bundle', '--help'])).stdout, /^bu-ble [0-9.]+: share one self-contained HTML page/);
        const version = await runCli(['--version']);
        assert.equal(version.code, 0);
        assert.match(version.stdout, /^[0-9]+\.[0-9]+\.[0-9]+\n$/);
    });

    test('mistakes exit 2 with one JSON line under --json', async () => {
        const mistakes = [
            ['frobnicate', '--json'],
            ['check', '--json'],
            ['check', EXAMPLE, EXAMPLE, '--json'],
            ['check', EXAMPLE, '--out', 'x.json', '--json'],
            ['check', EXAMPLE, '--no-open', '--json'],
            ['check', '-', '--json'],
            ['share', EXAMPLE, '--timeout', '0', '--json'],
            ['share', EXAMPLE, '--timeout', '3601', '--json'],
            ['share', EXAMPLE, '--timeout', '1.5', '--json'],
            ['share', EXAMPLE, '--timeout', 'soon', '--json'],
            ['share', EXAMPLE, '--json', '--title'],
            ['bundle', EXAMPLE, '--json'],
            ['bundle', '--out', 'x.html', '--json'],
            ['bundle', EXAMPLE, '--out', 'x.json', '--json'],
            ['bundle', EXAMPLE, '--out', 'x.html', '--timeout', '5', '--json']
        ];
        for (const args of mistakes) {
            const { code, stdout, stderr } = await runCli(args);
            assert.equal(code, 2, args.join(' '));
            assert.equal(stderr, '');
            const result = oneJson(stdout);
            assert.equal(result.code, 'usage');
            assert.equal(result.ok, false);
        }
        const human = await runCli(['check']);
        assert.equal(human.code, 2);
        assert.match(human.stderr, /^bu-ble: Name exactly one \.html file\.\n$/);
    });

    test('a bad test origin is refused, never replaced by production', async () => {
        const { code, stdout } = await runCli(['share', EXAMPLE, '--json', '--no-open'], { env: { BUBLE_DEV_ORIGIN: 'http://localhost:5173' } });
        assert.equal(code, 1);
        assert.equal(oneJson(stdout).code, 'bad_dev_origin');
    });

    test('the offline guard really blocks the network', async () => {
        const { code, stdout, stderr } = await runCli(['share', EXAMPLE, '--json', '--no-open'], { nodeArgs: offline, env: { BUBLE_DEV_ORIGIN: APP } });
        assert.equal(code, 1);
        assert.equal(oneJson(stdout).code, 'server_failed');
        assert.match(stderr, /NETWORK-BLOCKED: server listen/);
    });
});

describe('bu-ble share', () => {
    test('--json --no-open: the link on stderr, then exactly one live result on stdout', async () => {
        const { code, stdout, stderr } = await shareThrough([EXAMPLE, '--json', '--no-open'], { outcome: 'live', url: `${APP}/${ROOM}` });
        assert.equal(code, 0);
        assert.deepEqual(oneJson(stdout), { ok: true, status: 'live', url: `${APP}/${ROOM}`, hosting: 'browser', requiresOpenTab: true });
        assert.match(stderr, /^bu-ble: Open this one-time link in your browser to review and share your page:\nhttp:\/\/127\.0\.0\.1:[0-9]{4,5}\/#[A-Za-z0-9_-]{43}\nbu-ble: Keep this terminal open\. Waiting up to 180 seconds\.\n/);
        assert.ok(!stderr.includes('Question board</title>'));
        assert.ok(!stderr.includes(path.dirname(EXAMPLE)));
    });

    test('without --json, stdout is the guest link alone', async () => {
        const { code, stdout, stderr } = await shareThrough([EXAMPLE, '--no-open'], { outcome: 'live', url: `${APP}/${ROOM}` });
        assert.equal(code, 0);
        assert.equal(stdout, `${APP}/${ROOM}\n`);
        assert.match(stderr, /bu-ble: Your page is live\. Keep the bu-ble tab open/);
    });

    test("bu-ble's host-failed comes back as host-failed", async () => {
        const { code, stdout } = await shareThrough([EXAMPLE, '--json', '--no-open'], { outcome: 'error', code: 'host-failed' });
        assert.equal(code, 1);
        const result = oneJson(stdout);
        assert.equal(result.code, 'host-failed');
        assert.match(result.message, /may still be live/);
    });

    test('a cancel exits nonzero', async () => {
        const { code, stdout } = await shareThrough([EXAMPLE, '--json', '--no-open'], { outcome: 'cancelled' });
        assert.equal(code, 1);
        assert.equal(oneJson(stdout).code, 'cancelled');
    });

    test('--timeout ends the wait with a timeout result', async () => {
        const { code, stdout, stderr } = await shareThrough([EXAMPLE, '--json', '--no-open', '--timeout', '1'], null);
        assert.equal(code, 1);
        assert.equal(oneJson(stdout).code, 'timeout');
        assert.match(stderr, /Waiting up to 1 seconds\./);
    });

    test('warnings go to stderr before the link', async (t) => {
        const dir = await tempDir(t);
        const file = await writePage(dir, 'pics.html', page('<img src="me.png" alt="">', 'Pictures'));
        const { code, stderr } = await shareThrough([file, '--json', '--no-open'], { outcome: 'cancelled' });
        assert.equal(code, 1);
        assert.ok(stderr.indexOf('Warning:') < stderr.indexOf('one-time link'));
    });
});
