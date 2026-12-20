import { open, stat } from 'node:fs/promises';
import path from 'node:path';

import { CliError } from './errors.mjs';

/**
 * The one input of the CLI: a single, explicitly named, self-contained UTF-8
 * HTML file. Nothing next to it is read. The receiving web app validates
 * the page independently before showing the review.
 */

/** UTF-8 byte budget of the page. */
export const MAX_SOURCE_BYTES = 256 * 1024;
/** Title length in Unicode code points. */
export const TITLE_MAX_LENGTH = 40;
/** Used when the page names itself nowhere and no --title was given. */
export const FALLBACK_TITLE = 'Untitled page';

const HTML_EXTENSIONS = new Set(['.html', '.htm']);
const SCRIPT_EXTENSIONS = new Set(['.tsx', '.jsx', '.ts', '.js', '.mjs', '.cjs', '.mts', '.cts']);
const COMPONENT_EXTENSIONS = new Set(['.vue', '.svelte', '.astro']);
const UNBUILT_ENTRY = /\.(?:tsx?|jsx|mts|vue|svelte)(?:[?#].*)?$/i;

// Match the character classes refused in a bu-ble title.
const INVALID_LINE = /[\p{Cc}\p{Bidi_Control}\p{Zl}\p{Zp}]/u;
const BIDI_CONTROLS = /\p{Bidi_Control}/gu;
const LINE_BREAKS_AND_CONTROLS = /[\p{Cc}\p{Zl}\p{Zp}]/gu;
// What the web app's file reader treats as binary data (paste.ts).
// eslint-disable-next-line no-control-regex
export const BINARY = /[\x00-\x08\x0e-\x1b]/;

export const formatSize = (bytes) =>
    bytes < 1024 ? `${bytes} bytes` : `${(bytes / 1024).toFixed(1).replace(/\.0$/, '')} KB`;

/** Collapse whitespace, drop control characters and cap at 40 code points. */
export const normalizeTitle = (raw) => {
    // eslint-disable-next-line no-control-regex
    const cleaned = raw.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
    if (!cleaned) return null;
    return Array.from(cleaned).slice(0, TITLE_MAX_LENGTH).join('').trim();
};

/** Why a title given with --title cannot be used as it is, or null. It is never changed silently. */
export const titleProblem = (title) => {
    if (typeof title !== 'string' || !title.isWellFormed()) return 'Write the title as plain text.';
    if (!title.trim()) return `The title is empty. Use 1 to ${TITLE_MAX_LENGTH} characters.`;
    if (INVALID_LINE.test(title)) return 'Write the title on one line, without control or text-direction characters.';
    const length = Array.from(title).length;
    if (length > TITLE_MAX_LENGTH) return `The title has ${length} characters. Use at most ${TITLE_MAX_LENGTH}.`;
    if (title !== normalizeTitle(title)) {
        return 'Remove spaces at the start and end of the title, and use single spaces between words.';
    }
    return null;
};

const NAMED_ENTITIES = {
    amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0', ndash: '\u2013', mdash: '\u2014',
    hellip: '\u2026', middot: '\u00b7', bull: '\u2022', copy: '\u00a9', reg: '\u00ae', trade: '\u2122',
    lsquo: '\u2018', rsquo: '\u2019', ldquo: '\u201c', rdquo: '\u201d', laquo: '\u00ab', raquo: '\u00bb'
};

/** Common character references. Enough for a title or a URL; unknown names stay as written. */
export const decodeEntities = (text) =>
    text.replace(/&(?:#(\d{1,7})|#[xX]([0-9A-Fa-f]{1,6})|([A-Za-z][A-Za-z0-9]{1,31}));?/g, (match, dec, hex, name) => {
        if (name !== undefined) return Object.hasOwn(NAMED_ENTITIES, name) ? NAMED_ENTITIES[name] : match;
        const point = dec !== undefined ? Number(dec) : parseInt(hex, 16);
        if (point === 0 || point > 0x10ffff || (point >= 0xd800 && point <= 0xdfff)) return '\ufffd';
        return String.fromCodePoint(point);
    });

/** A title made from the page's own words: one line, at most 40 code points. */
const titleFromText = (raw) => {
    const cleaned = decodeEntities(raw).replace(BIDI_CONTROLS, '').replace(LINE_BREAKS_AND_CONTROLS, ' ')
        .replace(/\s+/g, ' ').trim();
    if (!cleaned) return null;
    const points = Array.from(cleaned);
    const shortened = points.length > TITLE_MAX_LENGTH;
    const title = shortened ? `${points.slice(0, TITLE_MAX_LENGTH - 1).join('').trimEnd()}\u2026` : cleaned;
    return titleProblem(title) === null ? { title, shortened } : null;
};

// ─────────────────────────────────────────────────────────────────────────────
// A small markup scanner. It finds tags and the text of raw-text elements; it
// skips comments, and never looks for tags inside a script or a style.
// ─────────────────────────────────────────────────────────────────────────────

const RAW_TEXT = new Set(['script', 'style', 'textarea', 'title', 'xmp', 'iframe', 'noembed', 'noframes', 'noscript']);
const TAG_NAME = /<([A-Za-z][A-Za-z0-9-]*)/y;
const ATTRIBUTE = /([^\s"'>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;

/**
 * Tags in order, each with its attributes (the first of each name, decoded)
 * and `spans`: every attribute as written, with its offsets. `texts` holds the
 * text of raw-text elements, and `comments` the ranges of comments.
 */
export const scanMarkup = (source) => {
    const tags = [];
    const texts = [];
    const comments = [];
    const length = source.length;
    let at = 0;
    while (at < length) {
        const open = source.indexOf('<', at);
        if (open < 0) break;
        if (source.startsWith('<!--', open)) {
            const end = source.indexOf('-->', open + 4);
            at = end < 0 ? length : end + 3;
            comments.push({ start: open, end: at });
            continue;
        }
        const next = source[open + 1];
        if (next === '!' || next === '?') {
            const end = source.indexOf('>', open + 2);
            at = end < 0 ? length : end + 1;
            comments.push({ start: open, end: at });
            continue;
        }
        TAG_NAME.lastIndex = open;
        const match = TAG_NAME.exec(source);
        if (!match) {
            at = open + 1;
            continue;
        }
        const name = match[1].toLowerCase();
        // The end of the tag: a '>' outside a quoted attribute value.
        let end = TAG_NAME.lastIndex;
        let quote = null;
        let afterEquals = false;
        for (; end < length; end++) {
            const char = source[end];
            if (quote) {
                if (char === quote) quote = null;
            } else if (char === '>') {
                break;
            } else if (char === '=') {
                afterEquals = true;
            } else if ((char === '"' || char === "'") && afterEquals) {
                quote = char;
                afterEquals = false;
            } else if (!/\s/.test(char)) {
                afterEquals = false;
            }
        }
        const attributes = new Map();
        const spans = [];
        const from = TAG_NAME.lastIndex;
        for (const attribute of source.slice(from, end).matchAll(ATTRIBUTE)) {
            const key = attribute[1].toLowerCase();
            const raw = attribute[2] ?? attribute[3] ?? attribute[4];
            const value = decodeEntities(raw ?? '');
            if (!attributes.has(key)) attributes.set(key, value);
            const start = from + attribute.index;
            spans.push({ name: key, rawName: attribute[1], value, rawValue: raw ?? null, start, end: start + attribute[0].length });
        }
        const tag = { name, attributes, spans, index: open, end: Math.min(end + 1, length) };
        tags.push(tag);
        at = tag.end;
        if (name === 'plaintext') {
            texts.push({ tag, text: source.slice(at), index: at });
            break;
        }
        if (RAW_TEXT.has(name)) {
            const close = new RegExp(`</${name}(?=[\\s/>]|$)`, 'gi');
            close.lastIndex = at;
            const found = close.exec(source);
            const stop = found ? found.index : length;
            texts.push({ tag, text: source.slice(at, stop), index: at });
            at = stop;
        }
    }
    return { tags, texts, comments };
};

export const lineAt = (source, index) => {
    let line = 1;
    for (let at = source.indexOf('\n'); at >= 0 && at < index; at = source.indexOf('\n', at + 1)) line++;
    return line;
};

/** A reference the page would load from its own folder (or site root): it has no scheme and no host. */
export const isLocalReference = (value) => {
    // Browsers strip leading and trailing ASCII whitespace and control characters from URLs.
    // eslint-disable-next-line no-control-regex
    const url = value.replace(/^[\u0000-\u0020]+|[\u0000-\u0020]+$/g, '');
    if (!url || url.startsWith('#')) return false;
    if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(url)) return false;
    return !/^[/\\]{2}/.test(url);
};

const SRCSET_SPACE = /[\t\n\f\r ]/;

/**
 * The candidates of a srcset, as browsers split it: an address runs to the
 * next space, so a data: URL with commas in it is one address. Each candidate
 * has its address, its descriptor and the offsets of the address.
 */
export const parseSrcset = (value) => {
    const candidates = [];
    const length = value.length;
    let at = 0;
    while (at < length) {
        while (at < length && (value[at] === ',' || SRCSET_SPACE.test(value[at]))) at++;
        if (at >= length) break;
        const start = at;
        while (at < length && !SRCSET_SPACE.test(value[at])) at++;
        let url = value.slice(start, at);
        let descriptor = '';
        if (url.endsWith(',')) {
            url = url.replace(/,+$/, '');
        } else {
            const from = at;
            let depth = 0;
            while (at < length && (value[at] !== ',' || depth > 0)) {
                if (value[at] === '(') depth++;
                else if (value[at] === ')' && depth > 0) depth--;
                at++;
            }
            descriptor = value.slice(from, at).trim();
        }
        if (url) candidates.push({ url, descriptor, start, end: start + url.length });
    }
    return candidates;
};

const srcsetHasLocal = (value) => parseSrcset(value).some(({ url }) => isLocalReference(url));

// ─────────────────────────────────────────────────────────────────────────────
// Inline scripts. A light tokenizer, not a parser: it knows comments, string
// and template literals and (by the usual guess) regular expressions, so that
// a search of the code skips what is only text, such as a string that shows
// how to write an import or a template.
// ─────────────────────────────────────────────────────────────────────────────

/** What can come right before a `/` that starts a regular expression rather than a division. */
const REGEX_AFTER = /(?:^|[(,=:[!&|?{};+\-*%<>~^]|\b(?:return|typeof|instanceof|case|do|else|in|of|new|delete|void|throw|yield|await))$/;

/**
 * The script with its comments and the text of its literals blanked (lines
 * and offsets stay), and `strings`: the text of each string literal, or of a
 * template literal up to its first `${`, by the offset of its opening quote.
 * `regions` lists what was blanked, in order: `{ from, to, kind }` with kind
 * 'comment', 'string', 'template' or 'regex'.
 */
export const maskScript = (text) => {
    const out = text.split('');
    const strings = new Map();
    const regions = [];
    const length = text.length;
    const blank = (from, to, kind) => {
        for (let k = from; k < to; k++) if (out[k] !== '\n') out[k] = ' ';
        if (to > from) regions.push({ from, to, kind });
    };
    // Template text from `from` to its closing backtick, or to its next `${`.
    const templateText = (from) => {
        let k = from;
        while (k < length && text[k] !== '`' && !(text[k] === '$' && text[k + 1] === '{')) k += text[k] === '\\' ? 2 : 1;
        k = Math.min(k, length);
        blank(from, k, 'template');
        const value = text.slice(from, k);
        if (k >= length) return { at: length, value, open: false };
        return text[k] === '`' ? { at: k + 1, value, open: false } : { at: k + 2, value, open: true };
    };
    const templates = []; // the brace depth at which each open `${` closes
    let depth = 0;
    let before = ''; // the last characters of code, spaces collapsed, for the regular expression guess
    const remember = (char) => {
        before = `${before}${/\s/.test(char) ? ' ' : char}`.replace(/ {2}$/, ' ').slice(-16);
    };

    let at = 0;
    while (at < length) {
        const char = text[at];
        const next = text[at + 1];
        if (char === '/' && (next === '/' || next === '*')) {
            const end = next === '/' ? text.indexOf('\n', at) : text.indexOf('*/', at + 2);
            const stop = end < 0 ? length : next === '/' ? end : end + 2;
            blank(at, stop, 'comment');
            at = stop;
            remember(' ');
        } else if (char === '"' || char === "'") {
            let k = at + 1;
            while (k < length && text[k] !== char && text[k] !== '\n') k += text[k] === '\\' ? 2 : 1;
            k = Math.min(k, length);
            strings.set(at, text.slice(at + 1, k));
            blank(at + 1, k, 'string');
            at = k + 1;
            remember('x');
        } else if (char === '`' || (char === '}' && templates.length > 0 && templates.at(-1) === depth)) {
            if (char === '}') templates.pop();
            const part = templateText(at + 1);
            if (char === '`') strings.set(at, part.value);
            if (part.open) templates.push(depth);
            at = part.at;
            remember(part.open ? '{' : 'x');
        } else if (char === '/' && REGEX_AFTER.test(before.trimEnd())) {
            let k = at + 1;
            let inClass = false;
            while (k < length && text[k] !== '\n' && (inClass || text[k] !== '/')) {
                if (text[k] === '\\') k++;
                else if (text[k] === '[') inClass = true;
                else if (text[k] === ']') inClass = false;
                k++;
            }
            k = Math.min(k, length);
            blank(at + 1, k, 'regex');
            at = k + 1;
            remember('x');
        } else {
            if (char === '{') depth++;
            else if (char === '}') depth--;
            remember(char);
            at++;
        }
    }
    return { code: out.join(''), strings, regions };
};

const SCRIPT_TYPES = new Set(['', 'module', 'text/javascript', 'application/javascript', 'text/ecmascript', 'application/ecmascript', 'text/jsx', 'text/babel']);
/** import … from, export … from and import(), up to the quote of what they load. */
export const MODULE_LOAD = /(?<![\w$.])(?:import\b\s*(?:[\w$*{}\s,]+?\bfrom\s*)?|export\b\s*[\w$*{}\s,]*?\bfrom\s*|import\s*\(\s*)(?=["'`])/g;
/** A module from the project's own folders, not a package name or a URL. */
export const RELATIVE_SPECIFIER = /^(?:\.{1,2}\/|\/(?!\/))/;
/** fetch( with an address written in place, up to its quote. */
const FETCH = /(?<![\w$.])(?:(?:window|globalThis|self)\s*\.\s*)?fetch\s*\(\s*(?=["'`])/g;
// eslint-disable-next-line no-control-regex
const INSECURE = /^[\u0000-\u0020]*http:/i;
const CSS_IMPORT = /@import\s+(?:url\(\s*)?["']?([^"')\s;]+)/gi;
const CSS_URL = /url\(\s*["']?([^"')]+?)["']?\s*\)/gi;
const ASSET_ATTRIBUTES = {
    img: [['src', 'an image'], ['srcset', 'an image']],
    source: [['src', 'a media file'], ['srcset', 'an image']],
    video: [['src', 'a video'], ['poster', 'an image']],
    audio: [['src', 'an audio file']],
    track: [['src', 'a captions file']],
    input: [['src', 'an image']]
};
const TEMPLATE_MARKER = /%PUBLIC_URL%|<%[=-]/g;

export const blankCssComments = (text) => text.replace(/\/\*[\s\S]*?(?:\*\/|$)/g, (comment) => comment.replace(/[^\n]/g, ' '));
/** A form or button that submits to an address, which a bubble blocks (form-action 'none'). */
const sendsSomewhere = (action) => typeof action === 'string' && action.trim() !== '' && !/^\s*(?:#|javascript:)/i.test(action);

/**
 * What the page needs or does that a bubble cannot give it, from its text,
 * without running it. Light checks: they can miss a case, never block one
 * that works, except for code that would be missing.
 *
 * - `code`: scripts, stylesheets and module imports from the page's folder. An error: the page would not work.
 * - `assets`: images, media, icons and style images from its folder. A warning: they will be missing.
 * - `blocked`: features the bu-ble sandbox blocks. A warning.
 * - `template`: where a build step's placeholder is, or null.
 *
 * The frame ignores <base> (base-uri 'none'), so a relative address is local whatever <base> says.
 */
export const findReferences = (source, scan = scanMarkup(source)) => {
    const code = [];
    const assets = [];
    const blocked = [];

    for (const tag of scan.tags) {
        const { name, attributes, index } = tag;
        const style = attributes.get('style');
        if (style && [...style.matchAll(CSS_URL)].some((found) => isLocalReference(found[1]))) {
            assets.push({ kind: 'a style image or font', index });
        }
        if (sendsSomewhere(attributes.get('formaction'))) blocked.push({ kind: 'a form that sends to an address', index });

        if (name === 'base') {
            blocked.push({ kind: 'a <base> tag', index });
        } else if (name === 'script' && attributes.has('src')) {
            const src = attributes.get('src');
            if (isLocalReference(src)) code.push({ kind: 'a script', index, unbuilt: UNBUILT_ENTRY.test(src) });
            else if (INSECURE.test(src)) blocked.push({ kind: 'a script from an http:// address', index });
        } else if (name === 'link') {
            const href = attributes.get('href') ?? '';
            const rel = (attributes.get('rel') ?? '').toLowerCase().split(/\s+/);
            const as = (attributes.get('as') ?? '').toLowerCase();
            const kind = rel.includes('stylesheet') || (rel.includes('preload') && as === 'style') ? 'a stylesheet'
                : rel.includes('modulepreload') || (rel.includes('preload') && as === 'script') ? 'a script' : null;
            if (kind && isLocalReference(href)) {
                code.push({ kind, index, unbuilt: false });
            } else if (kind && INSECURE.test(href)) {
                blocked.push({ kind: `${kind} from an http:// address`, index });
            } else if (!kind && isLocalReference(href) && rel.some((word) => ['icon', 'apple-touch-icon', 'manifest', 'preload', 'mask-icon'].includes(word))) {
                assets.push({ kind: rel.includes('manifest') ? 'an app manifest' : 'an icon', index });
            }
        } else if (name === 'iframe' || name === 'frame') {
            if ((attributes.get('src') ?? '').trim()) blocked.push({ kind: 'a frame', index });
        } else if (name === 'object' || name === 'embed' || name === 'applet') {
            blocked.push({ kind: 'an embedded object', index });
        } else if (name === 'form') {
            if (sendsSomewhere(attributes.get('action'))) blocked.push({ kind: 'a form that sends to an address', index });
        } else if (Object.hasOwn(ASSET_ATTRIBUTES, name)) {
            for (const [key, kind] of ASSET_ATTRIBUTES[name]) {
                const value = attributes.get(key);
                if (typeof value === 'string' && (key === 'srcset' ? srcsetHasLocal(value) : isLocalReference(value))) {
                    assets.push({ kind, index });
                    break;
                }
            }
        }
    }

    // Script text, and the code in it once strings and comments are blanked (null: not JavaScript).
    const scripts = [];
    for (const { tag, text, index } of scan.texts) {
        if (tag.name === 'script') {
            const type = (tag.attributes.get('type') ?? '').trim().toLowerCase();
            const runs = !tag.attributes.has('src') && SCRIPT_TYPES.has(type);
            const masked = runs ? maskScript(text) : null;
            scripts.push({ start: index, end: index + text.length, code: masked?.code ?? null });
            if (!masked) continue;
            for (const found of masked.code.matchAll(MODULE_LOAD)) {
                const specifier = masked.strings.get(found.index + found[0].length);
                if (specifier !== undefined && RELATIVE_SPECIFIER.test(specifier)) {
                    code.push({ kind: 'a module import', index: index + found.index, unbuilt: false });
                }
            }
            for (const found of masked.code.matchAll(FETCH)) {
                const address = masked.strings.get(found.index + found[0].length) ?? '';
                if (INSECURE.test(address)) blocked.push({ kind: 'a request to an http:// address', index: index + found.index });
                else if (isLocalReference(address)) blocked.push({ kind: 'a request to a relative address', index: index + found.index });
            }
        } else if (tag.name === 'style') {
            const css = blankCssComments(text);
            const imports = [];
            for (const found of css.matchAll(CSS_IMPORT)) {
                imports.push(found.index);
                if (isLocalReference(found[1])) code.push({ kind: 'a style import', index: index + found.index, unbuilt: false });
                else if (INSECURE.test(found[1])) blocked.push({ kind: 'a style import from an http:// address', index: index + found.index });
            }
            for (const found of css.matchAll(CSS_URL)) {
                const inImport = imports.some((at) => found.index > at && found.index - at < 16);
                if (!inImport && isLocalReference(found[1])) assets.push({ kind: 'a style image or font', index: index + found.index });
            }
        }
    }

    // A build placeholder in the markup or a style, or in script code; not in a script's strings or comments.
    let template = null;
    for (const found of source.matchAll(TEMPLATE_MARKER)) {
        const script = scripts.find(({ start, end }) => found.index >= start && found.index < end);
        if (!script || (script.code !== null && script.code.startsWith(found[0], found.index - script.start))) {
            template = found.index;
            break;
        }
    }

    const byIndex = (a, b) => a.index - b.index;
    return { code: code.sort(byIndex), assets: assets.sort(byIndex), blocked: blocked.sort(byIndex), template };
};

// The pieces a page may use, as the web app's own hint finds Mail (mail-hint.ts). The CLI shares none.
const PIECE_USE = /<buble-(?:mail|chat)(?=[\s/>])|\bdata-buble-tool\s*=|\bbuble\s*\??\.\s*mail\s*\??\.\s*send\b/i;

/**
 * Everything the CLI learns from the page's text, without running it: the
 * title it gives itself, whether it can run on its own, and warnings.
 */
export const inspectPage = (source) => {
    const scan = scanMarkup(source);
    const warnings = [];
    const references = findReferences(source, scan);

    if (references.template !== null) {
        return {
            error: new CliError('unbuilt_template', `This looks like an app template that a build step fills in (line ${lineAt(source, references.template)}). ` +
                'Build the app into one self-contained HTML file, then share that file.')
        };
    }
    if (references.code.length > 0) {
        const [first] = references.code;
        const line = lineAt(source, first.index);
        const count = references.code.length;
        const message = first.unbuilt
            ? `This is the entry page of an app that has not been built: it loads its code from a separate file (line ${line}). ` +
                'Build the app first, then turn the built page into one self-contained HTML file with bu-ble bundle, and share that file.'
            : `The page loads ${count === 1 ? 'another file' : `${count} other files`} from its project (first: ${first.kind} on line ${line}). ` +
                `bu-ble shares one self-contained HTML file, so ${count === 1 ? 'that file' : 'those files'} would be missing. ` +
                'Run bu-ble bundle on the page to put its files inside one new HTML file, or put the scripts and styles inside the page yourself, then try again.';
        return { error: new CliError('multi_file', message) };
    }
    if (references.assets.length > 0) {
        const [first] = references.assets;
        const count = references.assets.length;
        warnings.push({
            code: 'local_files',
            message: `The page refers to ${count === 1 ? 'a file' : `${count} files`} next to it (first: ${first.kind} on line ${lineAt(source, first.index)}). ` +
                `Only the page is shared, so ${count === 1 ? 'it' : 'they'} will be missing. Use data: URLs or full https:// links instead.`
        });
    }
    if (references.blocked.length > 0) {
        const [first] = references.blocked;
        const count = references.blocked.length;
        warnings.push({
            code: 'sandbox_blocked',
            message: `Parts of the page may not work in bu-ble (first: ${first.kind} on line ${lineAt(source, first.index)}${count > 1 ? `; ${count} in all` : ''}). ` +
                'A bubble runs the page in a locked-down frame that blocks frames, embedded objects, forms that send to an address, ' +
                '<base> tags, and http:// scripts, styles and requests. Requests to relative paths do not reach your server either. ' +
                "Use full https:// addresses, and handle forms in the page's own script."
        });
    }
    if (PIECE_USE.test(source)) {
        warnings.push({
            code: 'pieces_not_included',
            message: 'The page uses bu-ble pieces (Mail, Chat or a tool), but the CLI shares the page without them. ' +
                'Add them in bu-ble after it opens, with Edit → Components.'
        });
    }

    let derived = null;
    let from = 'none';
    const titleText = scan.texts.find(({ tag }) => tag.name === 'title');
    if (titleText) {
        derived = titleFromText(titleText.text);
        if (derived) from = 'title';
    }
    if (!derived) {
        const heading = scan.tags.find((tag) => tag.name === 'h1');
        if (heading) {
            const close = /<\/h1\s*>/gi;
            close.lastIndex = heading.end;
            const found = close.exec(source);
            const inner = source.slice(heading.end, found ? found.index : Math.min(source.length, heading.end + 400));
            derived = titleFromText(inner.replace(/<[^>]*>/g, ' '));
            if (derived) from = 'heading';
        }
    }
    return { title: derived?.title ?? FALLBACK_TITLE, titleFrom: from, shortened: derived?.shortened ?? false, warnings };
};

// ─────────────────────────────────────────────────────────────────────────────
// Reading the file.
// ─────────────────────────────────────────────────────────────────────────────

const tooLarge = (bytes) =>
    new CliError('too_large', `The page is ${formatSize(bytes)}. bu-ble shares one HTML file of up to ${formatSize(MAX_SOURCE_BYTES)}.`);

const unsupportedFile = (file) => {
    const base = path.basename(file).toLowerCase();
    const extension = path.extname(base);
    if (base === 'package.json') {
        return new CliError('unsupported_file', "That is a project's package.json. Build the project into one self-contained .html file and share that file.");
    }
    if (extension === '.json') {
        return new CliError('unsupported_file', 'The CLI shares .html pages. To open a bu-ble package, use Paste a page in bu-ble and choose the file there.');
    }
    if (SCRIPT_EXTENSIONS.has(extension)) {
        return new CliError('unsupported_file', 'The CLI shares .html pages only. For React code, use Paste a page in bu-ble, ' +
            'or build the app into one self-contained .html file.');
    }
    if (COMPONENT_EXTENSIONS.has(extension)) {
        return new CliError('unsupported_file', 'That is a component file from an app project. Build the app into one self-contained .html file and share that file.');
    }
    return new CliError('unsupported_file', 'The CLI shares one .html or .htm file. Name a file with one of those endings.');
};

const fileError = (error) => {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') {
        return new CliError('file_not_found', 'Cannot find that file. Check the name and try again.');
    }
    if (error?.code === 'EISDIR') return folderError();
    return new CliError('file_unreadable', 'Cannot read that file. Check that it exists and that you can open it.');
};

const folderError = () =>
    new CliError('not_a_file', 'That is a folder. bu-ble shares one self-contained HTML file: name the file, not its folder.');

/** Read at most `limit` bytes, from a handle that is checked to be a regular file. */
const readBounded = async (file, limit) => {
    let handle;
    try {
        handle = await open(file, 'r');
        const info = await handle.stat();
        if (info.isDirectory()) throw folderError();
        if (!info.isFile()) throw new CliError('not_a_file', 'That is not a regular file. Name one .html or .htm file.');
        const buffer = Buffer.alloc(limit);
        let total = 0;
        while (total < limit) {
            const { bytesRead } = await handle.read(buffer, total, limit - total, null);
            if (bytesRead === 0) break;
            total += bytesRead;
        }
        return buffer.subarray(0, total);
    } catch (error) {
        throw error instanceof CliError ? error : fileError(error);
    } finally {
        await handle?.close();
    }
};

/** The page as text, and its size in UTF-8 bytes (without a byte order mark). */
export const readPage = async (file) => {
    let info;
    try {
        info = await stat(file);
    } catch (error) {
        throw fileError(error);
    }
    if (info.isDirectory()) throw folderError();
    if (!info.isFile()) throw new CliError('not_a_file', 'That is not a regular file. Name one .html or .htm file.');
    if (!HTML_EXTENSIONS.has(path.extname(file).toLowerCase())) throw unsupportedFile(file);
    // Three more bytes for a byte order mark, one more to notice a file that grew.
    if (info.size > MAX_SOURCE_BYTES + 3) throw tooLarge(info.size);
    const buffer = await readBounded(file, MAX_SOURCE_BYTES + 4);
    if ((buffer[0] === 0xff && buffer[1] === 0xfe) || (buffer[0] === 0xfe && buffer[1] === 0xff)) {
        throw new CliError('not_utf8', 'The file is saved as UTF-16. Save it as UTF-8 and try again.');
    }
    let source;
    try {
        // Strips a UTF-8 byte order mark, as the web app's reader does.
        source = new TextDecoder('utf-8', { fatal: true }).decode(buffer);
    } catch {
        throw new CliError('not_utf8', 'The file is not valid UTF-8 text. Save it as UTF-8 and try again.');
    }
    const bytes = Buffer.byteLength(source, 'utf8');
    if (bytes > MAX_SOURCE_BYTES) throw tooLarge(Math.max(bytes, info.size));
    if (BINARY.test(source)) throw new CliError('binary', 'The file contains binary data. Choose a text file saved as UTF-8.');
    if (!source.trim()) throw new CliError('empty', 'The file is empty. Add the page and try again.');
    return { source, bytes };
};

// ─────────────────────────────────────────────────────────────────────────────
// The single-page package defined in docs/cli-share-v1.md.
// ─────────────────────────────────────────────────────────────────────────────

const PACKAGE_KEYS = ['format', 'version', 'title', 'lang', 'source', 'pieces'];

export const buildPackage = (title, source) => ({ format: 'bu-ble', version: 1, title, lang: 'html', source, pieces: [] });

/** True for exactly the package shape the CLI may send. A last check before anything leaves the process. */
export const isSharePackage = (value) => {
    if (!value || typeof value !== 'object' || Array.isArray(value) || Object.getPrototypeOf(value) !== Object.prototype) return false;
    const keys = Object.keys(value);
    return keys.length === PACKAGE_KEYS.length && PACKAGE_KEYS.every((key) => keys.includes(key)) &&
        value.format === 'bu-ble' && value.version === 1 && titleProblem(value.title) === null && value.lang === 'html' &&
        typeof value.source === 'string' && value.source.trim() !== '' && value.source.isWellFormed() &&
        Buffer.byteLength(value.source, 'utf8') <= MAX_SOURCE_BYTES &&
        Array.isArray(value.pieces) && value.pieces.length === 0;
};

/** Read, check and package one page. `title` is the --title value, if any. */
export const preparePage = async (file, { title } = {}) => {
    if (title !== undefined) {
        const problem = titleProblem(title);
        if (problem) throw new CliError('bad_title', problem);
    }
    const { source, bytes } = await readPage(file);
    const report = inspectPage(source);
    if (report.error) throw report.error;
    const warnings = [...report.warnings];
    if (title === undefined) {
        if (report.titleFrom === 'none') {
            warnings.push({
                code: 'title_missing',
                message: `The page has no <title> or <h1>, so it will be called “${FALLBACK_TITLE}”. Add a <title> or pass --title.`
            });
        } else if (report.shortened) {
            warnings.push({
                code: 'title_shortened',
                message: `The page's title is longer than ${TITLE_MAX_LENGTH} characters, so it was shortened. Pass --title to choose one.`
            });
        }
    }
    const pkg = buildPackage(title ?? report.title, source);
    if (!isSharePackage(pkg)) throw new CliError('internal', 'Could not build a valid bu-ble package from this page.');
    return { pkg, bytes, warnings };
};
