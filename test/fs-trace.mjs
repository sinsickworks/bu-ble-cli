// Preloaded with --import to show which files a command opens and which
// folders it lists, under the folder named by BUBLE_TRACE_ROOT. Each one is a
// line on stderr: "FS-TRACE: open PATH" or "FS-TRACE: list PATH".
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';

const root = path.resolve(process.env.BUBLE_TRACE_ROOT ?? '');
const inside = (target) => {
    if (typeof target !== 'string' && !(target instanceof URL) && !Buffer.isBuffer(target)) return null;
    const resolved = path.resolve(target instanceof URL ? target.pathname.replace(/^\/([A-Za-z]:)/, '$1') : String(target));
    const relative = path.relative(root, resolved);
    return relative.startsWith('..') || path.isAbsolute(relative) ? null : resolved;
};
const note = (what, target) => {
    const resolved = inside(target);
    if (resolved) process.stderr.write(`FS-TRACE: ${what} ${resolved}\n`);
};
const wrap = (object, name, what) => {
    const original = object[name];
    if (typeof original !== 'function') return;
    object[name] = function traced(target, ...rest) {
        note(what, target);
        return original.call(this, target, ...rest);
    };
};

for (const name of ['open', 'readFile', 'createReadStream', 'openSync', 'readFileSync', 'openAsBlob']) wrap(fs, name, 'open');
for (const name of ['readdir', 'readdirSync', 'opendir', 'opendirSync', 'glob', 'globSync', 'watch']) wrap(fs, name, 'list');
for (const name of ['open', 'readFile']) wrap(fsp, name, 'open');
for (const name of ['readdir', 'opendir', 'glob', 'watch']) wrap(fsp, name, 'list');
syncBuiltinESMExports();
