import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, readFile, realpath, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import vm from 'node:vm';

import { bundlePage, MAX_LINKED_FILES } from '../lib/bundle.mjs';
import { CliError } from '../lib/errors.mjs';
import { MAX_SOURCE_BYTES, preparePage, scanMarkup } from '../lib/input.mjs';
import { CLI_ROOT, NO_NETWORK, page, runCli, tempDir } from './helpers.mjs';

const offline = ['--import', pathToFileURL(NO_NETWORK).href];
const FS_TRACE = path.join(CLI_ROOT, 'test', 'fs-trace.mjs');
const EXAMPLE_PAGE = path.join(CLI_ROOT, 'examples', 'multi-file', 'index.html');

// Small but real file signatures.
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
const GIF = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
const WOFF2 = Buffer.concat([Buffer.from('wOF2'), Buffer.alloc(44)]);
const SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8"><circle cx="4" cy="4" r="3"/></svg>\n';

/** Write files (name → text or bytes) under a new folder; returns the folder, by its real path. */
const project = async (t, files) => {
    // The real path: a temporary folder can be reached through a link or a short name.
    const dir = await realpath(await tempDir(t));
    for (const [name, content] of Object.entries(files)) {
        const file = path.join(dir, ...name.split('/'));
        await mkdir(path.dirname(file), { recursive: true });
        await writeFile(file, content);
    }
    return dir;
};

const base64 = (content) => Buffer.from(content).toString('base64');

/** Expect bundlePage to fail with `code`, without a local path or a linked file's name in the message. */
const refuses = async (entry, code, { includes, names = [] } = {}) => {
    let caught;
    try {
        await bundlePage(entry);
    } catch (error) {
        caught = error;
    }
    assert.ok(caught instanceof CliError, `expected a CliError ${code}, got ${caught?.stack ?? caught}`);
    assert.equal(caught.code, code, caught.message);
    assert.ok(!caught.message.includes(path.dirname(entry)), 'no local path');
    for (const name of names) assert.ok(!caught.message.includes(name), `the message must not name ${name}`);
    if (includes) assert.match(caught.message, includes);
    return caught;
};

/** stdout must be exactly one JSON line. */
const oneJson = (stdout) => {
    const lines = stdout.trimEnd().split('\n');
    assert.equal(lines.length, 1, `exactly one line on stdout, got: ${stdout}`);
    return JSON.parse(lines[0]);
};

/** The text of every inline script of a page, in order. */
const inlineScripts = (source) => scanMarkup(source).texts.filter(({ tag }) => tag.name === 'script').map(({ text }) => text);

