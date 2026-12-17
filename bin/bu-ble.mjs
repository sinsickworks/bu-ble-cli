#!/usr/bin/env node
// bu-ble CLI. Plain Node.js ESM, no dependencies.

const [major, minor] = process.versions.node.split('.').map(Number);
if (major < 22 || (major === 22 && minor < 18)) {
    process.stderr.write('bu-ble: Node.js 22.18 or later is required.\n');
    process.exitCode = 1;
} else {
    // A closed pipe (bu-ble ... | head) is not a crash.
    process.stdout.on('error', () => {});
    process.stderr.on('error', () => {});
    const { main } = await import('../lib/cli.mjs');
    process.exitCode = await main(process.argv.slice(2), { stdout: process.stdout, stderr: process.stderr, env: process.env });
}
