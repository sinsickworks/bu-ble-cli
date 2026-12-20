import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, test } from 'node:test';

import { CliError } from '../lib/errors.mjs';
import {
    buildPackage, decodeEntities, FALLBACK_TITLE, findReferences, inspectPage, isLocalReference, isSharePackage,
    maskScript, MAX_SOURCE_BYTES, normalizeTitle, parseSrcset, preparePage, readPage, scanMarkup, titleProblem
} from '../lib/input.mjs';
import { EXAMPLE, page, tempDir, writePage } from './helpers.mjs';

/** Expect preparePage to fail with `code`, and never mention the folder or the file name. */
const rejects = async (file, code, { title, includes, namesFile = false } = {}) => {
    let caught;
    try {
        await preparePage(file, { title });
    } catch (error) {
        caught = error;
    }
    assert.ok(caught instanceof CliError, `expected a CliError ${code}, got ${caught}`);
    assert.equal(caught.code, code);
    assert.ok(!caught.message.includes(path.dirname(file)), 'the message must not contain a local path');
    if (!namesFile) assert.ok(!caught.message.includes(path.basename(file)), 'the message must not contain the file name');
    if (includes) assert.match(caught.message, includes);
    return caught;
};

describe('the example page', () => {
    test('is ready to share as it is', async () => {
        const { pkg, bytes, warnings } = await preparePage(EXAMPLE);
        assert.deepEqual(Object.keys(pkg), ['format', 'version', 'title', 'lang', 'source', 'pieces']);
        assert.equal(pkg.format, 'bu-ble');
        assert.equal(pkg.version, 1);
        assert.equal(pkg.title, 'Question board');
        assert.equal(pkg.lang, 'html');
        assert.deepEqual(pkg.pieces, []);
        assert.equal(pkg.source, await readFile(EXAMPLE, 'utf8'));
        assert.equal(bytes, Buffer.byteLength(pkg.source));
        assert.deepEqual(warnings, []);
        assert.ok(isSharePackage(pkg));
    });
});

describe('titles', () => {
    test('normalizeTitle matches the web app', () => {
        assert.equal(normalizeTitle('  a \t b  '), 'a b');
        assert.equal(normalizeTitle('\u0001'), null);
        assert.equal(normalizeTitle('x'.repeat(50)), 'x'.repeat(40));
    });

    test('an explicit title is used exactly, or refused with a reason', () => {
        assert.equal(titleProblem('My page'), null);
        assert.equal(titleProblem('😀'.repeat(40)), null);
        assert.equal(titleProblem('함께 읽기'), null);
        assert.match(titleProblem(''), /empty/);
        assert.match(titleProblem('   '), /empty/);
        assert.match(titleProblem('a\nb'), /one line/);
        assert.match(titleProblem('a\u202eb'), /text-direction/);
        assert.match(titleProblem('a\u2028b'), /one line/);
        assert.match(titleProblem('x'.repeat(41)), /41 characters/);
        assert.match(titleProblem('😀'.repeat(41)), /41 characters/);
        assert.match(titleProblem(' a'), /spaces/);
        assert.match(titleProblem('a '), /spaces/);
        assert.match(titleProblem('a  b'), /single spaces/);
        assert.match(titleProblem('a\u00a0b'), /single spaces/);
        assert.match(titleProblem('a\ud800'), /plain text/);
        assert.match(titleProblem(undefined), /plain text/);
    });

    test('a bad --title fails before the file is read', async (t) => {
        const dir = await tempDir(t);
        await rejects(path.join(dir, 'missing.html'), 'bad_title', { title: 'x'.repeat(41) });
    });

    test('a good --title replaces the page title', async (t) => {
        const dir = await tempDir(t);
        const file = await writePage(dir, 'page.html', page('<p>hi</p>', 'Inside'));
        const { pkg, warnings } = await preparePage(file, { title: 'Chosen name' });
        assert.equal(pkg.title, 'Chosen name');
        assert.deepEqual(warnings, []);
    });

    test('the page title is decoded and put on one line', () => {
        assert.equal(inspectPage(page('<p>x</p>', '  Tom &amp; Jerry\n   Show ')).title, 'Tom & Jerry Show');
        assert.equal(inspectPage(page('<p>x</p>', 'Left\u202eRight&#1;Next')).title, 'LeftRight Next');
        assert.equal(inspectPage(page('<p>x</p>', 'A&nbsp;&nbsp;B')).title, 'A B');
    });

    test('a long page title is shortened to 40 characters with a warning', async (t) => {
        const long = 'A very long title that goes on and on for quite a while';
        const report = inspectPage(page('<p>x</p>', long));
        assert.equal(Array.from(report.title).length, 40);
        assert.ok(report.title.endsWith('\u2026'));
        assert.equal(titleProblem(report.title), null);
        const dir = await tempDir(t);
        const { warnings } = await preparePage(await writePage(dir, 'long.html', page('<p>x</p>', long)));
        assert.deepEqual(warnings.map((warning) => warning.code), ['title_shortened']);
    });

    test('without a title, the first heading names the page', () => {
        const report = inspectPage('<main><h1 class="x">Hello <em>bright</em>\n world</h1></main>');
        assert.equal(report.title, 'Hello bright world');
        assert.equal(report.titleFrom, 'heading');
        assert.equal(inspectPage('<title> </title><h1>From heading</h1>').title, 'From heading');
    });

    test('a page that names itself nowhere is an untitled page, with a warning', async (t) => {
        const dir = await tempDir(t);
        const { pkg, warnings } = await preparePage(await writePage(dir, 'plain.html', '<p>Just text</p>'));
        assert.equal(pkg.title, FALLBACK_TITLE);
        assert.deepEqual(warnings.map((warning) => warning.code), ['title_missing']);
    });

    test('the file name never becomes the title', async (t) => {
        const dir = await tempDir(t);
        const { pkg } = await preparePage(await writePage(dir, 'secret-client-draft.html', '<p>x</p>'));
        assert.equal(pkg.title, FALLBACK_TITLE);
    });
});