describe('bu-ble bundle: a small static site', () => {
    const site = {
        'index.html': page([
            '<img src="img/logo.png" srcset="img/logo.png 1x, img/logo@2x.png 2x" alt="">',
            '<div class="dots" style="background: url(\'img/dot.gif\')"></div>',
            '<p id="out">waiting</p>',
            '<style>.local { background-image: url(./img/logo.png); }</style>',
            '<script>window.order = ["inline"];</script>'
        ].join('\n'), 'Static site').replace('</head>',
            '<link rel="icon" href="img/icon.svg?v=2" type="image/svg+xml">\n<link rel="stylesheet" href="css/site.css" media="screen">\n' +
            '<link rel="preload" href="fonts/text.woff2" as="font" crossorigin>\n<script src="js/app.js?v=3" defer></script>\n</head>'),
        'css/site.css': '@font-face { font-family: Text; src: url("../fonts/text.woff2?v=2#iefix") format("woff2"); }\n' +
            'body { background: url(../img/dot.gif) repeat; }\n/*# sourceMappingURL=site.css.map */\n',
        'js/app.js': 'window.order.push("deferred");\ndocument.getElementById("out").textContent = "ready";\n//# sourceMappingURL=app.js.map\n',
        'img/logo.png': PNG,
        'img/logo@2x.png': PNG,
        'img/dot.gif': GIF,
        'img/icon.svg': SVG,
        'fonts/text.woff2': WOFF2
    };

    test('becomes one page that passes check, with every file inside it', async (t) => {
        const dir = await project(t, site);
        const { source, bytes, inlined, warnings } = await bundlePage(path.join(dir, 'index.html'));
        assert.deepEqual(inlined, { scripts: 1, styles: 1, images: 4, fonts: 1 });
        assert.deepEqual(warnings, []);
        assert.equal(bytes, Buffer.byteLength(source));
        for (const name of ['css/site.css', 'js/app.js', 'img/', 'fonts/', 'sourceMappingURL', 'rel="preload"', 'rel="stylesheet"']) {
            assert.ok(!source.includes(name), `no ${name} in the new page`);
        }
        assert.match(source, /<style media="screen">@font-face/);
        assert.ok(source.includes(`url("data:font/woff2;base64,${base64(WOFF2)}#iefix")`), 'the font, its quotes and its fragment');
        assert.ok(source.includes(`url(data:image/gif;base64,${base64(GIF)}) repeat`));
        assert.ok(source.includes(`href="data:image/svg+xml;base64,${base64(SVG)}"`), 'the icon, without its query');
        const png = `data:image/png;base64,${base64(PNG)}`;
        assert.ok(source.includes(`src="${png}" srcset="${png} 1x, ${png} 2x"`));
        assert.ok(source.includes(`style="background: url('data:image/gif;base64,${base64(GIF)}')"`));
        assert.ok(source.includes(`.local { background-image: url(${png}); }`));

        // The deferred script runs after the page is read: it moves to the end of the body, without defer.
        const scripts = inlineScripts(source);
        assert.deepEqual(scripts.map((text) => text.trim().split('\n')[0]), ['window.order = ["inline"];', 'window.order.push("deferred");']);
        assert.ok(source.indexOf('window.order.push') > source.indexOf('id="out"'));
        assert.match(source, /<script>window\.order\.push[\s\S]*?<\/script>\n?<\/body>/);
        assert.ok(!/<script[^>]*defer/.test(source));

        // The new page is exactly what the CLI shares.
        const out = path.join(dir, 'out.html');
        await writeFile(out, source);
        const { pkg, warnings: checked } = await preparePage(out);
        assert.equal(pkg.source, source);
        assert.equal(pkg.title, 'Static site');
        assert.deepEqual(checked, []);
    });

    test('the included example bundles without warnings, and its own folder stays as it is', async () => {
        const before = await readFile(EXAMPLE_PAGE, 'utf8');
        const { source, inlined, warnings } = await bundlePage(EXAMPLE_PAGE);
        assert.deepEqual(inlined, { scripts: 1, styles: 1, images: 2, fonts: 0 });
        assert.deepEqual(warnings, []);
        assert.match(source, /<title>Palette picker<\/title>/);
        assert.equal(await readFile(EXAMPLE_PAGE, 'utf8'), before);
    });

    test('an image is inlined as the type its contents show, as browsers read it', async (t) => {
        const dir = await project(t, { 'index.html': page('<link rel="icon" href="favicon.ico">\n<img src="photo.jpg" alt="">'), 'favicon.ico': PNG, 'photo.jpg': GIF });
        const { source, inlined } = await bundlePage(path.join(dir, 'index.html'));
        assert.equal(inlined.images, 2);
        assert.ok(source.includes(`href="data:image/png;base64,${base64(PNG)}"`));
        assert.ok(source.includes(`src="data:image/gif;base64,${base64(GIF)}"`));
    });

    test('what it does not inline stays as it was, with the usual warnings', async (t) => {
        const dir = await project(t, {
            'index.html': page('<video src="clip.mp4" poster="poster.gif"></video>\n<img src="missing.png" alt="">\n' +
                '<img src="https://cdn.example/remote.png" alt="">\n<a href="other.html">Next</a>'),
            'poster.gif': GIF,
            'clip.mp4': 'not read'
        });
        const { source, inlined, warnings } = await bundlePage(path.join(dir, 'index.html'));
        assert.deepEqual(inlined, { scripts: 0, styles: 0, images: 1, fonts: 0 });
        assert.ok(source.includes('src="clip.mp4"') && source.includes('src="missing.png"') && source.includes('https://cdn.example/remote.png'));
        assert.ok(source.includes('href="other.html"'));
        assert.deepEqual(warnings.map((warning) => warning.code), ['local_files']);
    });

    test('a remote file with an integrity hash stays as it is; an empty hash checks nothing', async (t) => {
        const remote = '<script src="https://cdn.example/lib.js" integrity="sha384-abc" crossorigin="anonymous"></script>\n' +
            '<link rel="stylesheet" href="https://cdn.example/a.css" integrity="sha256-abc" crossorigin>';
        const dir = await project(t, { 'index.html': page(`${remote}\n<script src="app.js" integrity=""></script>`), 'app.js': 'window.x = 1;\n' });
        const { source, inlined } = await bundlePage(path.join(dir, 'index.html'));
        assert.ok(source.includes(remote), 'remote links are left alone');
        assert.ok(source.includes('<script>window.x = 1;\n</script>'));
        assert.equal(inlined.scripts, 1);
    });

    test('a classic async script runs once the page is read; a module keeps async', async (t) => {
        const dir = await project(t, {
            'index.html': page('<p id="late">late</p>\n<script type="module" src="m.js"></script>').replace('</head>',
                '<script async src="early.js"></script>\n<script type="module" async src="m2.js"></script>\n<script async defer src="both.js"></script>\n</head>'),
            'early.js': 'document.getElementById("late").textContent = "found";\n',
            'm.js': 'export const m = 1;\n',
            'm2.js': 'export const m2 = 2;\n',
            'both.js': 'window.both = 1;\n'
        });
        const { source } = await bundlePage(path.join(dir, 'index.html'));
        // Inside the page a classic script ignores async and would run at once, before the rest of the page: it moves to the end of the body.
        assert.ok(source.indexOf('getElementById("late")') > source.indexOf('id="late"'));
        assert.match(source, /<script>document\.getElementById[\s\S]*?<\/script>\n<script>window\.both = 1;\n<\/script><\/body>/);
        assert.ok(!/<script async|<script[^>]* defer/.test(source));
        // An inline module keeps async, and its place.
        assert.match(source, /<script type="module" async>export const m2 = 2;\n<\/script>\s*<\/head>/);
    });

    test('a page that links nothing is copied, with a warning', async (t) => {
        const original = page('<p>Hello</p>\n<script src="https://cdn.example/lib.js"></script>');
        const dir = await project(t, { 'index.html': original });
        const { source, inlined, warnings } = await bundlePage(path.join(dir, 'index.html'));
        assert.equal(source, original);
        assert.deepEqual(inlined, { scripts: 0, styles: 0, images: 0, fonts: 0 });
        assert.deepEqual(warnings.map((warning) => warning.code), ['nothing_inlined']);
    });
});

