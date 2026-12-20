import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { VERSION } from '../lib/cli.mjs';
import { NO_NETWORK } from './helpers.mjs';

const read = path => readFile(new URL('../' + path, import.meta.url), 'utf8');

test('the command, package and installation example identify the same release', async () => {
    const pkg = JSON.parse(await read('package.json'));
    assert.equal(pkg.version, VERSION);
    assert.equal(pkg.bin['bu-ble'], 'bin/bu-ble.mjs');
    assert.equal(pkg.name, '@bu-ble/cli');
    assert.notEqual(pkg.private, true);
    assert.equal(pkg.publishConfig.access, 'public');
    assert.equal(pkg.publishConfig.registry, 'https://registry.npmjs.org/');
    assert.ok((await read('README.md')).includes('npx ' + pkg.name + '@' + pkg.version + ' check'));
    assert.ok((await read('README.md')).includes('bu-ble-cli-' + pkg.version + '.tgz'));
    assert.ok((await read(pkg.bin['bu-ble'])).startsWith('#!/usr/bin/env node\n'));
    assert.deepEqual(pkg.dependencies ?? {}, {});
});

test('the example and protocol ship alongside the CLI', async () => {
    const pkg = JSON.parse(await read('package.json'));
    for (const file of ['docs/cli-share-v1.md', 'examples/question-board.html']) {
        assert.ok(pkg.files.includes(file));
        assert.ok((await read(file)).length > 0);
    }
});

test('the CLI package declares MIT and ships the license notice', async () => {
    const pkg = JSON.parse(await read('package.json'));
    assert.equal(pkg.license, 'MIT');
    assert.ok(pkg.files.includes('LICENSE'));
    const notice = await read('LICENSE');
    assert.match(notice, /^MIT License\n\nCopyright \(c\) \d{4} sinsickworks\n/);
    assert.match(notice, /The above copyright notice and this permission notice shall be included/);
    assert.match(notice, /THE SOFTWARE IS PROVIDED "AS IS"/);
});

test('the multi-file example ships alongside the CLI', async () => {
    const pkg = JSON.parse(await read('package.json'));
    for (const file of ['index.html', 'styles.css', 'app.js', 'icon.svg', 'pattern.svg']) {
        assert.ok(pkg.files.includes(`examples/multi-file/${file}`), file);
        assert.ok((await read(`examples/multi-file/${file}`)).length > 0);
    }
});

/** The files npm puts in the package: package.json, and the files list with its one pattern expanded. */
const packageFiles = async () => {
    const pkg = JSON.parse(await read('package.json'));
    const files = ['package.json'];
    for (const entry of pkg.files) {
        if (!entry.includes('*')) {
            files.push(entry);
            continue;
        }
        assert.equal(entry, 'lib/*.mjs', 'the only pattern in the files list');
        const names = await readdir(new URL('../lib/', import.meta.url));
        files.push(...names.filter((name) => name.endsWith('.mjs')).map((name) => `lib/${name}`));
    }
    return files.sort();
};

test('the packaged CLI, with only the files it ships, bundles the example offline', async (t) => {
    const root = await mkdtemp(path.join(tmpdir(), 'bu-ble-cli-package-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const files = await packageFiles();
    assert.ok(files.includes('lib/bundle.mjs'));
    for (const file of files) {
        const target = path.join(root, 'package', ...file.split('/'));
        await mkdir(path.dirname(target), { recursive: true });
        await copyFile(new URL(`../${file}`, import.meta.url), target);
    }
    const run = (args) => new Promise((resolve, reject) => {
        const child = spawn(process.execPath, ['--import', pathToFileURL(NO_NETWORK).href, path.join(root, 'package', 'bin', 'bu-ble.mjs'), ...args],
            { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
        let stdout = '';
        let stderr = '';
        child.stdout.setEncoding('utf8').on('data', (chunk) => { stdout += chunk; });
        child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
        child.on('error', reject);
        child.on('close', (code) => resolve({ code, stdout, stderr }));
    });
    const out = path.join(root, 'palette.html');
    const bundled = await run(['bundle', path.join(root, 'package', 'examples', 'multi-file', 'index.html'), '--out', out, '--json']);
    assert.equal(bundled.code, 0, bundled.stdout + bundled.stderr);
    assert.deepEqual(JSON.parse(bundled.stdout).inlined, { scripts: 1, styles: 1, images: 2, fonts: 0 });
    const checked = await run(['check', out, '--json']);
    assert.equal(checked.code, 0, checked.stdout + checked.stderr);
    assert.deepEqual(JSON.parse(checked.stdout).warnings, []);
});

test('npm packs exactly those files', async (t) => {
    const npm = process.env.npm_execpath;
    if (!npm || !/npm-cli\.[cm]?js$/.test(npm)) return t.skip('run through npm test to ask npm');
    const listed = await new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [npm, 'pack', '--dry-run', '--json', '--ignore-scripts', '--offline'],
            { cwd: fileURLToPath(new URL('..', import.meta.url)), stdio: ['ignore', 'pipe', 'pipe'] });
        let stdout = '';
        child.stdout.setEncoding('utf8').on('data', (chunk) => { stdout += chunk; });
        child.on('error', reject);
        child.on('close', (code) => (code === 0 ? resolve(JSON.parse(stdout)[0].files.map((file) => file.path)) : reject(new Error(`npm pack exited ${code}`))));
    });
    assert.deepEqual(listed.sort(), await packageFiles());
});
