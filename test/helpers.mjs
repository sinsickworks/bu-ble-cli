import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const CLI_ROOT = fileURLToPath(new URL('..', import.meta.url));
export const BIN = path.join(CLI_ROOT, 'bin', 'bu-ble.mjs');
export const EXAMPLE = path.join(CLI_ROOT, 'examples', 'question-board.html');
export const NO_NETWORK = path.join(CLI_ROOT, 'test', 'no-network.mjs');

/** A fresh folder for one test, removed afterwards. */
export const tempDir = async (t) => {
    const dir = await mkdtemp(path.join(tmpdir(), 'bu-ble-cli-test-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    return dir;
};

export const writePage = async (dir, name, content) => {
    const file = path.join(dir, name);
    await writeFile(file, content);
    return file;
};

export const page = (body, title = 'Test page') =>
    `<!doctype html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n<title>${title}</title>\n</head>\n<body>\n${body}\n</body>\n</html>\n`;

/** A stream stand-in that keeps what was written. */
export const capture = () => {
    const chunks = [];
    const waiters = [];
    return {
        write(text) {
            chunks.push(String(text));
            for (const waiter of [...waiters]) waiter();
            return true;
        },
        get text() {
            return chunks.join('');
        },
        /** Resolves with the first match of `pattern` in everything written so far or later. */
        waitFor(pattern) {
            return new Promise((resolve) => {
                const check = () => {
                    const match = pattern.exec(chunks.join(''));
                    if (!match) return false;
                    waiters.splice(waiters.indexOf(check), 1);
                    resolve(match);
                    return true;
                };
                waiters.push(check);
                check();
            });
        }
    };
};

/** Run the CLI as a separate process. */
export const runCli = (args, { env = {}, cwd = CLI_ROOT, nodeArgs = [], onStderr } = {}) =>
    new Promise((resolve, reject) => {
        const childEnv = { ...process.env, ...env };
        for (const [key, value] of Object.entries(env)) if (value === undefined) delete childEnv[key];
        const child = spawn(process.execPath, [...nodeArgs, BIN, ...args], { cwd, env: childEnv, stdio: ['ignore', 'pipe', 'pipe'] });
        let stdout = '';
        let stderr = '';
        child.stdout.setEncoding('utf8').on('data', (chunk) => { stdout += chunk; });
        child.stderr.setEncoding('utf8').on('data', (chunk) => {
            stderr += chunk;
            onStderr?.(stderr, child);
        });
        child.on('error', reject);
        child.on('close', (code) => resolve({ code, stdout, stderr }));
    });

/** An HTTP request with full control of the headers (Host and Origin included). */
export const call = (port, { method = 'POST', path: target = '/', headers = {}, body } = {}) =>
    new Promise((resolve, reject) => {
        const payload = body === undefined ? null : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
        const finalHeaders = {
            host: `127.0.0.1:${port}`,
            ...(method === 'POST' ? { origin: `http://127.0.0.1:${port}`, 'content-type': 'application/json' } : {}),
            ...(payload ? { 'content-length': payload.length } : {}),
            ...headers
        };
        for (const [key, value] of Object.entries(finalHeaders)) if (value === undefined) delete finalHeaders[key];
        const req = request({ host: '127.0.0.1', port, method, path: target, headers: finalHeaders, setHost: false, agent: false }, (res) => {
            const chunks = [];
            res.on('data', (chunk) => chunks.push(chunk));
            res.on('end', () => {
                const text = Buffer.concat(chunks).toString('utf8');
                let json = null;
                try {
                    json = text ? JSON.parse(text) : null;
                } catch {
                    json = null;
                }
                resolve({ status: res.statusCode, headers: res.headers, text, json });
            });
        });
        req.on('error', reject);
        if (payload) req.write(payload);
        req.end();
    });

/** The local share page link, split. */
export const LINK = /^http:\/\/127\.0\.0\.1:([0-9]{4,5})\/#([A-Za-z0-9_-]{43})$/m;

/** Act as the share page: claim the session. */
export const claim = async (port, capability) => {
    const response = await call(port, { path: '/api/claim', body: { capability } });
    return response;
};

export const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