describe('bu-ble bundle: a Vite build', () => {
    const viteIndex = '<!doctype html>\n<html lang="en">\n  <head>\n    <meta charset="UTF-8" />\n' +
        '    <link rel="icon" type="image/svg+xml" href="/vite.svg" />\n    <title>Vite app</title>\n' +
        '    <script type="module" crossorigin src="/assets/index-Ab1_c-D.js"></script>\n' +
        '    <link rel="modulepreload" crossorigin href="/assets/index-Ab1_c-D.js">\n' +
        '    <link rel="stylesheet" crossorigin href="/assets/index-Xy9z.css">\n  </head>\n  <body>\n    <div id="root"></div>\n  </body>\n</html>\n';
    const viteCode = 'var e=`/assets/logo-Q1w2.svg`,t="/vite.svg",n=\'/assets/later-K9.png\';' +
        'const d=document.createElement(`div`);d.innerHTML=`<script><\\/script>`;' +
        'const s="</script><!-- note -->",r=/<\\/script>/,c=`${e}`;console.log(import.meta.env);export{e as logo};\n';
    const viteFiles = {
        'dist/index.html': viteIndex,
        'dist/vite.svg': SVG,
        'dist/assets/index-Ab1_c-D.js': viteCode,
        'dist/assets/index-Xy9z.css': '@font-face{font-family:Inter;src:url(/assets/inter-Lm.woff2)format("woff2")}.hero{background:url(./bg-P0.png)}\n',
        'dist/assets/logo-Q1w2.svg': SVG,
        'dist/assets/inter-Lm.woff2': WOFF2,
        'dist/assets/bg-P0.png': PNG
    };

    test('keeps the module script and crossorigin, and inlines root-relative assets, also in the code', async (t) => {
        const dir = await project(t, viteFiles);
        const { source, inlined, warnings } = await bundlePage(path.join(dir, 'dist', 'index.html'));
        assert.deepEqual(inlined, { scripts: 1, styles: 1, images: 3, fonts: 1 });
        assert.match(source, /<script type="module" crossorigin>var e=`data:image\/svg\+xml;base64,/);
        assert.ok(!source.includes('modulepreload'), 'the preload of the module itself goes');
        assert.ok(!source.includes('/assets/index-'), 'no address of a linked file');
        assert.ok(source.includes(`t="data:image/svg+xml;base64,${base64(SVG)}"`), 'a public file named in the code');
        assert.ok(source.includes("n='/assets/later-K9.png'"), 'a path to no file stays as it is');
        assert.ok(source.includes(`url(data:font/woff2;base64,${base64(WOFF2)})format("woff2")`));
        assert.ok(source.includes(`url(data:image/png;base64,${base64(PNG)})`), 'relative to the stylesheet');
        assert.match(source, /<style>@font-face/);
        // A </script> or <!-- in the code's strings would end the element or confuse the parser: written as \x3c.
        assert.ok(source.includes('const s="\\x3c/script>\\x3c!-- note -->",r=/<\\/script>/'));
        assert.equal(source.match(/<\/script/gi).length, 1, 'only the real end tag');
        assert.deepEqual(warnings.map((warning) => warning.code), ['runtime_files']);
        assert.match(warnings[0].message, /an image path in the script on line 7 that was not inlined/);
    });

    test('a script that loads files while it runs is a warning', async (t) => {
        const dir = await project(t, {
            'index.html': page('<script type="module" src="app.js"></script>'),
            'app.js': 'const w = new Worker(new URL("./worker.js", import.meta.url));\n'
        });
        const { warnings } = await bundlePage(path.join(dir, 'index.html'));
        assert.deepEqual(warnings.map((warning) => warning.code), ['runtime_files']);
        assert.match(warnings[0].message, /first: a worker in the script on line 8; 2 in all/);
    });

    test("a build with base './': addresses relative to the script are inlined from the script's folder", async (t) => {
        const dir = await project(t, {
            'dist/index.html': page('<script type="module" crossorigin src="./assets/index-1.js"></script>'),
            'dist/assets/index-1.js': 'const l=new URL(`logo-X.svg`,import.meta.url).href,i=new URL("../icon.svg", import.meta.url),' +
                "d=new URL('data.json',import.meta.url);function s(e){return new URL(e,import.meta.url)}\n",
            'dist/assets/logo-X.svg': SVG,
            'dist/icon.svg': SVG
        });
        const { source, inlined, warnings } = await bundlePage(path.join(dir, 'dist', 'index.html'));
        const svg = `data:image/svg+xml;base64,${base64(SVG)}`;
        assert.ok(source.includes(`new URL(\`${svg}\`,import.meta.url).href,i=new URL("${svg}", import.meta.url)`));
        assert.deepEqual(inlined, { scripts: 1, styles: 0, images: 2, fonts: 0 });
        assert.deepEqual(warnings.map((warning) => warning.code), ['runtime_files']);
        assert.match(warnings[0].message, /first: a file that the script on line 8 loads with import\.meta\.url\)/);
        // A data: URL is absolute, so new URL() gives it back as it is.
        assert.equal(new URL(svg, 'https://sandbox.example/page').href, svg);
    });

    test('the preload helper of a Vite build that has no chunks is no warning', async (t) => {
        const dir = await project(t, {
            'index.html': page('<script type="module" src="app.js"></script>'),
            'app.js': 'function s(e){return import.meta.resolve?new URL(import.meta.resolve(e)):new URL(e,import.meta.url)}console.log(s);\n'
        });
        assert.deepEqual((await bundlePage(path.join(dir, 'index.html'))).warnings, []);
    });

    test('escaped sequences mean the same in strings, templates, regular expressions and comments', async (t) => {
        const code = 'globalThis.result = ["</script>", \'<!--\', `</SCRIPT ${1}`, "\\<!-- odd", "\\\\<!-- even", ' +
            '/<!--x/.test("a<!--x"), /\\<!--/.test("<!--"), /[<]!--/.test("<!--"), /\\<\\/script>/.test("</script>")]; // </script> <!--\n/* </script> */\n';
        const dir = await project(t, { 'index.html': page('<script src="app.js"></script>'), 'app.js': code });
        const { source } = await bundlePage(path.join(dir, 'index.html'));
        const [inlined] = inlineScripts(source);
        assert.ok(!/<\/script|<!--/i.test(inlined), inlined);
        const run = (text) => {
            const context = vm.createContext({});
            vm.runInContext(text, context);
            return JSON.stringify(context.result);
        };
        assert.equal(run(inlined), run(code));
    });

    test('untagged templates keep their value; a tagged template, which reads its text as written, is refused', async (t) => {
        const code = 'const f = (s) => s, ok = true;\nglobalThis.result = [`</script>`, f(`<!--`), (`</SCRIPT>`), ok ? `</script>` : 0, [`<!--`], ' +
            'String.raw`${`</script>`}`, (() => { return `</script>` })(), typeof `</script>`, `${1}</script>`, `a${`b${`</script>`}`}`, ' +
            'String.raw`no end tag here`, 1 / `2`, [...`<!--`]];\n';
        const dir = await project(t, { 'index.html': page('<script src="app.js"></script>'), 'app.js': code });
        const [inlined] = inlineScripts((await bundlePage(path.join(dir, 'index.html'))).source);
        assert.ok(!/<\/script|<!--/i.test(inlined), inlined);
        const run = (text) => {
            const context = vm.createContext({});
            vm.runInContext(text, context);
            return JSON.stringify(context.result);
        };
        assert.equal(run(inlined), run(code));

        for (const tagged of ['String.raw`</script>`', 'html`<p><!-- note --></p>`', 'tag`a${1}</script>`', '`${String.raw`</script>`}`', 'a.b`</script>`',
            'tag(1)`</script>`', 'tag\n`</script>`', 'list[0]`<!--`']) {
            const project1 = await project(t, { 'index.html': page('<script src="app.js"></script>'), 'app.js': `const tag = String.raw, html = tag, a = { b: tag }, list = [tag];\nglobalThis.x = ${tagged};\n` });
            await refuses(path.join(project1, 'index.html'), 'unsafe_inline', { includes: /has “(?:<\/script|<!--)” in a tagged template, such as String\.raw`…`.*for example <\$\{""\}\/script>/ });
        }
    });

    test('only an exact root-relative image or font path in a string is taken for an address', async (t) => {
        const dir = await project(t, {
            'index.html': page('<script type="module" src="app.js"></script>'),
            'app.js': 'const a = "/logo.svg", b = "logo.svg", c = "/logo.svg?x", d = `/logo.svg${1}`, e = "/../logo.svg", f = "/.hidden/logo.svg";\n',
            'logo.svg': SVG
        });
        const { source } = await bundlePage(path.join(dir, 'index.html'));
        const [inlined] = inlineScripts(source);
        assert.equal(inlined, `const a = "data:image/svg+xml;base64,${base64(SVG)}", b = "logo.svg", c = "/logo.svg?x", d = \`/logo.svg\${1}\`, ` +
            'e = "/../logo.svg", f = "/.hidden/logo.svg";\n');
    });
});

