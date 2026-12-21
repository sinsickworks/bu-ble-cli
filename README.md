# bu-ble CLI

Share a single HTML page from your browser. Check a demo on your computer, review its source in [bu-ble](https://bu-ble.com) and choose when to open it publicly. Keep the host tab open and online while people visit.

[SINSICK LABS (신식자동업)](https://labs.sinsickworks.com/service/) develops bu-ble and this command-line tool.

**[CLI 0.2.0 on npm](https://www.npmjs.com/package/@bu-ble/cli/v/0.2.0)** · [Release notes](https://github.com/sinsickworks/bu-ble-cli/releases/tag/v0.2.0) · [Codex, Claude Code and OpenCode](https://github.com/sinsickworks/bu-ble-plugins)

| Command | What you get |
| --- | --- |
| `bu-ble check page.html` | A local report on format, size and common dependencies. |
| `bu-ble pack page.html --out page.json` | A file you can import at [bu-ble.com](https://bu-ble.com/?make=1) with **Paste a page → Choose a file**. |
| `bu-ble share page.html` | A browser review followed by a guest URL if you approve and hosting succeeds. |
| `bu-ble bundle dist/index.html --out demo.html` | One self-contained page made from a built page and the scripts, styles, images and fonts it links. Then check or share it. |

**Public means anyone can visit.** Your page appears on Pops. Visitors can read and keep the source. Remove keys and private data first. Both browsers need WebRTC, and a direct connection can reveal your IP address.

## Requirements

- Node.js 22.18 or later. No dependencies and no build step.
- One UTF-8 `.html` or `.htm` file up to 256 KiB with its scripts and styles inside it. `check`, `pack` and `share` read only the file you name.
- A page made of several files, such as a small static site or the production build of a small React + Vite app, goes through [`bundle`](#bundle) first. It reads the page you name and only the files it links from that page's folder.
- For `share`, use a WebRTC-enabled browser on the same computer as the CLI. Allow the review page to open a new tab.

## Get started

### Install from npm

Install or update the CLI in the terminal you use to start your coding agent.

```sh
npm install --global @bu-ble/cli@latest
bu-ble --version
```

For a single HTML file, run `bu-ble check ./index.html`. For a one-time check without a global install, run `npx @bu-ble/cli@0.2.0 check ./index.html`. The first run may download the CLI.

### Check a static site or a React/Vite build

Starting with 0.2.0, [`bundle`](#bundle) can turn a small site into one HTML file. Use an existing build and choose a new output filename.

```sh
bu-ble bundle ./dist/index.html --out ./demo.html
bu-ble check ./demo.html
```

Open `demo.html` locally and review the embedded assets and source. The result must fit in 256 KiB. If your build splits JavaScript into chunks, [build a single script first](#bundle). Once installed, `bundle`, `check` and `pack` work offline.

When you're ready to share, run `bu-ble share ./demo.html` or substitute the self-contained page you checked. Choose **Cancel** to stop or **Open publicly** to list it on Pops. Keep the host tab open and online. Share only the guest URL.

### From a source checkout

Try the included [question board](examples/question-board.html) without publishing anything.

```sh
git clone https://github.com/sinsickworks/bu-ble-cli.git
cd bu-ble-cli
node bin/bu-ble.mjs check examples/question-board.html --json
node bin/bu-ble.mjs pack examples/question-board.html --out my-board.json
node bin/bu-ble.mjs bundle examples/multi-file/index.html --out palette.html --json
node bin/bu-ble.mjs check palette.html
```

Open `examples/question-board.html` directly in your browser to try asking questions and voting. The standalone board clears when you reload. The shared board uses the host tab to sync visitors.

[`examples/multi-file`](examples/multi-file) is a palette picker made of a page, a stylesheet, a script and two images. `bundle` turns it into `palette.html`, one page that `check`, `pack` and `share` accept.

### Try a live link from the checkout

From the checkout, run the following command to review the example on bu-ble.com.

```sh
node bin/bu-ble.mjs share examples/question-board.html
```

1. Click **Review in bu-ble**. Read the source in the new tab. **Cancel** ends the review without making a room.
2. To list the board publicly on [Pops](https://bu-ble.com/pops), choose **Open publicly**. Keep both tabs open until the terminal prints the guest link.
3. Open that `https://bu-ble.com/…` link in a different browser. Ask a question, vote, then mark the question answered in the host tab. Closing the host tab pauses the board for visitors.

Keep the one-time `127.0.0.1` address private. Only the guest link is for visitors.

See the [installation guide for Codex, Claude Code and OpenCode](https://github.com/sinsickworks/bu-ble-plugins#install). All three use the same `share-web-app` skill and a trusted `bu-ble` executable on your PATH.

### From a package archive

Download `bu-ble-cli-0.2.0.tgz` from the [GitHub release](https://github.com/sinsickworks/bu-ble-cli/releases/tag/v0.2.0) or run `npm pack @bu-ble/cli@0.2.0` in an empty directory. You can unpack the archive and run it with Node.

```sh
tar -xzf bu-ble-cli-0.2.0.tgz
node package/bin/bu-ble.mjs check package/examples/question-board.html
```

Or install it into a folder of its own. That puts a `bu-ble` command in `node_modules/.bin`, without changing anything outside the folder:

```sh
npm install --offline --ignore-scripts --no-audit --no-fund --no-save --no-package-lock --prefix . ./bu-ble-cli-0.2.0.tgz
```

To call it as `bu-ble` in the current terminal, put that folder on `PATH`:

```sh
export PATH="$PWD/node_modules/.bin:$PATH"      # macOS and Linux
bu-ble --version
```

```powershell
$env:Path = (Resolve-Path -LiteralPath ./node_modules/.bin).Path + [IO.Path]::PathSeparator + $env:Path   # Windows PowerShell
bu-ble.cmd --version
```

On Windows, `bu-ble.cmd` works even where PowerShell scripts are turned off. `npm install --global ./bu-ble-cli-0.2.0.tgz` makes `bu-ble` available everywhere instead, and `npm uninstall --global @bu-ble/cli` removes it.

The examples below write `bu-ble` for whichever of these you use.

## Commands

### check

```sh
bu-ble check FILE [--title TITLE] [--json]
```

Checks the page without running it. Offline: nothing is sent anywhere.

```json
{"ok":true,"status":"checked","title":"Question board","lang":"html","bytes":7161,"maxBytes":262144,"warnings":[]}
```

To preview the page itself, open the file in your browser. In bu-ble the page runs in a locked-down frame, so `check` warns about what may behave differently there.

### pack

```sh
bu-ble pack FILE --out DEST.json [--title TITLE] [--json]
```

Writes a bu-ble package (format `bu-ble`, version 1) to a new `.json` file. Offline. An existing file is never replaced.

```json
{"ok":true,"status":"packed","path":"/home/you/bubble.json","title":"Question board","bytes":7161}
```

The package has exactly these fields:

```json
{"format":"bu-ble","version":1,"title":"Question board","lang":"html","source":"<!doctype html>…","pieces":[]}
```

To import the package, open [bu-ble](https://bu-ble.com/?make=1) and select **Paste a page → Choose a file**. You can also choose the original HTML file or paste the HTML source.

### share

```sh
bu-ble share FILE [--title TITLE] [--json] [--no-open] [--timeout SECONDS]
```

1. The CLI checks the page and starts a one-time local share page on `http://127.0.0.1:PORT`.
2. It opens the share page in your default browser. With `--no-open`, it prints the link on stderr instead. It also prints the link when no browser can be started, or when no tab has opened the share page within 10 seconds.
3. On the share page, press **Review in bu-ble**. bu-ble opens in a new tab and shows your page as text for review.
4. In the bu-ble tab, choose to open the page publicly, or cancel. Nothing is published before you choose.
5. Keep both tabs open until bu-ble answers. Then keep the bu-ble tab open and online to host your page.

On success, stdout has the guest link (or, with `--json`, exactly one line):

```json
{"ok":true,"status":"live","url":"https://bu-ble.com/AbCdEf0123456789xy","hosting":"browser","requiresOpenTab":true}
```

The CLI waits up to `--timeout` seconds (default 180, at most 3600).

#### Manual mode

With `--no-open`, when no browser can be started, or when no tab has opened the share page within 10 seconds, stderr has exactly these three lines. The second line is only the link:

```text
bu-ble: Open this one-time link in your browser to review and share your page:
http://127.0.0.1:PORT/#CAPABILITY
bu-ble: Keep this terminal open. Waiting up to SECONDS seconds.
```

`CAPABILITY` is 43 base64url characters, matched by `^http://127\.0\.0\.1:[0-9]{4,5}/#[A-Za-z0-9_-]{43}$`. `SECONDS` is the time left. Other stderr lines begin with `bu-ble: ` and are progress messages, not a stable format. Open the link only on the same computer, and keep it private until it is used.

#### Test a local web build

`share` opens [bu-ble.com](https://bu-ble.com) by default. Developers running a local copy of the web app can set `BUBLE_DEV_ORIGIN` for testing.

```sh
BUBLE_DEV_ORIGIN=http://127.0.0.1:3001 bu-ble share page.html --no-open
```

```powershell
$previousOrigin = $env:BUBLE_DEV_ORIGIN
try {
    $env:BUBLE_DEV_ORIGIN = 'http://127.0.0.1:3001'
    bu-ble.cmd share page.html --no-open
} finally {
    $env:BUBLE_DEV_ORIGIN = $previousOrigin
}
```

Only `http://127.0.0.1:PORT`, with a port from 1024 to 65535, is accepted. Any other value is the error `bad_dev_origin`, so a test never falls back to bu-ble.com. Guest links from a local build work only on that computer.

If an older local build cannot receive the page, the launcher warns you after 20 seconds. Check the bu-ble tab before using **Paste a page** or starting another share.

### bundle

```sh
bu-ble bundle PAGE --out DEST.html [--json]
```

Makes a new self-contained `.html` file from `PAGE` and the files it links from its own folder, so you can `check`, `pack` or `share` it. Use it on a small static site, or on the production build of a small React + Vite app. It is offline and only reads files: it never runs a build, a script or a package manager, and never fetches anything. An existing file is never replaced.

```sh
npm run build                                   # your own build step
bu-ble bundle dist/index.html --out demo.html
bu-ble check demo.html
bu-ble share demo.html
```

```json
{"ok":true,"status":"bundled","path":"/home/you/demo.html","bytes":232011,"maxBytes":262144,"inlined":{"scripts":1,"styles":1,"images":2,"fonts":0},"warnings":[]}
```

`inlined` counts the different files of each kind that went inside. Open the new file in your browser to try it before you share it.

#### What goes inside

- **Scripts**: each `<script src>` that names a `.js`, `.mjs` or `.cjs` file becomes an inline script with the same attributes, `type="module"` and `crossorigin` included. Inside a page a classic script ignores `defer` and `async` and runs at once, so one with either moves to the end of `<body>`. There it runs after the rest of the page is read, while `document.readyState` is still `loading`. That keeps the order `defer` promises. For `async`, it is one of the orders the browser may choose, but no longer a different one each time. One difference remains: there `document.write` writes into the page, where a browser ignores it from an async file. A module script keeps `async` and its place.
- **Stylesheets**: each `<link rel="stylesheet">` that names a `.css` file becomes a `<style>` element in the same place. It keeps `media`.
- **Images and fonts** (`.png`, `.jpg`, `.jpeg`, `.gif`, `.webp`, `.avif`, `.svg`, `.ico`, `.woff2`, `.woff`, `.ttf`, `.otf`) become `data:` URLs. That covers `src`, `srcset`, `poster`, icon links, and `url()` in stylesheets, `<style>` elements and `style` attributes. In a linked script, it covers an address the build wrote as an exact string from the page's folder (`"/assets/logo-a1b2c3.svg"`) or as `new URL("logo-a1b2c3.svg", import.meta.url)`.
- An address that starts with `/`, as Vite writes them, is looked up from the page's folder. A query such as `?v=3` is ignored when finding the file.
- Preload hints for what went inside are removed, and source map comments are dropped. Everything else on the page stays as it was.

Videos, audio, data files and anything else stay as links, and `check` warns that they will be missing.

#### What it reads

Only the page you name and the files it links, each looked up inside the page's folder. It lists no folder. It refuses an address that leads outside that folder (through `..`, `%2e%2e` or a link), a hidden name that starts with `.`, a Windows device name, and a file that is not what the link expects: an image must really be an image. Each file may be up to 256 KB, a page may link at most 100 files, and the new page must fit in 256 KB like any page the CLI shares. Each place that uses a file gets its own copy, so an image used in ten places counts ten times. `bundle` adds up the copies before it makes them and stops as soon as they pass 256 KB (`too_large`), then checks the exact size of the new page at the end. Its messages name a kind and a line, such as “the script on line 8”, never a path or a file name.

Inside a linked script, `</script` and `<!--` in a string, an untagged template, a regular expression or a comment are written as `\x3c/script` and `\x3c!--`. Those match and read the same, so the script cannot end its own element early. Only code that reads its own text sees the difference, such as a regular expression's `source` or a function's `toString()`. `bundle` refuses the page (`unsafe_inline`) in three cases:

- Either sequence appears in the code itself.
- Either sequence appears in a tagged template, such as ``String.raw`…` ``, whose function reads the text as written. Write it in two pieces in the source, for example `<${""}/script>`.
- `</style` appears anywhere in a stylesheet.

#### React + Vite

A production build of a small React app fits: React and React DOM take about 215 KB of the 256 KB. Build the app as usual, then bundle the page Vite wrote:

```sh
npm run build
bu-ble bundle dist/index.html --out my-app.html
```

Keep the app in one script. Vite puts code loaded with `import()`, such as a `React.lazy` component, and `manualChunks` in separate files, which `bundle` refuses (`chunk_import`). This setting builds one script (tested with Vite 8):

```js
// vite.config.js
export default defineConfig({
  plugins: [react()],
  build: { rollupOptions: { output: { inlineDynamicImports: true } } }
});
```

Builds with the default `base` (`/`) and with `base: './'` both work. Build without `@vitejs/plugin-legacy`.

#### Not supported

- **Source code that needs a build** (`unbuilt_app`): JSX, TypeScript, Vue or Svelte components, Sass or Less. `bundle` compiles nothing: build first, then bundle the built page.
- **Code split into chunks** (`chunk_import`): a script that imports another file, or a `<link rel="modulepreload">` of another file.
- **Pages that would work differently inside one file** (`unsupported_feature`): a local `@import` in CSS, `<base href>`, the page's own Content-Security-Policy, legacy `nomodule` scripts, alternate stylesheets, `onload` on a linked script or stylesheet, and a deferred classic script after a module script.
- **Local files checked with an integrity hash** (`unsupported_feature`): a local script, stylesheet, preload or module preload with an `integrity` hash is refused before the file is read. The browser checks such a file when it downloads it, and inside the page there is no download to check. Load the file from the full `https://` address the hash was made for, where the browser checks it. Remote links, with or without a hash, stay as they are.
- **Files a script loads while it runs**: data fetched with `fetch`, workers, service workers and WebAssembly stay outside. `bundle` warns about those it can see (`runtime_files`, and `sandbox_blocked` for a `fetch` of a relative path). In bu-ble, a relative address does not reach your server anyway.
- **Anything that needs your server**: API routes, server rendering and forms that post to an address.

## When it does not end with a live link

The CLI never retries, and nothing should run `share` again on its own: not a script, and not an agent. A closed tab, a lost connection or a timeout does not mean that no bubble exists. The page may already be live, or may come back when its bu-ble tab is reloaded. A person should check the bu-ble tab first and use **Copy link** there if the page is open. Run `share` again only when it is not.

If the handoff does not work in a browser, use bu-ble directly: choose **Paste a page**, then paste the page's HTML or choose the `.html` file. You review it and open it there the same way.

## Results and errors

With `--json`, stdout always has exactly one JSON line, whether the command succeeds or fails. Without it, results go to stdout and messages to stderr. A failure looks like this:

```json
{"ok":false,"status":"error","code":"cancelled","message":"Sharing was cancelled in bu-ble. Nothing was published."}
```

Exit codes: `0` success, `1` failure (cancellation included), `2` a usage mistake, `130` stopped with Ctrl+C.

| Code | Meaning |
| --- | --- |
| `usage` | Wrong command, option or value. |
| `file_not_found`, `file_unreadable`, `not_a_file` | The file could not be read, or a folder was named. |
| `unsupported_file` | Not an `.html` or `.htm` file (React code, a package `.json`, `package.json`, a component file). |
| `not_utf8`, `binary`, `empty`, `too_large` | The file is not UTF-8 text, holds binary data, is empty, or is over 256 KB. For `bundle`, also a linked file, or the new page with one copy of a file for each place that uses it. |
| `multi_file` | The page loads a script, stylesheet or module from its folder. Run `bu-ble bundle` on it, or put them inline. |
| `unbuilt_template` | A template that a build step fills in (`%PUBLIC_URL%`, `<%= … %>` outside a script's strings). |
| `bad_title` | `--title` is not 1 to 40 characters on one line with single spaces. |
| `output_exists`, `output_failed` | `pack` or `bundle` would replace a file, or could not write it. |
| `missing_file` | `bundle`: a linked script or stylesheet is not in the page's folder. |
| `outside_folder` | `bundle`: a linked file is outside the page's folder, or reached through a link that leads out of it. It was not read. |
| `refused_file` | `bundle`: a linked file has a hidden or reserved name or an unusual address, is not a regular file, or is not what the link expects. Also a page that is itself a link. It was not read. |
| `unbuilt_app` | `bundle`: the page links source code that needs a build. |
| `chunk_import` | `bundle`: the app's code is split into chunks that import each other. |
| `unsupported_feature` | `bundle`: something that would work differently inside one file, or a local file with an integrity hash. See [Not supported](#not-supported). |
| `unsafe_inline` | `bundle`: `</script` or `<!--` in a linked script's code or in a tagged template, or `</style` in a stylesheet. |
| `bad_dev_origin` | `BUBLE_DEV_ORIGIN` is set to something other than `http://127.0.0.1:PORT`. |
| `server_failed` | The local share page could not start. |
| `cancelled` | You cancelled in bu-ble. Nothing was published. |
| `timeout` | The CLI stopped waiting. The page may be live, or still go live, in the bu-ble tab. |
| `window_closed` | The share page lost touch with the bu-ble tab before it reported back. The page may be live. |
| `launcher_closed` | The share page was closed before bu-ble reported back. The page may be live. |
| `invalid_result` | bu-ble reported a link that failed the check. It was not used. |
| `interrupted` | Stopped with Ctrl+C. |
| `webrtc-unavailable` | This browser has no WebRTC, so it cannot host. Nothing was shared. Open the link in a current Chrome, Edge, Firefox or Safari. |
| `invalid-offer` | bu-ble did not accept the page. Nothing was shared. The bu-ble tab says why. |
| `no-offer` | The page did not reach bu-ble in time. Nothing was shared. |
| `unavailable` | bu-ble could not load what it needs to review the page. Nothing was shared. |
| `host-failed` | bu-ble made the bubble, but the tab could not confirm hosting it. The page may be live, or come back on reload. |
| `host-closed` | The bu-ble tab closed or left the new bubble before it confirmed it. The bubble may be open, or come back. |
| `app_error` | bu-ble reported an error code in an unexpected form. |

The hyphenated codes come from the bu-ble web app and are passed on unchanged. A well-formed code that this version does not know yet is also passed on, with a general message.

## Warnings

Warnings do not stop a command. They appear in `warnings` with `--json`, otherwise on stderr.

- `local_files`: images, media, icons or style images (also in `style` attributes) next to the page will be missing.
- `sandbox_blocked`: something that bu-ble's locked-down frame blocks: frames, embedded objects, forms that send to an address, `<base>` tags, `http://` scripts, styles and `fetch` requests, or a `fetch` of a relative path, which does not reach your server.
- `pieces_not_included`: the page uses bu-ble Mail (`<buble-mail>` or `buble.mail.send`), Chat or a tool. Add them in bu-ble with **Edit → Components**.
- `title_missing`, `title_shortened`: see below.
- `nothing_inlined` (`bundle`): the page links no files from its folder, so the new file is a copy of it.
- `runtime_files` (`bundle`): a linked script loads files while it runs. That can be a worker, a service worker, `importScripts`, an address with `import.meta.url` that is not an image or font, or an image path whose file was not found. Those files are not inside the new page.

`bundle` also gives the warnings above for the new page.

The checks read the page's text and never run it. Inside inline scripts they skip strings and comments, so an example of an import in a string is not taken for one. They can miss what a page builds at run time, such as an address put together in code. bu-ble ignores `<base>`, so the CLI checks relative addresses whatever `<base>` says.

## The title

`--title` is used exactly as given, or refused with the reason. It must be 1 to 40 characters on one line, without spaces at either end or repeated spaces. Without `--title`, the CLI uses the page's `<title>`, then its first `<h1>`, shortened to 40 characters. If neither is present, it uses "Untitled page". The file name is never used, so it is never published.

## Example

[`examples/question-board.html`](examples/question-board.html) is a live question board. Anyone in the bubble can ask questions and vote. The host can mark them answered. It keeps everything in the bubble's shared store, so the host's browser holds it. Opened on its own, it still works for one person.

```sh
bu-ble check examples/question-board.html
bu-ble share examples/question-board.html
```

## How the handoff is protected

- The share page listens only on `127.0.0.1`, on a random port above 1023, for one session. It closes after one outcome, or at the time limit.
- The link carries a 256-bit capability in its fragment. The first tab that presents it receives the page. Any other tab is turned away, and the share page removes the capability from the address bar and history.
- A separate 256-bit nonce goes to bu-ble in its address (`https://bu-ble.com/?make=1#bu-ble-cli=PORT.NONCE`). The address never contains the page, its title or a path.
- The local server accepts only the exact host `127.0.0.1:PORT`, and API calls only from the exact origin `http://127.0.0.1:PORT`, as JSON with small bodies.
- The share page is fixed. Your page is never in it, never inserted as HTML and never run there. It sends your page to bu-ble only as data in one `postMessage`, to the window it opened, at the exact bu-ble origin, after that window says `ready`. Its policy allows only its own scripts and styles, and it uses Trusted Types.
- Only your click on **Review in bu-ble** opens bu-ble.
- The share page accepts a live link only after it has sent the page. An error or a cancel from bu-ble ends the share at any point, before or after the page was sent.
- The CLI checks the guest link again: exactly the bu-ble origin and a room id, with no query, fragment, credentials or path. Its messages never contain the page source, ownership data or local paths, and the one-time link is printed only in manual mode. `pack --json` returns the path you asked it to write.
- The browser is opened with the system's own opener (`rundll32 url.dll,FileProtocolHandler` on Windows, `open` on macOS, `xdg-open` elsewhere), called directly without a shell.

On a computer shared with other accounts, prefer `--no-open`: a program's arguments, including the one-time link, may briefly be visible to other users while the browser is being started.

## Tests

Run the tests from the source checkout.

```sh
npm test
```

They use `node:test` only. They cover input checks, the package, the local server, the share page's logic, the share flow with timeouts and every outcome, and the CLI as a separate process. They also show that `check`, `pack` and `bundle` make no network calls. `bundle` opens only the page and the files it links and lists no folder. The packaged files can bundle a page offline. The tests never contact bu-ble.com.

The [browser handoff contract](docs/cli-share-v1.md) describes the package and the result protocol.

## Limits

- One HTML page per share. `bundle` makes one from a small built page and the files it links. It does not build or compile code, join chunks, or include bu-ble pieces. For those, use **Paste a page** in bu-ble.
- The page is live only while its bu-ble tab stays open in your browser.
- Opening a browser automatically cannot confirm that a tab appeared. If none opens the share page within 10 seconds, the CLI prints the link.

## License

The CLI, launcher, example and documentation are available under the [MIT License](LICENSE). Keep the copyright and license notice with copies or substantial portions of the software.

The hosted bu-ble web app and server are outside this license. No trademark rights to the bu-ble name or logo are granted.
