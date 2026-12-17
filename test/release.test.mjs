import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { VERSION } from '../lib/cli.mjs';

const read = path => readFile(new URL('../' + path, import.meta.url), 'utf8');

test('the command, package and installation example identify the same release', async () => {
    const pkg = JSON.parse(await read('package.json'));
    assert.equal(pkg.version, VERSION);
    assert.equal(pkg.bin['bu-ble'], 'bin/bu-ble.mjs');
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