describe('bu-ble bundle: what it refuses', () => {
    const entry = async (t, html, files = {}) => path.join(await project(t, { 'index.html': html, ...files }), 'index.html');

    test('source code that needs a build: JSX, TypeScript, style languages, templates', async (t) => {
        const vite = '<!doctype html>\n<html>\n<head><title>Vite App</title></head>\n<body>\n<div id="root"></div>\n' +
            '<script type="module" src="/src/main.tsx"></script>\n</body>\n</html>\n';
        await refuses(await entry(t, vite), 'unbuilt_app', { includes: /script on line 6 is source code.*does not build or compile/, names: ['main.tsx'] });
        await refuses(await entry(t, page('<script type="text/babel" src="app.js"></script>'), { 'app.js': 'const a = <b />;' }), 'unbuilt_app');
        await refuses(await entry(t, page('<script src="App.jsx"></script>')), 'unbuilt_app');
        await refuses(await entry(t, page('<link rel="stylesheet" href="site.scss">')), 'unbuilt_app');
        await refuses(await entry(t, page('<link rel="icon" href="%PUBLIC_URL%/favicon.ico">')), 'unbuilt_template');
    });

    test('an app split into chunks', async (t) => {
        await refuses(await entry(t, page('<script type="module" src="index.js"></script>'), {
            'index.js': 'import{a as r}from"./vendor-Ab.js";r();', 'vendor-Ab.js': 'export const a=()=>1;'
        }), 'chunk_import', { includes: /script on line 8 imports another script file/, names: ['vendor-Ab'] });
        await refuses(await entry(t, page('<script type="module" src="index.js"></script>'), {
            'index.js': 'document.onclick=()=>import("./Lazy-x1.js");'
        }), 'chunk_import');
        await refuses(await entry(t, page('<script type="module" src="index.js"></script>\n<link rel="modulepreload" href="vendor.js">'), {
            'index.js': 'console.log(1)', 'vendor.js': 'export {}'
        }), 'chunk_import', { includes: /module preload on line 9/ });
        await refuses(await entry(t, page('<script type="module">import { start } from "./start.js"; start();</script>')), 'chunk_import');
    });

    test('a linked script or stylesheet that is not there', async (t) => {
        await refuses(await entry(t, page('<script type="module" crossorigin src="/sub/assets/index.js"></script>')), 'missing_file', {
            includes: /Cannot find the script on line 8 in the page's folder\. An address that starts with \/.*base/
        });
        await refuses(await entry(t, page('<link rel="stylesheet" href="css/site.css">')), 'missing_file', { includes: /stylesheet on line 8.*build has finished/ });
    });

    test('anything outside the page folder, also by an escaped ../ or a link', async (t) => {
        const outer = await project(t, { 'shared/app.js': 'window.secret = 1;', 'shared/logo.png': PNG, 'shared/site.css': 'p{}' });
        const dir = await project(t, { 'assets/style.css': '.x { background: url(../../logo.png) }' });
        const write = async (html) => {
            const file = path.join(dir, `page-${Math.random().toString(36).slice(2)}.html`);
            await writeFile(file, html);
            return file;
        };
        const names = ['shared', 'app.js', 'logo.png'];
        await refuses(await write(page(`<script src="${path.relative(dir, path.join(outer, 'shared', 'app.js')).replaceAll(path.sep, '/')}"></script>`)), 'outside_folder', { names });
        await refuses(await write(page('<script src="/../app.js"></script>')), 'outside_folder');
        await refuses(await write(page('<script src="%2e%2e/app.js"></script>')), 'outside_folder');
        await refuses(await write(page('<link rel="stylesheet" href="assets/style.css">')), 'outside_folder', { includes: /An image in the stylesheet on line 8/ });
        await refuses(await write(page('<img src="../logo.png" alt="">')), 'outside_folder');

        // A folder link (a junction on Windows) inside the page's folder that leads out of it.
        await symlink(path.join(outer, 'shared'), path.join(dir, 'linked'), 'junction');
        await refuses(await write(page('<script src="linked/app.js"></script>')), 'outside_folder', { includes: /through a link/, names });
        await refuses(await write(page('<link rel="stylesheet" href="linked/site.css">')), 'outside_folder');
        await refuses(await write(page('<img src="linked/logo.png" alt="">')), 'outside_folder');
    });

    test('a file link, and a page that is itself a link', async (t) => {
        const outer = await project(t, { 'app.js': 'window.secret = 1;', 'page.html': page('<p>elsewhere</p>') });
        const dir = await project(t, { 'index.html': page('<script src="app.js"></script>') });
        try {
            await symlink(path.join(outer, 'app.js'), path.join(dir, 'app.js'), 'file');
            await symlink(path.join(outer, 'page.html'), path.join(dir, 'linked.html'), 'file');
        } catch (error) {
            if (error?.code === 'EPERM') return t.skip('this account cannot make file links');
            throw error;
        }
        await refuses(path.join(dir, 'index.html'), 'outside_folder', { includes: /through a link/ });
        await refuses(path.join(dir, 'linked.html'), 'refused_file', { includes: /link to a page somewhere else/ });
    });

    test('a pipe named like a script is refused without waiting on it', async (t) => {
        if (process.platform === 'win32') return t.skip('no named pipes in a folder on Windows');
        const dir = await project(t, { 'index.html': page('<script src="app.js"></script>') });
        const made = spawnSync('mkfifo', [path.join(dir, 'app.js')]);
        if (made.status !== 0) return t.skip('mkfifo is not available');
        await refuses(path.join(dir, 'index.html'), 'refused_file', { includes: /not a regular file/ });
    });

    test('hidden, reserved or oddly written names, and files that are not what they say', async (t) => {
        const cases = [
            [page('<script src=".secret/app.js"></script>'), /hidden/],
            [page('<script src=".env.js"></script>'), /hidden/],
            [page('<script src="assets/%2Fapp.js"></script>'), /folder separator/],
            [page('<img src="logo.png%3Ahidden.png" alt="">'), /characters/],
            [page('<script src="..\\app.js"></script>'), /characters/],
            [page('<script src="CON.js"></script>'), /device/],
            [page('<img src="nul.png" alt="">'), /device/],
            [page('<script src="app.js."></script>'), /ends with a dot/],
            [page('<script src="assets/"></script>'), /names a folder/],
            [page('<script src="app.php"></script>'), /must be a \.js/],
            [page('<link rel="stylesheet" href="theme.txt">'), /must be a \.css/],
            [page('<script src="%E0%A4%A.js"></script>'), /%-escape/],
            [page('<img src="fake.png" alt="">'), /its contents are not an image/],
            [page('<link rel="stylesheet" href="a.css">'), /contents are not a font/],
            [page('<img src="fake.svg" alt="">'), /not an SVG image/]
        ];
        for (const [html, includes] of cases) {
            await refuses(await entry(t, html, {
                'fake.png': 'API_KEY=12345', 'fake.svg': 'not svg', '.env.js': 'x', 'app.php': '<?php ?>', 'theme.txt': 'p{}',
                'a.css': '@font-face { font-family: F; src: url(f.woff2) }', 'f.woff2': PNG
            }),
                'refused_file', { includes, names: ['API_KEY'] });
        }
    });

    test('what a page inside one file would do differently', async (t) => {
        const cases = [
            [page('<base href="https://example.org/"><script src="app.js"></script>'), /<base> tag/],
            [page('<meta http-equiv="Content-Security-Policy" content="script-src \'self\'"><script src="app.js"></script>'), /Content-Security-Policy \(line 8\)/],
            [page('<script nomodule src="app.js"></script>'), /old browsers/],
            [page('<script type="text/x-template" src="app.js"></script>'), /not JavaScript/],
            [page('<script src="app.js" onload="go()"></script>'), /onload/],
            [page('<link rel="stylesheet" href="a.css" media="print" onload="this.media=\'all\'">'), /onload/],
            [page('<link rel="preload" href="a.css" as="style" onload="this.rel=\'stylesheet\'">'), /onload/],
            [page('<link rel="alternate stylesheet" href="a.css" title="Dark">'), /alternate/],
            [page('<link rel="stylesheet" href="imports.css">'), /@import/],
            [page('<style>@import "a.css";</style>'), /@import/],
            [page('<script type="module" src="app.js"></script>\n<script type="module" src="./app.js"></script>'), /already links/],
            [page('<script type="module">1</script>\n<script src="app.js" defer></script>'), /after a module script/]
        ];
        for (const [html, includes] of cases) {
            await refuses(await entry(t, html, { 'app.js': 'window.x = 1;', 'a.css': 'p{}', 'imports.css': '@import url(a.css);' }), 'unsupported_feature', { includes });
        }
    });

    test('code that cannot go inside a page safely', async (t) => {
        await refuses(await entry(t, page('<script src="app.js"></script>'), { 'app.js': 'const a = 1, script = 2;\nconsole.log(a</script>/1);\n' }),
            'unsafe_inline', { includes: /“<\/script” in its code, outside any string or comment/ });
        await refuses(await entry(t, page('<script src="app.js"></script>'), { 'app.js': 'x = 1 <!-- an old comment\n' }), 'unsafe_inline', { includes: /“<!--”/ });
        await refuses(await entry(t, page('<link rel="stylesheet" href="a.css">'), { 'a.css': '/* </style> */ p { color: red }' }), 'unsafe_inline', { includes: /even from comments/ });
        await refuses(await entry(t, page('<script src="app.js"></script>'), { 'app.js': 'const bell = "\u0007";' }), 'binary');
        await refuses(await entry(t, page('<link rel="stylesheet" href="a.css">'), { 'a.css': Buffer.from([0x70, 0x7b, 0xc3, 0x28, 0x7d]) }), 'not_utf8');
    });

    test('the 256 KB budget, per file and for the new page, and at most 100 files', async (t) => {
        const big = Buffer.concat([PNG.subarray(0, 8), Buffer.alloc(150 * 1024, 7)]);
        const huge = Buffer.concat([PNG.subarray(0, 8), Buffer.alloc(MAX_SOURCE_BYTES + 1, 7)]);
        // Two files that do not fit together: it stops at the second, before making its copy.
        const tooBig = await refuses(await entry(t, page('<img src="big.png" alt="">\n<img src="big2.png" alt="">'), { 'big.png': big, 'big2.png': big }), 'too_large');
        assert.match(tooBig.message, /^The new page would be over 256 KB\. bu-ble shares one HTML file of up to 256 KB, and the files put inside it pass that with the image on line 9\. Use fewer or smaller images/);
        assert.doesNotMatch(tooBig.message, /copy/);
        // The page's own text counts too: the exact size is checked at the end.
        const mid = Buffer.concat([PNG.subarray(0, 8), Buffer.alloc(60 * 1024, 7)]);
        const final = await refuses(await entry(t, page(`<p>${'x'.repeat(200 * 1024)}</p>\n<img src="mid.png" alt="">`), { 'mid.png': mid }), 'too_large');
        assert.match(final.message, /^The new page would be 280\.[0-9] KB\. bu-ble shares one HTML file of up to 256 KB\. Its largest part is the image on line 9 \(60 KB\)/);
        await refuses(await entry(t, page('<img src="huge.png" alt="">'), { 'huge.png': huge }), 'too_large', { includes: /The image on line 8 is 256 KB/ });

        const many = {};
        const images = [];
        for (let k = 0; k <= MAX_LINKED_FILES; k++) {
            many[`i/${k}.png`] = PNG;
            images.push(`<img src="i/${k}.png" alt="">`);
        }
        await refuses(await entry(t, page(images.join('\n')), many), 'too_large', { includes: /more than 100 files/ });
        const fits = images.slice(0, MAX_LINKED_FILES).join('\n');
        assert.equal((await bundlePage(await entry(t, page(fits), many))).inlined.images, MAX_LINKED_FILES);
    });

    test('a file used again and again stops as soon as its copies pass 256 KB, before they are made', async (t) => {
        const image = Buffer.concat([PNG.subarray(0, 8), Buffer.alloc(100 * 1024, 7)]); // 100 KB, 133 KB as a data: URL
        const code = `globalThis.n = (globalThis.n ?? 0) + 1;\n// ${'x'.repeat(100 * 1024)}\n`;
        const css = `p { color: red; }\n/* ${'x'.repeat(100 * 1024)} */\n`;
        const repeat = (text, count, joiner = '\n') => Array.from({ length: count }, () => text).join(joiner);
        // Written out, each would be hundreds of megabytes: one copy for each use. The text of a linked file counts too.
        const cases = [
            ['a stylesheet', page('<link rel="stylesheet" href="many.css">'), { 'many.css': repeat('p{background:url(a.png)}', 4000), 'a.png': image },
                /pass that with an image in the stylesheet on line 8\. By then the page uses that file 2 times/],
            ['a srcset', page(`<img srcset="${repeat('a.png 1x', 2000, ', ')}" alt="">`), { 'a.png': image }, /an image in the srcset on line 8\. By then the page uses that file 2 times/],
            ['strings in a script', page('<script type="module" src="app.js"></script>'), { 'app.js': `export default [${repeat('"/a.png"', 2000, ',')}];\n`, 'a.png': image },
                /an image path in the script on line 8\. By then the page uses that file 2 times/],
            ['one script linked again and again', page(repeat('<script src="app.js"></script>', 5000)), { 'app.js': code }, /the script on line 10\. By then the page uses that file 3 times/],
            ['one stylesheet linked again and again', page(repeat('<link rel="stylesheet" href="a.css">', 5000)), { 'a.css': css }, /the stylesheet on line 10\. By then the page uses that file 3 times/],
            ['style attributes', page(repeat('<div style="background:url(a.png)"></div>', 3000)), { 'a.png': image }, /an image in the style attribute on line 9\. By then the page uses that file 2 times/],
            ['a style element', page(`<style>${repeat('p{background:url(a.png)}', 5000)}</style>`), { 'a.png': image }, /an image in the style on line 8\. By then the page uses that file 2 times/]
        ];
        for (const [what, html, files, includes] of cases) {
            const started = process.hrtime.bigint();
            const error = await refuses(await entry(t, html, files), 'too_large', { includes });
            assert.match(error.message, /^The new page would be over 256 KB\..*each use puts another copy of it inside the page\. Use it in fewer places/, what);
            const seconds = Number(process.hrtime.bigint() - started) / 1e9;
            assert.ok(seconds < 10, `${what} took ${seconds} s`);
        }
    });

    test('small repeats are fine, and a page of exactly 256 KB fits', async (t) => {
        const files = {
            'app.js': 'globalThis.logo = "/img/a.png";\n',
            'site.css': '.a { background: url(img/a.png); } .b { background: url("./img/a.png"); }\n',
            'img/a.png': PNG
        };
        const body = '<link rel="stylesheet" href="site.css">\n<img src="img/a.png" srcset="img/a.png 1x, img/a.png 2x" alt="">\n' +
            '<div style="background: url(img/a.png)"></div>\n<script src="app.js"></script>\n<script src="app.js"></script>\n<p>PAD</p>';
        const dir = await project(t, { 'index.html': page(body), ...files });
        const first = await bundlePage(path.join(dir, 'index.html'));
        assert.deepEqual(first.inlined, { scripts: 1, styles: 1, images: 1, fonts: 0 });
        assert.equal(first.source.split(`data:image/png;base64,${base64(PNG)}`).length - 1, 8, 'one copy for each use');
        assert.equal(inlineScripts(first.source).length, 2, 'a classic script linked twice runs twice, as before');
        assert.equal(first.bytes, Buffer.byteLength(first.source));

        // Pad the page so the new one is exactly 256 KB: it fits. One byte more does not.
        const padding = MAX_SOURCE_BYTES - first.bytes + 'PAD'.length;
        await writeFile(path.join(dir, 'index.html'), page(body.replace('PAD', 'x'.repeat(padding))));
        const exact = await bundlePage(path.join(dir, 'index.html'));
        assert.equal(exact.bytes, MAX_SOURCE_BYTES);
        await writeFile(path.join(dir, 'index.html'), page(body.replace('PAD', 'x'.repeat(padding + 1))));
        await refuses(path.join(dir, 'index.html'), 'too_large', { includes: /^The new page would be 256 KB\. bu-ble shares one HTML file of up to 256 KB\. Its largest part is/ });
    });

    test('a local file checked with an integrity hash, and its preload, are refused before it is read', async (t) => {
        const cases = [
            [page('<script src="app.js" integrity="sha384-abc" crossorigin="anonymous"></script>'), /The script on line 8 has an integrity hash/],
            [page('<script type="module" src="/app.js" integrity="sha384-abc"></script>'), /The script on line 8 has an integrity hash/],
            [page('<link rel="stylesheet" href="a.css" integrity="sha256-abc">'), /The stylesheet on line 8 has an integrity hash/],
            [page('<link rel="modulepreload" href="app.js" integrity="sha384-abc">\n<script type="module" src="app.js"></script>'), /The module preload on line 8 has an integrity hash/],
            [page('<link rel="preload" href="a.css" as="style" integrity="sha256-abc">\n<link rel="stylesheet" href="a.css">'), /The preload on line 8 has an integrity hash/]
        ];
        for (const [html, includes] of cases) {
            // The files are not there: it stops before reading them.
            const error = await refuses(await entry(t, html), 'unsupported_feature', { includes });
            assert.match(error.message, /Load it from the full https:\/\/ address the hash was made for, where the browser checks it/);
            assert.doesNotMatch(error.message, /remove|delete|without|turn off|disable/i, 'no advice to drop the check');
        }
    });

    test('the page itself must be one readable .html file', async (t) => {
        const dir = await project(t, { 'App.tsx': 'export default () => null', 'dist/x.txt': 'x' });
        await refuses(path.join(dir, 'dist'), 'not_a_file');
        await refuses(path.join(dir, 'missing.html'), 'file_not_found');
        await refuses(path.join(dir, 'App.tsx'), 'unsupported_file');
    });
});