describe('reading the file', () => {
    test('a UTF-8 byte order mark is not part of the page', async (t) => {
        const dir = await tempDir(t);
        const file = path.join(dir, 'bom.html');
        await writeFile(file, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(page('<p>é</p>'))]));
        const { source, bytes } = await readPage(file);
        assert.ok(!source.startsWith('\ufeff'));
        assert.equal(bytes, Buffer.byteLength(page('<p>é</p>')));
    });

    test('UTF-16 and invalid UTF-8 are refused', async (t) => {
        const dir = await tempDir(t);
        const utf16 = path.join(dir, 'wide.html');
        await writeFile(utf16, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('<p>x</p>', 'utf16le')]));
        await rejects(utf16, 'not_utf8', { includes: /UTF-16/ });
        const broken = path.join(dir, 'broken.html');
        await writeFile(broken, Buffer.from([0x3c, 0x70, 0x3e, 0xc3, 0x28, 0x3c]));
        await rejects(broken, 'not_utf8', { includes: /not valid UTF-8/ });
    });

    test('binary data and empty pages are refused', async (t) => {
        const dir = await tempDir(t);
        await rejects(await writePage(dir, 'nul.html', 'a\u0000b'), 'binary');
        await rejects(await writePage(dir, 'esc.html', 'a\u001bb'), 'binary');
        await rejects(await writePage(dir, 'empty.html', ''), 'empty');
        await rejects(await writePage(dir, 'blank.html', ' \n\t\r\n '), 'empty');
    });

    test('the budget is 256 KB of UTF-8, counted in bytes', async (t) => {
        const dir = await tempDir(t);
        const exact = await writePage(dir, 'exact.html', `<p>${'x'.repeat(MAX_SOURCE_BYTES - 7)}</p>`);
        assert.equal((await readPage(exact)).bytes, MAX_SOURCE_BYTES);
        const withBom = path.join(dir, 'bom-exact.html');
        await writeFile(withBom, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), await readFile(exact)]));
        assert.equal((await readPage(withBom)).bytes, MAX_SOURCE_BYTES);
        await rejects(await writePage(dir, 'over.html', `<p>${'x'.repeat(MAX_SOURCE_BYTES - 6)}</p>`), 'too_large');
        // 87,382 Hangul syllables are 262,146 bytes: under the limit in characters, over it in bytes.
        await rejects(await writePage(dir, 'wide.html', '가'.repeat(87_382)), 'too_large', { includes: /256 KB/ });
        await rejects(await writePage(dir, 'big.html', 'x'.repeat(300_000)), 'too_large', { includes: /293 KB/ });
    });

    test('only one named .html or .htm file is accepted', async (t) => {
        const dir = await tempDir(t);
        await mkdir(path.join(dir, 'dist'));
        await rejects(path.join(dir, 'dist'), 'not_a_file', { includes: /folder/ });
        await rejects(path.join(dir, 'missing.html'), 'file_not_found');
        await rejects(await writePage(dir, 'App.tsx', 'export default () => null'), 'unsupported_file', { includes: /React/ });
        await rejects(await writePage(dir, 'main.js', 'console.log(1)'), 'unsupported_file', { includes: /React/ });
        await rejects(await writePage(dir, 'bubble.json', '{}'), 'unsupported_file', { includes: /Paste a page/ });
        await rejects(await writePage(dir, 'package.json', '{}'), 'unsupported_file', { includes: /package\.json/, namesFile: true });
        await rejects(await writePage(dir, 'Card.vue', '<template></template>'), 'unsupported_file', { includes: /component file/ });
        await rejects(await writePage(dir, 'notes.txt', 'hi'), 'unsupported_file', { includes: /\.html or \.htm/ });
        assert.equal((await preparePage(await writePage(dir, 'UPPER.HTML', page('<p>x</p>')))).pkg.lang, 'html');
        assert.equal((await preparePage(await writePage(dir, 'old.htm', page('<p>x</p>')))).pkg.lang, 'html');
    });
});

