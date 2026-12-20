import { open, rm } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';

import { bundlePage } from './bundle.mjs';
import { CliError, usageError } from './errors.mjs';
import { formatSize, MAX_SOURCE_BYTES, preparePage } from './input.mjs';
import { DEFAULT_TIMEOUT_SECONDS, MAX_TIMEOUT_SECONDS, share } from './share.mjs';

export const VERSION = '0.2.0';

export const USAGE = `bu-ble ${VERSION}: share one self-contained HTML page with bu-ble.

Usage:
  bu-ble check FILE [--title TITLE] [--json]
  bu-ble pack FILE --out DEST.json [--title TITLE] [--json]
  bu-ble share FILE [--title TITLE] [--json] [--no-open] [--timeout SECONDS]
  bu-ble bundle PAGE --out DEST.html [--json]

FILE is one .html or .htm file, UTF-8, up to ${formatSize(MAX_SOURCE_BYTES)}, with its scripts and styles inside it.

  check    Check the page. Offline: nothing runs and nothing is sent.
  pack     Write a bu-ble package to a new .json file. Offline. Open it in
           bu-ble with Paste a page.
  share    Open a one-time local page in your browser, which hands the page
           to bu-ble for your review. Nothing is published unless you choose
           to open it in the bu-ble tab. The page stays live only while that
           tab stays open.
  bundle   Make a new self-contained FILE from PAGE, a built page such as
           dist/index.html, and the scripts, stylesheets, images and fonts it
           links from its own folder. Offline: nothing runs, no build step is
           started and nothing is sent. Then check or share the new file.

Options:
  --title TITLE        The bubble's name: 1 to 40 characters on one line.
                       Default: the page's <title>, else its first <h1>.
  --out DEST           pack: a new .json file. bundle: a new .html file.
                       An existing file is never replaced.
  --json               Print one JSON result on stdout.
  --no-open            share: print the local link on stderr instead of
                       opening a browser.
  --timeout SECONDS    share: how long to wait, 1 to ${MAX_TIMEOUT_SECONDS}. Default ${DEFAULT_TIMEOUT_SECONDS}.
  -h, --help           Show this help.
  --version            Show the version.
`;

const OPTIONS = {
    title: { type: 'string' },
    out: { type: 'string' },
    json: { type: 'boolean' },
    'no-open': { type: 'boolean' },
    timeout: { type: 'string' },
    help: { type: 'boolean', short: 'h' }
};
const COMMANDS = {
    check: ['title', 'json', 'help'],
    pack: ['out', 'title', 'json', 'help'],
    share: ['title', 'json', 'no-open', 'timeout', 'help'],
    bundle: ['out', 'json', 'help']
};

const parseCommand = (command, args) => {
    const allowed = COMMANDS[command];
    let parsed;
    try {
        parsed = parseArgs({
            args,
            options: Object.fromEntries(allowed.map((name) => [name, OPTIONS[name]])),
            allowPositionals: true,
            strict: true
        });
    } catch (error) {
        if (error?.code === 'ERR_PARSE_ARGS_INVALID_OPTION_VALUE') throw usageError('An option is missing its value. Run bu-ble --help.');
        throw usageError(`bu-ble ${command} does not take that option. Run bu-ble --help.`);
    }
    const { values, positionals } = parsed;
    if (values.help) return { help: true };
    if (positionals.length !== 1) throw usageError('Name exactly one .html file.');
    const [file] = positionals;
    if (file === '' || file === '-') throw usageError('Name a .html file. Reading from standard input is not supported.');
    return { file, values };
};

const parseTimeout = (raw) => {
    if (raw === undefined) return DEFAULT_TIMEOUT_SECONDS;
    if (!/^[1-9][0-9]{0,3}$/.test(raw) || Number(raw) > MAX_TIMEOUT_SECONDS) {
        throw usageError(`Give --timeout a whole number of seconds from 1 to ${MAX_TIMEOUT_SECONDS}.`);
    }
    return Number(raw);
};

/** Write a new file only: 'wx' fails if anything (even a dangling link) is there. */
const writeNewFile = async (target, text) => {
    let handle;
    try {
        handle = await open(target, 'wx');
    } catch (error) {
        if (error?.code === 'EEXIST') {
            throw new CliError('output_exists', 'The output file already exists. bu-ble never replaces a file: choose a new name.');
        }
        if (error?.code === 'ENOENT') throw new CliError('output_failed', 'The folder for the output file does not exist.');
        throw new CliError('output_failed', 'Could not create the output file. Check the folder and its permissions.');
    }
    try {
        await handle.writeFile(text, 'utf8');
        await handle.close();
        handle = null;
    } catch {
        await handle?.close().catch(() => {});
        await rm(target, { force: true }).catch(() => {});
        throw new CliError('output_failed', 'Could not write the output file. Check the free space and try again.');
    }
};