describe('bu-ble bundle: privacy', () => {
    test('reads only the page and what it links: no folder listing, no decoys', async (t) => {
        const dir = await project(t, {
            'dist/index.html': page('<link rel="stylesheet" href="style.css">\n<script type="module" src="/app.js"></script>\n<img src="missing.png" alt="">'),
            'dist/style.css': 'body { color: #123456 }',
            'dist/app.js': 'document.body.dataset.ready = "yes";',
            'dist/secret.js': 'DECOY-SECRET-JS',
            'dist/.env': 'DECOY-ENV',
            'dist/notes.txt': 'DECOY-NOTES',
            'dist/assets/unused.png': PNG,
            'package.json': '{"scripts":{"build":"echo DECOY-BUILD"}}'
        });
        const out = path.join(dir, 'out.html');
        const { code, stdout, stderr } = await runCli(['bundle', path.join(dir, 'dist', 'index.html'), '--out', out, '--json'], {
            nodeArgs: ['--import', pathToFileURL(FS_TRACE).href, ...offline], env: { BUBLE_TRACE_ROOT: dir }
        });
        assert.equal(code, 0, stdout + stderr);
        const traced = stderr.split('\n').filter((lineText) => lineText.startsWith('FS-TRACE: '));
        assert.ok(!traced.some((lineText) => lineText.startsWith('FS-TRACE: list')), `no folder is listed: ${traced}`);
        const opened = new Set(traced.map((lineText) => path.relative(dir, lineText.slice('FS-TRACE: open '.length))));
        assert.deepEqual([...opened].sort(), [path.join('dist', 'app.js'), path.join('dist', 'index.html'), path.join('dist', 'style.css'), 'out.html'].sort());
        const written = await readFile(out, 'utf8');
        for (const decoy of ['DECOY', 'unused']) assert.ok(!written.includes(decoy));
        const result = oneJson(stdout);
        assert.deepEqual(result.inlined, { scripts: 1, styles: 1, images: 0, fonts: 0 });
    });

    test('messages and results never show the folder, the page or the names of linked files', async (t) => {
        const dir = await project(t, {
            'client-acme/index.html': page('<script src="vendor/acme-private.js"></script>'),
            'client-acme/vendor/acme-private.js': 'import "./acme-chunk.js";'
        });
        for (const args of [['--json'], []]) {
            const { code, stdout, stderr } = await runCli(['bundle', path.join(dir, 'client-acme', 'index.html'), '--out', path.join(dir, 'o.html'), ...args]);
            assert.equal(code, 1);
            const output = stdout + stderr;
            for (const secret of [dir, 'client-acme', 'acme-private', 'acme-chunk', 'vendor/']) assert.ok(!output.includes(secret), `${secret} in ${output}`);
        }
    });
});

