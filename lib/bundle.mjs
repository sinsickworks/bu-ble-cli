import { lstat, open, realpath } from 'node:fs/promises';
import path from 'node:path';

import { CliError } from './errors.mjs';
import {
    BINARY, blankCssComments, formatSize, inspectPage, isLocalReference, maskScript, MAX_SOURCE_BYTES,
    MODULE_LOAD, parseSrcset, readPage, RELATIVE_SPECIFIER, scanMarkup
} from './input.mjs';

/**
 * bu-ble bundle: one built page, such as dist/index.html, and the files it
 * links from its own folder, joined into one new self-contained page.
 *
 * Only what the page links is read: its scripts, stylesheets, images and
 * fonts, each checked to be a regular file of the expected kind inside the
 * page's folder, never through a link that leads out of it, never a hidden
 * or reserved name. No folder is listed, nothing is run and nothing is
 * fetched. What cannot be inlined safely and faithfully is refused with a
 * reason; the new page must pass the same checks as any page the CLI shares.
 */

/** Distinct files one page may link. */
export const MAX_LINKED_FILES = 100;
/** Bytes read from linked files in all. Every file read ends up in the page, so this is never reached by a page that fits. */
const READ_BUDGET = 2 * MAX_SOURCE_BYTES;

const SCRIPT_ENDINGS = new Set(['.js', '.mjs', '.cjs']);
const STYLE_ENDINGS = new Set(['.css']);
const IMAGE_ENDINGS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.avif', '.svg', '.ico']);
const FONT_ENDINGS = new Set(['.woff2', '.woff', '.ttf', '.otf']);
const UNBUILT_SCRIPT_ENDINGS = new Set(['.ts', '.tsx', '.jsx', '.mts', '.cts', '.vue', '.svelte', '.coffee']);
const UNBUILT_STYLE_ENDINGS = new Set(['.scss', '.sass', '.less', '.styl', '.stylus']);
const SCRIPT_TYPES = new Set(['', 'module', 'text/javascript', 'application/javascript', 'text/ecmascript', 'application/ecmascript']);
const KINDS = {
    script: { endings: SCRIPT_ENDINGS, noun: 'a script', count: 'scripts' },
    style: { endings: STYLE_ENDINGS, noun: 'a stylesheet', count: 'styles' },
    image: { endings: IMAGE_ENDINGS, noun: 'an image', count: 'images' },
    font: { endings: FONT_ENDINGS, noun: 'a font', count: 'fonts' }
};
/** Names Windows gives to devices, with or without an ending. */
const DEVICE_NAME = /^(?:con|prn|aux|nul|com[0-9\u00b9\u00b2\u00b3]|lpt[0-9\u00b9\u00b2\u00b3]|conin\$|conout\$)(?:\..*)?$/i;
// eslint-disable-next-line no-control-regex
const NOT_IN_A_NAME = /[\u0000-\u001f\u007f\\:*?"<>|]/;
/** A fragment kept on a data: URL: an SVG id or a font hint, nothing that needs quoting. */
const SAFE_FRAGMENT = /^#[\w.~-]*$/;
/** A string in a built script that is exactly a root-relative image or font path, as Vite writes them. */
const ASSET_PATH = /^\/(?:[\w~-][\w.~-]*\/)*[\w~-][\w.~-]*\.(?:png|jpe?g|gif|webp|avif|svg|ico|woff2?|ttf|otf)$/i;
const CSS_URL = /url\(\s*(?:"([^"\n]*)"|'([^'\n]*)'|([^"'()\s]+))\s*\)/dgi;
const CSS_IMPORT = /@import\s+(?:url\(\s*)?["']?([^"')\s;]+)/gi;
const RUNTIME_LOADS = [
    [/\bnew\s+(?:Shared)?Worker\s*\(/, 'a worker'],
    [/\bserviceWorker\s*\.\s*register\s*\(/, 'a service worker'],
    [/\bimportScripts\s*\(/, 'importScripts']
];

const capital = (text) => text.charAt(0).toUpperCase() + text.slice(1);
const words = (value) => (value ?? '').toLowerCase().split(/\s+/).filter(Boolean);
const escapeAttribute = (value) => value.replace(/&/g, '&amp;').replace(/"/g, '&quot;');

// ─────────────────────────────────────────────────────────────────────────────
// Errors. Messages name what and where (a kind and a line), never a path, a
// file name or the page's source.
// ─────────────────────────────────────────────────────────────────────────────

const refused = (where, reason) => new CliError('refused_file', `bu-ble bundle did not read ${where}: ${reason}.`);

const outside = (where, { link = false } = {}) => new CliError('outside_folder', link
    ? `${capital(where)} is reached through a link that leads outside the page's folder. bu-ble bundle reads only files inside the folder of the page you name.`
    : `${capital(where)} points outside the page's folder. bu-ble bundle reads only files inside the folder of the page you name. ` +
        'Move the file into that folder, or name the page at the top of its build folder.');

const missing = (where, rootRelative) => new CliError('missing_file', `Cannot find ${where} in the page's folder. ` +
    (rootRelative
        ? "An address that starts with / is looked up from the page's folder. If the app is built for a sub-path (Vite's base option), build it with base '/' or './'."
        : 'Name the page in the folder the build wrote, such as dist, after the build has finished.'));

const unbuilt = (where) => new CliError('unbuilt_app', `${capital(where)} is source code that a build step must turn into JavaScript or CSS ` +
    '(such as JSX, TypeScript, a component or a style language). bu-ble bundle does not build or compile anything. ' +
    'Build the app first, for example with npm run build, then bundle the page the build wrote, such as the one in dist.');

const chunked = (where) => new CliError('chunk_import', `${capital(where)} imports another script file. ` +
    'bu-ble bundle puts each script inside the page as it is: it does not join chunks or rewrite imports. ' +
    'Build the app into a single script, without code splitting (in Vite: no dynamic import() and no manualChunks, ' +
    'or output.inlineDynamicImports), then bundle it again.');

const unsupported = (message) => new CliError('unsupported_feature', message);

const unsafeScript = (where, what) => new CliError('unsafe_inline', `${capital(where)} has “${what}” in its code, outside any string or comment, ` +
    'where a browser would read it as markup. It cannot be put inside the page safely.');

const unsafeStyle = (where) => new CliError('unsafe_inline', `${capital(where)} has “</style” in it, which would end the style inside the page early. ` +
    'Remove it, even from comments, then bundle it again.');

const unsafeTagged = (where, what) => new CliError('unsafe_inline', `${capital(where)} has “${what}” in a tagged template, such as String.raw\`…\`. ` +
    'Its function reads the text as it is written, so bu-ble bundle cannot write it another way, and as it is it would end the script inside the page. ' +
    'Change that template in the source so the sequence is not written out in one piece, for example <${""}/script>, then build and bundle again.');

const integrityProtected = (what, at) => unsupported(`${capital(what)} on line ${at} has an integrity hash, so the browser checks the file it downloads against it. ` +
    'Inside the page there is no download to check, so bu-ble bundle does not put such a file inside the page. ' +
    'Load it from the full https:// address the hash was made for, where the browser checks it, or make the page with that code already inside it.');

const tooLargePart = (where, bytes) => new CliError('too_large', `${capital(where)} is ${formatSize(bytes)}. ` +
    `The whole new page must fit in ${formatSize(MAX_SOURCE_BYTES)}.`);

const overBudget = (where, uses) => new CliError('too_large', `The new page would be over ${formatSize(MAX_SOURCE_BYTES)}. ` +
    `bu-ble shares one HTML file of up to ${formatSize(MAX_SOURCE_BYTES)}, and the files put inside it pass that with ${where}. ` +
    (uses > 1
        ? `By then the page uses that file ${uses} times, and each use puts another copy of it inside the page. Use it in fewer places, use smaller files, or make the app smaller.`
        : 'Use fewer or smaller images, or make the app smaller.'));

/**
 * Count bytes that will be in the new page before they are put together, and
 * stop as soon as there are too many. What is counted is part of the new page
 * in every case, so a page that fits never stops here; the exact size is
 * checked at the end.
 */
const charge = (state, bytes, where, file) => {
    state.output += bytes;
    if (state.output > MAX_SOURCE_BYTES) throw overBudget(where, file?.uses ?? 0);
};

/** Note a file a script loads while it runs: the first, and how many. */
const noteRuntime = (state, what) => {
    state.runtime.first ??= what;
    state.runtime.count++;
};

// ─────────────────────────────────────────────────────────────────────────────
// Finding and reading one linked file.
// ─────────────────────────────────────────────────────────────────────────────

/** Why a name is refused, or null: hidden files and folders, Windows device names, names Windows would change. */
const nameProblem = (segment) => {
    if (segment.startsWith('.')) return 'it is a hidden file or in a hidden folder';
    if (DEVICE_NAME.test(segment)) return 'it has a name that Windows reserves for a device';
    if (/[. ]$/.test(segment)) return 'its name ends with a dot or a space';
    return null;
};

/**
 * Where a local address points, as path segments under the page's folder.
 * `dir` holds the segments of the folder of the file that contains the
 * address. Returns null for an address with no path (only a query or a fragment).
 */
const locate = (address, dir, where) => {
    // eslint-disable-next-line no-control-regex
    let url = address.replace(/^[\u0000-\u0020]+|[\u0000-\u0020]+$/g, '');
    let fragment = '';
    const hash = url.indexOf('#');
    if (hash >= 0) {
        fragment = url.slice(hash);
        url = url.slice(0, hash);
    }
    const query = url.indexOf('?');
    if (query >= 0) url = url.slice(0, query);
    if (url === '') return null;
    if (/%(?:2f|5c|00)/i.test(url)) throw refused(where, 'its address hides a folder separator or a null character');
    let decoded;
    try {
        decoded = decodeURIComponent(url);
    } catch {
        throw refused(where, 'its address has a broken %-escape');
    }
    if (NOT_IN_A_NAME.test(decoded)) throw refused(where, 'its address has characters that cannot be in a file name here');
    if (decoded.endsWith('/')) throw refused(where, 'it names a folder');
    const rootRelative = decoded.startsWith('/');
    const segments = rootRelative ? [] : [...dir];
    for (const segment of decoded.split('/')) {
        if (segment === '' || segment === '.') continue;
        if (segment === '..') {
            if (segments.length === 0) throw outside(where);
            segments.pop();
            continue;
        }
        const problem = nameProblem(segment);
        if (problem) throw refused(where, problem);
        segments.push(segment);
    }
    if (segments.length === 0) throw refused(where, 'it names a folder');
    return {
        segments,
        ending: path.extname(segments.at(-1)).toLowerCase(),
        fragment: SAFE_FRAGMENT.test(fragment) ? fragment : '',
        rootRelative
    };
};

const latin1 = (bytes, from, to) => bytes.subarray(from, to).toString('latin1');

/** The image type its first bytes show, whatever its name says, as browsers sniff images. */
const sniffImage = (b) => {
    if (b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
    if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
    if (/^GIF8[79]a$/.test(latin1(b, 0, 6))) return 'image/gif';
    if (latin1(b, 0, 4) === 'RIFF' && latin1(b, 8, 12) === 'WEBP') return 'image/webp';
    if (latin1(b, 4, 8) === 'ftyp' && /avi[fs]/.test(latin1(b, 8, 64))) return 'image/avif';
    if (b.length > 6 && b[0] === 0 && b[1] === 0 && b[2] === 1 && b[3] === 0) return 'image/x-icon';
    return null;
};

const sniffFont = (b) => {
    const start = latin1(b, 0, 4);
    if (start === 'wOF2') return 'font/woff2';
    if (start === 'wOFF') return 'font/woff';
    if (start === 'OTTO') return 'font/otf';
    if (start === 'true' || b.subarray(0, 4).equals(Buffer.from([0, 1, 0, 0]))) return 'font/ttf';
    return null;
};

const decodeText = (bytes, where) => {
    let text;
    try {
        // Drops a UTF-8 byte order mark.
        text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
        throw new CliError('not_utf8', `${capital(where)} is not valid UTF-8 text. Save it as UTF-8 and try again.`);
    }
    if (BINARY.test(text)) {
        throw new CliError('binary', `${capital(where)} contains binary data or control characters, so it cannot be put inside the page.`);
    }
    return text;
};

/**
 * The file's contents checked: scripts and stylesheets are UTF-8 text; an
 * image or a font must be one (a .svg must be SVG text). Returns the text, or
 * the type that goes into the data: URL.
 */
const checkContents = (kind, ending, bytes, where) => {
    if (kind === 'script' || kind === 'style') return { text: decodeText(bytes, where) };
    if (ending === '.svg') {
        let text;
        try {
            text = decodeText(bytes, where);
        } catch {
            throw refused(where, 'its contents are not an SVG image');
        }
        if (!text.trimStart().startsWith('<') || !/<svg[\s>]/i.test(text)) throw refused(where, 'its contents are not an SVG image');
        return { mime: 'image/svg+xml' };
    }
    const mime = kind === 'font' ? sniffFont(bytes) : sniffImage(bytes);
    if (!mime) throw refused(where, `its contents are not ${kind === 'font' ? 'a font' : 'an image'}`);
    return { mime };
};

/**
 * Read one linked file once, by its real path. Null when it does not exist.
 * An address used again gets the same answer without another look at the disk.
 */
const load = async (state, ref, kind, where) => {
    const target = path.join(state.root, ...ref.segments);
    const key = `${kind}\u0000${target}`;
    if (!state.found.has(key)) {
        state.found.set(key, await find(state, target, kind, where).then((file) => ({ file }), (error) => ({ error })));
    }
    const { file, error } = state.found.get(key);
    if (error) throw error;
    return file;
};

const find = async (state, target, kind, where) => {
    let real;
    try {
        real = await realpath(target);
    } catch (error) {
        if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return null;
        throw refused(where, 'it cannot be opened');
    }
    const relative = path.relative(state.root, real);
    if (relative === '' || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
        throw outside(where, { link: true });
    }
    for (const segment of relative.split(path.sep)) {
        const problem = nameProblem(segment);
        if (problem) throw refused(where, problem);
    }
    const ending = path.extname(real).toLowerCase();
    // A link named like an image must also lead to a file named like one.
    if (!KINDS[kind].endings.has(ending)) throw refused(where, `it is not ${KINDS[kind].noun} file`);
    const known = state.files.get(real);
    if (known) return known;
    if (state.files.size >= MAX_LINKED_FILES) {
        throw new CliError('too_large', `The page links more than ${MAX_LINKED_FILES} files. bu-ble bundle joins small pages only.`);
    }
    let handle;
    let bytes;
    try {
        // Only a regular file is opened: opening a pipe or a device could wait forever.
        const named = await lstat(real, { bigint: true });
        if (!named.isFile()) throw refused(where, 'it is not a regular file');
        handle = await open(real, 'r');
        // The file that was opened is the one that was checked, not something put in its place since.
        const info = await handle.stat({ bigint: true });
        if (!info.isFile() || named.ino !== info.ino || named.dev !== info.dev) throw refused(where, 'it is not a regular file');
        const size = Number(info.size);
        if (size > MAX_SOURCE_BYTES) throw tooLargePart(where, size);
        if (state.read + size > READ_BUDGET) throw new CliError('too_large', `The files the page links are more than ${formatSize(READ_BUDGET)} in all. bu-ble bundle joins small pages only.`);
        const buffer = Buffer.alloc(Math.min(size + 1, MAX_SOURCE_BYTES + 1));
        let total = 0;
        while (total < buffer.length) {
            const { bytesRead } = await handle.read(buffer, total, buffer.length - total, null);
            if (bytesRead === 0) break;
            total += bytesRead;
        }
        if (total > MAX_SOURCE_BYTES) throw tooLargePart(where, total);
        bytes = buffer.subarray(0, total);
        state.read += total;
    } catch (error) {
        throw error instanceof CliError ? error : refused(where, 'it cannot be read');
    } finally {
        await handle?.close().catch(() => {});
    }
    const file = { real, kind, ending, bytes, ...checkContents(kind, ending, bytes, where), where, uses: 0 };
    state.files.set(real, file);
    return file;
};

/** The size of a file's data: URL, without making it. */
const dataUrlLength = (file, fragment) => `data:${file.mime};base64,`.length + 4 * Math.ceil(file.bytes.length / 3) + fragment.length;

/** A file's data: URL; its base64 text is made once, however often the file is used. */
const dataUrl = (file, fragment) => {
    file.base64 ??= file.bytes.toString('base64');
    return `data:${file.mime};base64,${file.base64}${fragment}`;
};

/** The kind of a file an image or style address may name: image, font or null (left as it is). */
const assetKind = (ending) => (IMAGE_ENDINGS.has(ending) ? 'image' : FONT_ENDINGS.has(ending) ? 'font' : null);

/** The ending an address names, before it is decoded, to tell whether it is an image or font at all. */
const addressEnding = (address) => path.extname(address.split(/[?#]/)[0].trim()).toLowerCase();

/**
 * Inline an image or font address, or return null to leave it as it is: a
 * remote address, another kind of file (video, data) or a file that is not there.
 */
const inlineAsset = async (state, address, dir, where, { fonts = true } = {}) => {
    if (!isLocalReference(address)) return null;
    const named = assetKind(addressEnding(address));
    if (!named || (named === 'font' && !fonts)) return null;
    const ref = locate(address, dir, where);
    if (!ref) return null;
    const kind = assetKind(ref.ending);
    if (!kind || (kind === 'font' && !fonts)) return null;
    const file = await load(state, ref, kind, where);
    if (!file) return null;
    file.uses++;
    // The data: URL takes the place of the address: counted before it is made.
    charge(state, dataUrlLength(file, ref.fragment) - Buffer.byteLength(address), where, file);
    state.used[KINDS[kind].count].add(file.real);
    return dataUrl(file, ref.fragment);
};

const applyEdits = (text, edits) => {
    edits.sort((a, b) => a.start - b.start || a.end - b.end);
    const parts = [];
    let at = 0;
    for (const edit of edits) {
        if (edit.start < at) throw new CliError('internal', 'Two changes to the page overlap. Nothing was written.');
        parts.push(text.slice(at, edit.start), edit.text);
        at = edit.end;
    }
    parts.push(text.slice(at));
    return parts.join('');
};

// ─────────────────────────────────────────────────────────────────────────────
// Stylesheets.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * CSS with its local images and fonts as data: URLs. `dir` is the folder the
 * CSS addresses are relative to. A local @import is refused.
 */
const inlineCss = async (state, css, dir, place) => {
    const plain = blankCssComments(css);
    const imports = [];
    for (const found of plain.matchAll(CSS_IMPORT)) {
        if (isLocalReference(found[1])) {
            throw unsupported(`${capital(place.self)} imports another stylesheet with @import. ` +
                'bu-ble bundle does not join style imports: let the build join them, or link each stylesheet from the page.');
        }
        imports.push({ start: found.index, end: found.index + found[0].length });
    }
    const edits = [];
    let nextImport = 0;
    for (const found of plain.matchAll(CSS_URL)) {
        // The url() of a remote @import is that import's own address. Both come in order.
        while (nextImport < imports.length && imports[nextImport].end < found.index) nextImport++;
        if (nextImport < imports.length && found.index >= imports[nextImport].start) continue;
        const group = found[1] !== undefined ? 1 : found[2] !== undefined ? 2 : 3;
        const [start, end] = found.indices[group];
        const address = css.slice(start, end);
        const where = `${FONT_ENDINGS.has(addressEnding(address)) ? 'a font' : 'an image'} ${place.inside}`;
        const replacement = await inlineAsset(state, address, dir, where);
        if (replacement !== null) edits.push({ start, end, text: replacement });
    }
    return edits.length ? applyEdits(css, edits) : css;
};

// ─────────────────────────────────────────────────────────────────────────────
// Scripts.
// ─────────────────────────────────────────────────────────────────────────────

const SOURCE_MAP_COMMENT = /\/\/[#@][ \t]+sourceMappingURL=[^\n]*\s*$/;
const SOURCE_MAP_CSS = /\/\*[#@][ \t]+sourceMappingURL=[^*]*\*\/\s*$/;

const regionAt = (regions, index) => {
    let low = 0;
    let high = regions.length - 1;
    while (low <= high) {
        const middle = (low + high) >> 1;
        const region = regions[middle];
        if (index < region.from) high = middle - 1;
        else if (index >= region.to) low = middle + 1;
        else return region;
    }
    return null;
};

/** `new URL("…", import.meta.url)`, up to the quote of the address: how a built module names a file next to it. */
const NEW_URL = /(?<![\w$.])new\s+URL\s*\(\s*(?=["'`])/g;
const META_URL_ARGUMENT = /^\s*,\s*import\s*\.\s*meta\s*\.\s*url\s*\)/;
/** An address written plainly: path characters only, nothing escaped or encoded. */
const PLAIN_ADDRESS = /^(?!\/\/)[\w.~/-]+$/;

/** What can end an expression before a backtick, which makes the template a tagged one, unless it is one of these words. */
const VALUE_AFTER = /[(,=:[!&|?{};+\-*%<>~^]/;
const KEYWORDS_BEFORE_VALUE = new Set(['return', 'typeof', 'void', 'delete', 'case', 'in', 'of', 'instanceof', 'yield', 'await', 'else', 'do', 'throw', 'new', 'extends']);

/** Whether the template whose backtick is at `at` goes to a tag function. When in doubt, it does. */
const isTagged = (code, at) => {
    let k = at - 1;
    while (k >= 0 && /\s/.test(code[k])) k--;
    if (k < 0) return false;
    if (/[\w$]/.test(code[k])) {
        let start = k;
        while (start > 0 && /[\w$]/.test(code[start - 1])) start--;
        return !KEYWORDS_BEFORE_VALUE.has(code.slice(start, k + 1));
    }
    if (code.startsWith('...', k - 2)) return false; // a spread
    return !VALUE_AFTER.test(code[k]);
};

/**
 * The template texts of a masked script that go to a tag function, such as
 * String.raw, which reads them as written: by the offset where each text
 * starts, as in `mask.regions`. Follows the templates the way maskScript
 * does, on its masked code, where only their backticks, ${ and } are left.
 */
const taggedTexts = (mask) => {
    const code = mask.code;
    const length = code.length;
    const found = new Set();
    const open = []; // each open ${ … }: the brace depth where it closes, and whether its template is tagged
    let depth = 0;
    const text = (from, tagged) => {
        let k = from;
        while (k < length && code[k] !== '`' && !(code[k] === '$' && code[k + 1] === '{')) k++;
        if (tagged && k > from) found.add(from);
        if (k >= length) return length;
        if (code[k] === '`') return k + 1;
        open.push({ depth, tagged });
        return k + 2;
    };
    let at = 0;
    while (at < length) {
        const char = code[at];
        if (char === '`') {
            at = text(at + 1, isTagged(code, at));
        } else if (char === '}' && open.length > 0 && open.at(-1).depth === depth) {
            at = text(at + 1, open.pop().tagged);
        } else {
            if (char === '{') depth++;
            else if (char === '}') depth--;
            at++;
        }
    }
    return found;
};

/**
 * A linked script, ready to go inside a <script> element: imports of other
 * files refused; image and font addresses in its strings inlined where they
 * are exactly a root-relative path, or `new URL(path, import.meta.url)`
 * relative to the script; and every “</script” and “<!--” in a string,
 * untagged template, regular expression or comment written with \x3c, which
 * matches and reads the same there. Either sequence in code or in a tagged
 * template, whose function reads the text as written, is refused. `dir`
 * holds the segments of the script's folder. Every byte it adds is charged
 * before it is added.
 */
const prepareScript = async (state, file, place, dir) => {
    let code = file.text;
    let mask = maskScript(code);
    const map = SOURCE_MAP_COMMENT.exec(code);
    if (map && regionAt(mask.regions, map.index)?.kind === 'comment') {
        code = code.slice(0, map.index).trimEnd();
        mask = maskScript(code);
    }
    file.uses++;
    charge(state, Buffer.byteLength(code), place.self, file);

    for (const found of mask.code.matchAll(MODULE_LOAD)) {
        const specifier = mask.strings.get(found.index + found[0].length);
        if (specifier !== undefined && RELATIVE_SPECIFIER.test(specifier)) throw chunked(place.self);
    }
    for (const [pattern, what] of RUNTIME_LOADS) {
        if (pattern.test(mask.code)) noteRuntime(state, `${what} ${place.inside}`);
    }

    const edits = [];
    /** The string at `offset` with its closing quote, or null for a template with code in it. */
    const literal = (offset) => {
        const value = mask.strings.get(offset);
        return value !== undefined && code[offset + 1 + value.length] === code[offset] ? value : null;
    };
    const inlineString = (offset, value, replacement) => edits.push({ start: offset + 1, end: offset + 1 + value.length, text: replacement });

    // new URL("logo.svg", import.meta.url): relative to the script's own folder, which is no longer where it runs.
    const relativeToScript = new Set();
    for (const found of mask.code.matchAll(NEW_URL)) {
        const offset = found.index + found[0].length;
        const value = literal(offset);
        if (value === null || !META_URL_ARGUMENT.test(mask.code.slice(offset + value.length + 2, offset + value.length + 64))) continue;
        relativeToScript.add(offset);
        const kind = PLAIN_ADDRESS.test(value) ? assetKind(addressEnding(value)) : null;
        const where = `${kind === 'font' ? 'a font' : kind === 'image' ? 'an image' : 'a file'} that ${place.self} loads with import.meta.url`;
        const replacement = kind ? await inlineAsset(state, value, dir, where) : null;
        if (replacement === null) noteRuntime(state, where);
        else inlineString(offset, value, replacement);
    }

    // "/assets/logo-abc.svg": the address a build writes for an imported image, from the page's folder.
    for (const offset of mask.strings.keys()) {
        const value = literal(offset);
        if (value === null || relativeToScript.has(offset) || !ASSET_PATH.test(value)) continue;
        const where = `${FONT_ENDINGS.has(addressEnding(value)) ? 'a font' : 'an image'} path ${place.inside}`;
        let replacement = null;
        try {
            replacement = await inlineAsset(state, value, [], where);
        } catch (error) {
            // Only a guess that the string is an address: leave it, unless the file is real and too big.
            if (error?.code === 'too_large') throw error;
        }
        if (replacement === null) noteRuntime(state, `${where} that was not inlined`);
        else inlineString(offset, value, replacement);
    }

    let tagged = null;
    for (const found of code.matchAll(/<(?=\/script|!--)/gi)) {
        const what = code.startsWith('<!--', found.index) ? '<!--' : '</script';
        const region = regionAt(mask.regions, found.index);
        if (!region) throw unsafeScript(place.self, what);
        if (region.kind === 'template') {
            tagged ??= taggedTexts(mask);
            if (tagged.has(region.from)) throw unsafeTagged(place.self, what);
        }
        let backslashes = 0;
        while (code[found.index - 1 - backslashes] === '\\') backslashes++;
        // An escaped “\<” becomes \x3c; an unescaped “<” gains its escape.
        const start = region.kind !== 'comment' && backslashes % 2 === 1 ? found.index - 1 : found.index;
        charge(state, 4 - (found.index + 1 - start), place.self, file);
        edits.push({ start, end: found.index + 1, text: '\\x3c' });
    }
    return edits.length ? applyEdits(code, edits) : code;
};

// ─────────────────────────────────────────────────────────────────────────────
// The page.
// ─────────────────────────────────────────────────────────────────────────────

const scriptType = (tag) => (tag.attributes.get('type') ?? '').trim().toLowerCase();

/** The attributes of a tag as written, but for some. */
const keptAttributes = (page, spans, keep) =>
    spans.filter((span) => keep(span.name)).map((span) => ` ${page.slice(span.start, span.end)}`).join('');

/** The line of each offset in `text`, from one pass over it. */
const lineIndex = (text) => {
    const starts = [0];
    for (let at = text.indexOf('\n'); at >= 0; at = text.indexOf('\n', at + 1)) starts.push(at + 1);
    return (index) => {
        let low = 0;
        let high = starts.length - 1;
        while (low < high) {
            const middle = (low + high + 1) >> 1;
            if (starts[middle] <= index) low = middle;
            else high = middle - 1;
        }
        return low + 1;
    };
};

/** The offset of the last </body> outside comments and raw text, or the end of the page. */
const bodyEnd = (text, scan) => {
    const skipped = [...scan.comments, ...scan.texts.map(({ index, text: inner }) => ({ start: index, end: index + inner.length }))]
        .sort((a, b) => a.start - b.start);
    const isSkipped = (index) => {
        let low = 0;
        let high = skipped.length - 1;
        while (low <= high) {
            const middle = (low + high) >> 1;
            if (index < skipped[middle].start) high = middle - 1;
            else if (index >= skipped[middle].end) low = middle + 1;
            else return true;
        }
        return false;
    };
    let found = text.length;
    for (const match of text.matchAll(/<\/body[\s/>]/gi)) {
        if (!isSkipped(match.index)) found = match.index;
    }
    return found;
};

/**
 * Bundle the page at `entry`. Returns the new page's source, its size in
 * UTF-8 bytes, how many files of each kind went in, and warnings.
 */
export const bundlePage = async (entry) => {
    const file = path.resolve(entry);
    try {
        if ((await lstat(file)).isSymbolicLink()) {
            throw new CliError('refused_file', 'That is a link to a page somewhere else. Name the page file itself, in the folder the build wrote.');
        }
    } catch (error) {
        if (error instanceof CliError) throw error;
        // readPage reports a missing or unreadable file in its own words.
    }
    const { source: page } = await readPage(file);
    const entryReport = inspectPage(page);
    if (entryReport.error?.code === 'unbuilt_template') throw entryReport.error;

    const state = {
        root: await realpath(path.dirname(file)),
        files: new Map(),
        found: new Map(),
        read: 0,
        output: 0,
        used: { scripts: new Set(), styles: new Set(), images: new Set(), fonts: new Set() },
        runtime: { first: null, count: 0 }
    };
    const scan = scanMarkup(page);
    const textOf = new Map(scan.texts.map((entry) => [entry.tag, entry]));
    const line = lineIndex(page);
    const isProtected = (tag) => (tag.attributes.get('integrity') ?? '').trim() !== '';
    const edits = [];
    const moved = [];
    const preloads = [];
    const modules = new Set();
    const firstModule = scan.tags.find((tag) => tag.name === 'script' && scriptType(tag) === 'module')?.index ?? Infinity;

    const base = scan.tags.find((tag) => tag.name === 'base' && (tag.attributes.get('href') ?? '').trim() !== '');
    if (base) {
        throw unsupported(`The page has a <base> tag with an address (line ${line(base.index)}), which changes what its links point to. ` +
            'bu-ble ignores <base>, so remove it and use addresses relative to the page, then bundle it again.');
    }

    const policy = scan.tags.find((tag) => tag.name === 'meta' && (tag.attributes.get('http-equiv') ?? '').trim().toLowerCase() === 'content-security-policy');
    if (policy) {
        throw unsupported(`The page sets its own Content-Security-Policy (line ${line(policy.index)}), which can block the scripts and styles bu-ble bundle puts inside it. ` +
            'bu-ble runs the page under its own policy, so remove the meta tag, then bundle it again.');
    }

    /** Replace one attribute's value with a data: URL, if it names a local image. */
    const inlineAttribute = async (tag, name, where) => {
        const span = tag.spans.find((candidate) => candidate.name === name);
        if (!span) return;
        const replacement = await inlineAsset(state, span.value, [], where, { fonts: false });
        if (replacement !== null) edits.push({ start: span.start, end: span.end, text: `${span.rawName}="${escapeAttribute(replacement)}"` });
    };

    for (const tag of scan.tags) {
        const at = line(tag.index);
        let replaced = false;

        if (tag.name === 'script' && tag.attributes.has('src') && isLocalReference(tag.attributes.get('src'))) {
            const where = `the script on line ${at}`;
            const type = scriptType(tag);
            const ref = locate(tag.attributes.get('src'), [], where);
            if (!ref) throw refused(where, 'its address names no file');
            if (type === 'text/babel' || type === 'text/jsx' || UNBUILT_SCRIPT_ENDINGS.has(ref.ending)) throw unbuilt(where);
            if (!SCRIPT_TYPES.has(type)) {
                throw unsupported(`The script on line ${at} has a type that is not JavaScript, so bu-ble bundle cannot put it inside the page.`);
            }
            if (tag.attributes.has('nomodule')) {
                throw unsupported(`The script on line ${at} is for old browsers only (nomodule), as in a legacy build. ` +
                    'Build the app without legacy support, then bundle it again.');
            }
            if (tag.attributes.has('onload')) {
                throw unsupported(`The script on line ${at} runs code when it has loaded (onload), which a script inside the page never does.`);
            }
            if (!SCRIPT_ENDINGS.has(ref.ending)) throw refused(where, 'a script must be a .js, .mjs or .cjs file');
            if (isProtected(tag)) throw integrityProtected('the script', at);
            const text = textOf.get(tag);
            const close = text.index + text.text.length;
            const closeEnd = close < page.length ? page.indexOf('>', close) : -1;
            if (closeEnd < 0) throw unsupported(`The script on line ${at} is not closed with </script>.`);
            const linked = await load(state, ref, 'script', where);
            if (!linked) throw missing(where, ref.rootRelative);
            const isModule = type === 'module';
            if (isModule) {
                if (modules.has(linked.real)) {
                    throw unsupported(`The script on line ${at} links a module that the page already links. A browser runs it once; inside the page it would run twice.`);
                }
                modules.add(linked.real);
            }
            // A classic script inside the page ignores async and defer and runs at once, before the rest of the page is read.
            const isAsync = !isModule && tag.attributes.has('async');
            const deferred = !isModule && !isAsync && tag.attributes.has('defer');
            if (deferred && firstModule < tag.index) {
                throw unsupported(`The deferred script on line ${at} comes after a module script. ` +
                    'Inside the page it would run before that module, so bu-ble bundle leaves it to you: make it a module, or put it before the module scripts.');
            }
            const code = await prepareScript(state, linked, { self: where, inside: `in the script on line ${at}` }, ref.segments.slice(0, -1));
            state.used.scripts.add(linked.real);
            const dropped = new Set(['src', 'integrity', 'charset', ...(deferred || isAsync ? ['defer', 'async'] : [])]);
            const element = `<script${keptAttributes(page, tag.spans, (name) => !dropped.has(name))}>${code}</script>`;
            if (deferred || isAsync) {
                // A deferred script runs once the page is read: at the end of the body, it still runs after everything before it.
                // An async one may run at any time without holding up the page: there, it runs once the page is read, before it is done.
                moved.push(element);
                edits.push({ start: tag.index, end: closeEnd + 1, text: '' });
            } else {
                edits.push({ start: tag.index, end: closeEnd + 1, text: element });
            }
            replaced = true;
        } else if (tag.name === 'link' && isLocalReference(tag.attributes.get('href') ?? '')) {
            const rel = words(tag.attributes.get('rel'));
            const as = (tag.attributes.get('as') ?? '').trim().toLowerCase();
            if (rel.includes('stylesheet')) {
                const where = `the stylesheet on line ${at}`;
                if (rel.includes('alternate') || tag.attributes.has('disabled')) {
                    throw unsupported(`The stylesheet on line ${at} is an alternate or disabled stylesheet, which a <style> element cannot be.`);
                }
                if (tag.attributes.has('onload')) {
                    throw unsupported(`The stylesheet on line ${at} changes itself when it loads (onload), which a style inside the page never does. ` +
                        'Link it as an ordinary stylesheet, then bundle it again.');
                }
                const ref = locate(tag.attributes.get('href'), [], where);
                if (!ref) throw refused(where, 'its address names no file');
                if (UNBUILT_STYLE_ENDINGS.has(ref.ending)) throw unbuilt(where);
                if (!STYLE_ENDINGS.has(ref.ending)) throw refused(where, 'a stylesheet must be a .css file');
                if (isProtected(tag)) throw integrityProtected('the stylesheet', at);
                const linked = await load(state, ref, 'style', where);
                if (!linked) throw missing(where, ref.rootRelative);
                let css = linked.text.replace(SOURCE_MAP_CSS, '');
                if (/<\/style/i.test(css)) throw unsafeStyle(where);
                linked.uses++;
                charge(state, Buffer.byteLength(css), where, linked);
                css = await inlineCss(state, css, ref.segments.slice(0, -1), { self: where, inside: `in the stylesheet on line ${at}` });
                state.used.styles.add(linked.real);
                const kept = keptAttributes(page, tag.spans, (name) => ['media', 'title', 'id', 'nonce', 'blocking'].includes(name));
                edits.push({ start: tag.index, end: tag.end, text: `<style${kept}>${css}</style>` });
                replaced = true;
            } else if (rel.includes('modulepreload')) {
                if (isProtected(tag)) throw integrityProtected('the module preload', at);
                preloads.push(tag);
                replaced = true;
            } else if (rel.includes('preload') || rel.includes('prefetch')) {
                if (rel.includes('preload') && isProtected(tag)) throw integrityProtected('the preload', at);
                if (as === 'style' && tag.attributes.has('onload')) {
                    throw unsupported(`The preload on line ${at} turns itself into a stylesheet when it loads (onload). ` +
                        'Link the stylesheet as an ordinary stylesheet, then bundle it again.');
                }
                // Only a hint to fetch early: what it names is inlined where it is used, or is missing either way.
                if (rel.includes('prefetch') || ['style', 'script', 'font', 'image'].includes(as)) {
                    edits.push({ start: tag.index, end: tag.end, text: '' });
                    replaced = true;
                }
            } else if (rel.some((word) => ['icon', 'apple-touch-icon', 'mask-icon'].includes(word))) {
                await inlineAttribute(tag, 'href', `the icon on line ${at}`);
            }
        } else if (tag.name === 'img' || tag.name === 'source' || tag.name === 'input') {
            await inlineAttribute(tag, 'src', `the image on line ${at}`);
            const srcset = tag.spans.find((span) => span.name === 'srcset');
            if (srcset && !(srcset.rawValue ?? '').includes('&')) {
                const where = `an image in the srcset on line ${at}`;
                let changed = false;
                const candidates = [];
                for (const candidate of parseSrcset(srcset.value)) {
                    const replacement = await inlineAsset(state, candidate.url, [], where, { fonts: false });
                    if (replacement !== null) changed = true;
                    candidates.push(`${replacement ?? candidate.url}${candidate.descriptor ? ` ${candidate.descriptor}` : ''}`);
                }
                if (changed) edits.push({ start: srcset.start, end: srcset.end, text: `${srcset.rawName}="${escapeAttribute(candidates.join(', '))}"` });
            }
        } else if (tag.name === 'video') {
            await inlineAttribute(tag, 'poster', `the video poster on line ${at}`);
        }

        // Style attributes: images and fonts in url(). One with a character reference is left as it is.
        const style = tag.spans.find((span) => span.name === 'style');
        if (!replaced && style && style.rawValue && !style.rawValue.includes('&') && /url\(/i.test(style.value)) {
            const css = await inlineCss(state, style.value, [], { self: `the style attribute on line ${at}`, inside: `in the style attribute on line ${at}` });
            if (css !== style.value) edits.push({ start: style.start, end: style.end, text: `${style.rawName}="${escapeAttribute(css)}"` });
        }
    }

    for (const { tag, text, index } of scan.texts) {
        const at = line(tag.index);
        if (tag.name === 'style' && /url\(|@import/i.test(text)) {
            const css = await inlineCss(state, text, [], { self: `the style on line ${at}`, inside: `in the style on line ${at}` });
            if (css !== text) edits.push({ start: index, end: index + text.length, text: css });
        } else if (tag.name === 'script' && !tag.attributes.has('src') && SCRIPT_TYPES.has(scriptType(tag))) {
            const mask = maskScript(text);
            for (const found of mask.code.matchAll(MODULE_LOAD)) {
                const specifier = mask.strings.get(found.index + found[0].length);
                if (specifier !== undefined && RELATIVE_SPECIFIER.test(specifier)) throw chunked(`the script on line ${at}`);
            }
        }
    }

    // A module preload is a hint for a file the app imports: the module the page links already is fine, any other is a chunk.
    for (const tag of preloads) {
        const where = `the module preload on line ${line(tag.index)}`;
        const ref = locate(tag.attributes.get('href'), [], where);
        let real = null;
        if (ref) {
            try {
                real = await realpath(path.join(state.root, ...ref.segments));
            } catch {
                real = null;
            }
        }
        if (real === null || !modules.has(real)) throw chunked(where);
        edits.push({ start: tag.index, end: tag.end, text: '' });
    }

    if (moved.length) {
        const at = bodyEnd(page, scan);
        edits.push({ start: at, end: at, text: moved.join('\n') });
    }

    const output = applyEdits(page, edits);
    const bytes = Buffer.byteLength(output, 'utf8');
    if (bytes > MAX_SOURCE_BYTES) {
        const largest = [...state.files.values()].sort((a, b) => b.bytes.length - a.bytes.length)[0];
        throw new CliError('too_large', `The new page would be ${formatSize(bytes)}. bu-ble shares one HTML file of up to ${formatSize(MAX_SOURCE_BYTES)}. ` +
            (largest ? `Its largest part is ${largest.where} (${formatSize(largest.bytes.length)}). ` : '') +
            'Use fewer or smaller images, or make the app smaller.');
    }
    if (!output.isWellFormed() || BINARY.test(output)) throw new CliError('internal', 'The new page is not plain text. Nothing was written.');
    const report = inspectPage(output);
    if (report.error) throw report.error;

    const inlined = Object.fromEntries(Object.entries(state.used).map(([kind, set]) => [kind, set.size]));
    const warnings = [];
    if (Object.values(inlined).every((count) => count === 0)) {
        warnings.push({
            code: 'nothing_inlined',
            message: 'The page links no files from its folder, so the new page is a copy of it. You can check or share the page itself.'
        });
    }
    if (state.runtime.count) {
        warnings.push({
            code: 'runtime_files',
            message: `A script loads files while it runs (first: ${state.runtime.first}${state.runtime.count > 1 ? `; ${state.runtime.count} in all` : ''}). ` +
                'bu-ble bundle cannot put those inside the page, so they will be missing in bu-ble unless they come from full https:// addresses.'
        });
    }
    warnings.push(...report.warnings);
    return { source: output, bytes, inlined, warnings };
};