describe('multi-file apps', () => {
    const multi = async (t, body, includes) => {
        const dir = await tempDir(t);
        return rejects(await writePage(dir, 'index.html', body), 'multi_file', { includes });
    };

    test('a local script, stylesheet or preload is an error with its line', async (t) => {
        await multi(t, page('<script src="app.js"></script>'), /a script on line 8/);
        await multi(t, page('<link rel="stylesheet" href="./style.css">'), /a stylesheet on line 8/);
        await multi(t, page('<link rel="modulepreload" href="/assets/index-abc.js">'), /a script/);
        await multi(t, page('<link rel=preload as=style href=css/site.css>'), /a stylesheet/);
        await multi(t, page('<SCRIPT SRC=\'lib/x.js\'></SCRIPT>'), /a script/);
    });

    test('module imports and style imports from the folder are errors', async (t) => {
        await multi(t, page('<script type="module">\nimport { start } from "./start.js";\nstart();\n</script>'), /a module import on line 9/);
        await multi(t, page('<script>import("../chunk.js")</script>'), /a module import/);
        await multi(t, page('<style>@import "theme.css";</style>'), /a style import/);
        await multi(t, page('<style>@import url(/fonts.css);</style>'), /a style import/);
    });

    test('several references are counted', async (t) => {
        await multi(t, page('<link rel="stylesheet" href="a.css">\n<script src="b.js"></script>'), /2 other files .*first: a stylesheet/);
    });

    test('the error points to bu-ble bundle', async (t) => {
        await multi(t, page('<link rel="stylesheet" href="a.css">'), /Run bu-ble bundle on the page/);
        await multi(t, page('<script type="module" src="/src/main.jsx"></script>'), /Build the app first, then .* with bu-ble bundle/);
    });

    test("an unbuilt app's entry page says to build it", async (t) => {
        const vite = '<!doctype html>\n<html>\n<head><title>Vite App</title></head>\n<body>\n<div id="root"></div>\n' +
            '<script type="module" src="/src/main.tsx"></script>\n</body>\n</html>\n';
        await multi(t, vite, /has not been built.*line 6/);
    });

    test('a build template is an error', async (t) => {
        const dir = await tempDir(t);
        await rejects(await writePage(dir, 'index.html', page('<link rel="icon" href="%PUBLIC_URL%/favicon.ico">')), 'unbuilt_template', { includes: /line 8/ });
        await rejects(await writePage(dir, 'tpl.html', page('<title><%= htmlWebpackPlugin.options.title %></title>')), 'unbuilt_template');
    });

    test('remote, inline and inert references are fine', () => {
        const fine = [
            '<script src="https://cdn.example.com/x.js"></script>',
            '<script src="//cdn.example.com/x.js"></script>',
            '<script src="data:text/javascript,1"></script>',
            '<link rel="stylesheet" href="https://fonts.example.com/css">',
            '<!-- <script src="old.js"></script> -->',
            '<script>const tag = \'<script src="x.js"><\\/script>\';</script>',
            '<textarea><script src="x.js"></script></textarea>',
            '<a href="other.html">Next</a>',
            '<script type="module">import React from "https://esm.sh/react";</script>',
            '<script type="application/json">{"import": "./x.js"}</script>',
            '<img alt="x>y" src="https://x.example/a.png">',
            '<main>How to use imports</main><script>const sample = "import \'./sample.js\'"</script>',
            '<script>// import { a } from "./a.js"\n/* import("./b.js") */ const help = `import x from "./c.js"`;</script>',
            '<script>const row = "<li><%= name %></li>"; const tip = `Use %PUBLIC_URL% in templates`;</script>',
            '<script type="text/template"><li><%= name %></li></script>',
            '<script type="module">import React from "react"; import("https://esm.sh/x");</script>',
            '<style>/* @import "old.css"; url(bg.png) */ body { color: red }</style>',
            '<iframe title="empty"></iframe><form id="ask"></form><form action="#top"></form>',
            '<script>fetch("https://api.example/items"); fetch(url); api.fetch("/not-global");</script>'
        ];
        for (const body of fine) {
            const { code, assets, blocked, template } = findReferences(body);
            assert.deepEqual({ code, assets, blocked, template }, { code: [], assets: [], blocked: [], template: null }, body);
        }
    });

    test('<base> changes nothing: bu-ble ignores it, so relative files are still missing', async (t) => {
        await multi(t, page('<base href="https://example.org/app/"><script src="./app.js"></script>'), /a script on line 8/);
        const { code, assets, blocked } = findReferences('<base href="https://example.com/"><img src="a.png">');
        assert.deepEqual(code, []);
        assert.deepEqual(assets.map((item) => item.kind), ['an image']);
        assert.deepEqual(blocked.map((item) => item.kind), ['a <base> tag']);
    });

    test('scripts are read as code: strings and comments never count, real imports do', async (t) => {
        // A regular expression with a quote, and a template literal with code in it, do not hide what follows.
        await multi(t, page('<script>const plain = text.replace(/"/g, "");\nimport("./after-regex.js");</script>'), /a module import on line 9/);
        await multi(t, page('<script>const u = `${base}/x`, v = `a ${ { a: 1 }.a } b`;\nimport("./after-template.js");</script>'), /a module import on line 9/);
        await multi(t, page('<script type="module">export * from "./lib.js";</script>'), /a module import/);
        await multi(t, page('<script type="module">import "./side-effect.js";</script>'), /a module import/);
    });

    test('a template marker counts in markup or script code, not in a string', async (t) => {
        const dir = await tempDir(t);
        await rejects(await writePage(dir, 'ejs.html', page('<script>\nvar data = <%= JSON.stringify(data) %>;\n</script>')), 'unbuilt_template', { includes: /line 9/ });
        const report = inspectPage(page('<ul id="list"></ul><script>list.innerHTML = items.map((name) => `<li><%= ${name} %></li>`).join("");</script>'));
        assert.equal(report.error, undefined);
    });

    test('maskScript blanks comments and literal text, and keeps every offset', () => {
        const source = 'a = "x//y"; // note\nb = `t${c + \'q\'}u`; /* m */ d = /[/"]/g;';
        const { code, strings } = maskScript(source);
        assert.equal(code.length, source.length);
        assert.equal(code.indexOf('\n'), source.indexOf('\n'));
        assert.equal(code, 'a = "    ";        \nb = ` ${c + \' \'} `;         d = /    /g;');
        assert.equal(strings.get(source.indexOf('"x')), 'x//y');
        assert.equal(strings.get(source.indexOf('`')), 't');
        assert.equal(strings.get(source.indexOf("'q")), 'q');
    });

    test('what a bubble blocks is a warning, counted, never an error', async (t) => {
        const kinds = (body) => findReferences(body).blocked.map((item) => item.kind);
        assert.deepEqual(kinds('<script src="http://cdn.example/x.js"></script><link rel="stylesheet" href="HTTP://cdn.example/x.css">' +
            '<style>@import url(http://cdn.example/y.css);</style>'),
        ['a script from an http:// address', 'a stylesheet from an http:// address', 'a style import from an http:// address']);
        assert.deepEqual(kinds('<iframe src="https://video.example/embed/1"></iframe><object data="x.swf"></object><embed src="a.pdf">'),
            ['a frame', 'an embedded object', 'an embedded object']);
        assert.deepEqual(kinds('<form action="https://forms.example/submit"></form><button formaction="/go">Go</button><form action="javascript:void 0"></form>'),
            ['a form that sends to an address', 'a form that sends to an address']);
        assert.deepEqual(kinds('<script>fetch("/api/items"); window.fetch(`./data/${id}.json`); fetch("http://insecure.example/x");</script>'),
            ['a request to a relative address', 'a request to a relative address', 'a request to an http:// address']);

        const dir = await tempDir(t);
        const file = await writePage(dir, 'blocked.html', page('<p>x</p>\n<iframe src="https://video.example/embed/1"></iframe>\n<script>fetch("/api/items")</script>'));
        const { warnings } = await preparePage(file);
        assert.deepEqual(warnings.map((warning) => warning.code), ['sandbox_blocked']);
        assert.match(warnings[0].message, /first: a frame on line 9; 2 in all/);
        assert.match(warnings[0].message, /https:\/\//);
    });

    test('local images, icons and style files are a warning', async (t) => {
        const dir = await tempDir(t);
        const file = await writePage(dir, 'pics.html', page('<img src="logo.png" alt="">\n<link rel="icon" href="favicon.ico">\n<style>body { background: url(bg.png) }</style>'));
        const { warnings } = await preparePage(file);
        assert.deepEqual(warnings.map((warning) => warning.code), ['local_files']);
        assert.match(warnings[0].message, /3 files .*first: an image on line 8/);
        assert.ok(!warnings[0].message.includes('logo.png'));
        const srcset = findReferences('<img srcset="https://x.example/a.png 1x, b.png 2x">');
        assert.equal(srcset.assets.length, 1);
        assert.equal(findReferences('<img src="data:image/png;base64,AAAA">').assets.length, 0);
        assert.equal(findReferences('<style>a { background: url("data:image/svg+xml,%3Csvg%3E") }</style>').assets.length, 0);
        // In a style attribute too.
        assert.deepEqual(inspectPage('<main style="background-image: url(./photo.jpg)">My page</main>').warnings.map((warning) => warning.code), ['local_files']);
        assert.equal(findReferences('<main style="background: url(https://x.example/a.png)">x</main>').assets.length, 0);
    });

    test('bu-ble pieces in the page are a warning: the CLI shares no pieces', async (t) => {
        const dir = await tempDir(t);
        const { warnings, pkg } = await preparePage(await writePage(dir, 'mail.html', page('<buble-mail></buble-mail>')));
        assert.deepEqual(warnings.map((warning) => warning.code), ['pieces_not_included']);
        assert.deepEqual(pkg.pieces, []);
        // The same uses of Mail that the web app's own hint finds.
        for (const body of ['<script>buble.mail.send({ subject: "Hi" })</script>', '<script>window.buble?.mail?.send()</script>', '<buble-chat></buble-chat>']) {
            assert.deepEqual(inspectPage(body).warnings.map((warning) => warning.code), ['pieces_not_included'], body);
        }
        assert.deepEqual(inspectPage('<buble-mailbox></buble-mailbox>').warnings, []);
    });
});

describe('the markup scanner', () => {
    test('reads attributes in every quoting style and decodes them', () => {
        const { tags } = scanMarkup('<img a="1 > 2" b=\'x\' c=plain d e="&amp;&#65;">');
        const attributes = tags[0].attributes;
        assert.equal(attributes.get('a'), '1 > 2');
        assert.equal(attributes.get('b'), 'x');
        assert.equal(attributes.get('c'), 'plain');
        assert.equal(attributes.get('d'), '');
        assert.equal(attributes.get('e'), '&A');
    });

    test('skips comments, doctype and raw text', () => {
        const { tags, texts } = scanMarkup('<!doctype html><!-- <img src=a> --><style>p > <b> {}</style><p>');
        assert.deepEqual(tags.map((tag) => tag.name), ['style', 'p']);
        assert.equal(texts[0].text, 'p > <b> {}');
    });

    test('decodes common character references', () => {
        assert.equal(decodeEntities('&lt;&#x1F600;&#0;&#xD800;&unknown;&amp'), '<😀\ufffd\ufffd&unknown;&');
    });

    test('keeps each attribute as written, with its offsets, and the ranges of comments', () => {
        const source = '<!-- a --><img SRC=x.png alt="a &amp; b" data-x=\'1\' hidden><!doctype html>';
        const { tags, comments } = scanMarkup(source);
        const spans = tags[0].spans.map(({ name, rawName, value, rawValue, start, end }) => ({ name, rawName, value, rawValue, text: source.slice(start, end) }));
        assert.deepEqual(spans, [
            { name: 'src', rawName: 'SRC', value: 'x.png', rawValue: 'x.png', text: 'SRC=x.png' },
            { name: 'alt', rawName: 'alt', value: 'a & b', rawValue: 'a &amp; b', text: 'alt="a &amp; b"' },
            { name: 'data-x', rawName: 'data-x', value: '1', rawValue: '1', text: "data-x='1'" },
            { name: 'hidden', rawName: 'hidden', value: '', rawValue: null, text: 'hidden' }
        ]);
        assert.deepEqual(comments.map(({ start, end }) => source.slice(start, end)), ['<!-- a -->', '<!doctype html>']);
    });

    test('maskScript lists what it blanked, by kind', () => {
        const source = 'a = "s"; // c\nb = `t${x}u` + /r/;';
        const kinds = maskScript(source).regions.map(({ from, to, kind }) => [kind, source.slice(from, to)]);
        assert.deepEqual(kinds, [['string', 's'], ['comment', '// c'], ['template', 't'], ['template', 'u'], ['regex', 'r']]);
    });

    test('reads a srcset as browsers do: a data: URL with commas is one address', () => {
        const png = 'data:image/png;base64,iVBORw0KGgo=';
        assert.deepEqual(parseSrcset(` a.png 1x,b.png  2x , ${png} 3x, c.png,, d.png (max-width: 1px) 100w`).map(({ url, descriptor }) => [url, descriptor]),
            [['a.png', '1x'], ['b.png', '2x'], [png, '3x'], ['c.png', ''], ['d.png', '(max-width: 1px) 100w']]);
        // Before, a data: URL in a srcset was taken for files next to the page.
        assert.equal(findReferences(`<img srcset="${png} 1x, https://x.example/b.png 2x">`).assets.length, 0);
        assert.equal(findReferences(`<img srcset="${png} 1x, b.png 2x">`).assets.length, 1);
    });

    test('knows a local reference', () => {
        for (const value of ['a.js', './a.js', '../a.js', '/a.js', ' a.js ', '%PUBLIC_URL%/a', 'a:b/../c']) {
            assert.equal(isLocalReference(value), !value.startsWith('a:'), value);
        }
        for (const value of ['https://x/a.js', 'HTTP://x', '//x/a.js', '\\\\x\\a', 'data:,', 'blob:x', '#top', '', '  ']) {
            assert.equal(isLocalReference(value), false, value);
        }
    });
});

describe('the package', () => {
    test('has exactly the share contract fields', () => {
        const pkg = buildPackage('Fine', '<p>x</p>');
        assert.ok(isSharePackage(pkg));
        assert.equal(isSharePackage({ ...pkg, files: {} }), false);
        assert.equal(isSharePackage({ ...pkg, pieces: [{ id: 'mail', version: 1 }] }), false);
        assert.equal(isSharePackage({ ...pkg, lang: 'tsx' }), false);
        assert.equal(isSharePackage({ ...pkg, title: ' Fine' }), false);
        assert.equal(isSharePackage({ ...pkg, source: ' ' }), false);
        assert.equal(isSharePackage({ ...pkg, source: 'x'.repeat(MAX_SOURCE_BYTES + 1) }), false);
        assert.equal(isSharePackage({ ...pkg, version: '1' }), false);
        assert.equal(isSharePackage(Object.assign(Object.create(null), pkg)), false);
        const { pieces, ...missing } = pkg;
        assert.ok(Array.isArray(pieces));
        assert.equal(isSharePackage(missing), false);
    });
});
