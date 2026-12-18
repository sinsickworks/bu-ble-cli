import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { VERSION } from '../lib/cli.mjs';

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