describe('bu-ble bundle on the command line', () => {
    const viteLike = {
        'dist/index.html': '<!doctype html>\n<html>\n<head>\n<title>Counter</title>\n<script type="module" crossorigin src="/assets/index-1.js"></script>\n' +
            '<link rel="stylesheet" crossorigin href="/assets/index-1.css">\n</head>\n<body>\n<button id="count">0</button>\n</body>\n</html>\n',
        'dist/assets/index-1.js': 'const b=document.getElementById(`count`);b.onclick=()=>{b.textContent=String(Number(b.textContent)+1)};',
        'dist/assets/index-1.css': 'button{font-size:2rem}'
    };

    test('prints exactly one JSON result, offline, and the new page passes check and pack', async (t) => {
        const dir = await project(t, viteLike);
        const out = path.join(dir, 'counter.html');
        const run = await runCli(['bundle', path.join(dir, 'dist', 'index.html'), '--out', out, '--json'], { nodeArgs: offline });
        assert.equal(run.code, 0, run.stderr);
        assert.equal(run.stderr, '');
        const result = oneJson(run.stdout);
        const written = await readFile(out, 'utf8');
        assert.deepEqual(result, {
            ok: true, status: 'bundled', path: out, bytes: Buffer.byteLength(written), maxBytes: MAX_SOURCE_BYTES,
            inlined: { scripts: 1, styles: 1, images: 0, fonts: 0 }, warnings: []
        });
        assert.deepEqual(Object.keys(result), ['ok', 'status', 'path', 'bytes', 'maxBytes', 'inlined', 'warnings']);

        const check = oneJson((await runCli(['check', out, '--json'], { nodeArgs: offline })).stdout);
        assert.equal(check.status, 'checked');
        assert.equal(check.title, 'Counter');
        assert.deepEqual(check.warnings, []);
        const pack = await runCli(['pack', out, '--out', path.join(dir, 'counter.json'), '--json'], { nodeArgs: offline });
        assert.equal(pack.code, 0);
        assert.equal(JSON.parse(await readFile(path.join(dir, 'counter.json'), 'utf8')).source, written);
    });

    test('speaks plainly without --json, warnings on stderr', async (t) => {
        const dir = await project(t, { ...viteLike, 'dist/index.html': viteLike['dist/index.html'].replace('</body>', '<img src="gone.png" alt="">\n</body>') });
        const { code, stdout, stderr } = await runCli(['bundle', path.join(dir, 'dist', 'index.html'), '--out', path.join(dir, 'a.html')]);
        assert.equal(code, 0);
        assert.match(stdout, /^Bundled one self-contained page with 1 script, 1 stylesheet inside \([0-9]+ bytes of 256 KB\)\. Open it in your browser to try it, then check or share it\.\n$/);
        assert.match(stderr, /^bu-ble: Warning: The page refers to a file next to it/);
    });

    test('never replaces a file, and needs a new .html name in a folder that exists', async (t) => {
        const dir = await project(t, { ...viteLike, 'keep.html': 'precious' });
        const page = path.join(dir, 'dist', 'index.html');
        const exists = await runCli(['bundle', page, '--out', path.join(dir, 'keep.html'), '--json']);
        assert.equal(exists.code, 1);
        assert.equal(oneJson(exists.stdout).code, 'output_exists');
        assert.equal(await readFile(path.join(dir, 'keep.html'), 'utf8'), 'precious');
        const itself = await runCli(['bundle', page, '--out', page, '--json']);
        assert.equal(oneJson(itself.stdout).code, 'output_exists');
        assert.equal(await readFile(page, 'utf8'), viteLike['dist/index.html']);

        for (const args of [['--json'], ['--out', path.join(dir, 'x.json'), '--json'], ['--out', path.join(dir, 'x'), '--json'],
            ['--out', path.join(dir, 'y.html'), '--title', 'T', '--json'], ['--out', path.join(dir, 'z.html'), '--no-open', '--json']]) {
            const { code, stdout, stderr } = await runCli(['bundle', page, ...args]);
            assert.equal(code, 2, args.join(' '));
            assert.equal(stderr, '');
            assert.equal(oneJson(stdout).code, 'usage');
        }
        const missingFolder = await runCli(['bundle', page, '--out', path.join(dir, 'no', 'such', 'a.html'), '--json']);
        assert.equal(oneJson(missingFolder.stdout).code, 'output_failed');
    });

    test('a refused page writes nothing', async (t) => {
        const dir = await project(t, { 'index.html': page('<script src="gone.js"></script>') });
        const out = path.join(dir, 'out.html');
        const { code, stdout } = await runCli(['bundle', path.join(dir, 'index.html'), '--out', out, '--json']);
        assert.equal(code, 1);
        assert.deepEqual(Object.keys(oneJson(stdout)), ['ok', 'status', 'code', 'message']);
        assert.equal(oneJson(stdout).code, 'missing_file');
        await assert.rejects(readFile(out));
    });
});
