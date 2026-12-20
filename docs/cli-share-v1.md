# bu-ble CLI share protocol v1

The CLI hands one page to the user's browser. The browser owns the room. A guest link becomes available to the CLI only after the user opens the page publicly and the service admits the browser as its host.

## Single-page package

```json
{
  "format": "bu-ble",
  "version": 1,
  "title": "Hello",
  "lang": "html",
  "source": "<!doctype html><h1>Hello</h1>",
  "pieces": []
}
```

The six fields above are required. The title is one line of 1–40 Unicode code points with normalized spaces. The source is nonempty, well-formed UTF-8 text of at most 262,144 bytes. The limit applies to the HTML before JSON escaping. The page contains its own scripts and styles. The receiver validates the package independently.

`check` inspects the named file without executing it. `pack` writes this package to a new local file. Neither command makes a room. `bundle` makes such a page from a built page and the files it links from its folder. It works locally, before and apart from this protocol. Static inspection can miss dependencies built at runtime. Inspect all source for private information before sharing.

## Browser handoff

1. The CLI serves a one-time launcher on an ephemeral loopback port. The private launcher URL contains a single-use capability. Never copy that URL into a message, a bug report or a public log.
2. On **Review in bu-ble**, the launcher opens a tab at `<origin>/?make=1#bu-ble-cli=PORT.NONCE`. The nonce is an independent random 32-byte value in unpadded base64url. No title, local path or HTML goes into the URL.
3. The two windows exchange messages with `protocol: "bu-ble-cli-v1"`, the same nonce and a `type`. Both validate the origin and exact peer window. The receiver clears the fragment before review.
4. A `ready` message lets the launcher send one `offer` with the `package` field. The receiver shows the source as text. A browser without WebRTC can send `error` with `code: "webrtc-unavailable"` before asking for the page.
5. The user chooses **Cancel** or **Open publicly**. A successful room appears on Pops, the public feed. The host must stay open and online. Visitors can see the code. Direct WebRTC connections can expose IP addresses.
6. The terminal message is `cancelled`, `error` with a code, or `live` with a guest URL. A room identifier alone is insufficient. The launcher and CLI separately validate the URL before reporting it.

The destination is `https://bu-ble.com`. A local integration test can explicitly set `BUBLE_DEV_ORIGIN=http://127.0.0.1:PORT` with a port from 1024 through 65535. A guest URL consists of that exact origin, a slash, and 16–64 ASCII letters, digits, hyphens or underscores. It has no credentials, query or fragment. A local test link works only on its originating computer.

## Handling results

With `--json`, stdout contains one final JSON object. Read the [command reference](../README.md#commands) for the fields and exit codes. Only `ok: true` plus `status: "live"` and a valid guest URL confirm live sharing. On timeout or a broken connection, the browser may still be hosting. Check the original tab and use **Copy link** before considering another run. Retrying automatically can create a second public room.