const runCheck = async ({ file, values }) => {
    const { pkg, bytes, warnings } = await preparePage(file, { title: values.title });
    return {
        result: { ok: true, status: 'checked', title: pkg.title, lang: 'html', bytes, maxBytes: MAX_SOURCE_BYTES, warnings },
        human: `Ready to share “${pkg.title}” (HTML, ${formatSize(bytes)} of ${formatSize(MAX_SOURCE_BYTES)}).`,
        warnings
    };
};

const runPack = async ({ file, values }) => {
    if (values.out === undefined) throw usageError('Name the new package file with --out DEST.json.');
    if (path.extname(values.out).toLowerCase() !== '.json') {
        throw usageError('Name the output file with a .json ending, for example --out page.json.');
    }
    const { pkg, bytes, warnings } = await preparePage(file, { title: values.title });
    const target = path.resolve(values.out);
    await writeNewFile(target, `${JSON.stringify(pkg, null, 2)}\n`);
    return {
        result: { ok: true, status: 'packed', path: target, title: pkg.title, bytes },
        human: `Packed “${pkg.title}” (${formatSize(bytes)}). Open it in bu-ble with Paste a page → Choose a file.`,
        warnings
    };
};

const HTML_ENDINGS = new Set(['.html', '.htm']);

const runBundle = async ({ file, values }) => {
    if (values.out === undefined) throw usageError('Name the new page file with --out DEST.html.');
    if (!HTML_ENDINGS.has(path.extname(values.out).toLowerCase())) {
        throw usageError('Name the output file with a .html ending, for example --out demo.html.');
    }
    const { source, bytes, inlined, warnings } = await bundlePage(file);
    const target = path.resolve(values.out);
    await writeNewFile(target, source);
    const parts = [
        [inlined.scripts, 'script', 'scripts'], [inlined.styles, 'stylesheet', 'stylesheets'],
        [inlined.images, 'image', 'images'], [inlined.fonts, 'font', 'fonts']
    ].filter(([count]) => count > 0).map(([count, one, many]) => `${count} ${count === 1 ? one : many}`);
    return {
        result: { ok: true, status: 'bundled', path: target, bytes, maxBytes: MAX_SOURCE_BYTES, inlined, warnings },
        human: `Bundled one self-contained page${parts.length ? ` with ${parts.join(', ')} inside` : ''} ` +
            `(${formatSize(bytes)} of ${formatSize(MAX_SOURCE_BYTES)}). Open it in your browser to try it, then check or share it.`,
        warnings
    };
};

const runShare = async ({ file, values }, io) => {
    const timeoutSeconds = parseTimeout(values.timeout);
    const { pkg, bytes, warnings } = await preparePage(file, { title: values.title });
    for (const warning of warnings) io.stderr.write(`bu-ble: Warning: ${warning.message}\n`);
    const result = await share({
        pkg, bytes, env: io.env, stderr: io.stderr,
        timeoutSeconds, open: !values['no-open'],
        ...(io.openBrowser ? { openBrowser: io.openBrowser } : {}),
        ...(io.signals ? { signals: io.signals } : {})
    });
    return {
        result,
        human: result.url,
        after: 'Your page is live. Keep the bu-ble tab open: guests can visit only while it stays open.',
        warnings: []
    };
};

/**
 * Run one command. Returns the exit code: 0 success, 1 failure, 2 usage, 130
 * interrupted. With --json, stdout gets exactly one JSON line, error or not.
 */
export const main = async (argv, io) => {
    const json = argv.includes('--json');
    const write = (stream, text) => io[stream].write(text);
    try {
        const [command, ...rest] = argv;
        if (command === undefined || command === '--help' || command === '-h' || command === 'help') {
            write('stdout', USAGE);
            return 0;
        }
        if (command === '--version') {
            write('stdout', json ? `${JSON.stringify({ ok: true, version: VERSION })}\n` : `${VERSION}\n`);
            return 0;
        }
        if (!Object.hasOwn(COMMANDS, command)) throw usageError('Unknown command. Use check, pack, share or bundle. Run bu-ble --help.');
        const parsed = parseCommand(command, rest);
        if (parsed.help) {
            write('stdout', USAGE);
            return 0;
        }
        const run = { check: runCheck, pack: runPack, share: runShare, bundle: runBundle }[command];
        const outcome = await run(parsed, io);
        if (json) {
            write('stdout', `${JSON.stringify(outcome.result)}\n`);
        } else {
            write('stdout', `${outcome.human}\n`);
            for (const warning of outcome.warnings) write('stderr', `bu-ble: Warning: ${warning.message}\n`);
            if (outcome.after) write('stderr', `bu-ble: ${outcome.after}\n`);
        }
        return 0;
    } catch (caught) {
        const error = caught instanceof CliError ? caught : new CliError('internal', 'Something unexpected went wrong. Nothing was published.');
        if (json) write('stdout', `${JSON.stringify({ ok: false, status: 'error', code: error.code, message: error.message })}\n`);
        else write('stderr', `bu-ble: ${error.message}\n`);
        return error.exitCode;
    }
};
