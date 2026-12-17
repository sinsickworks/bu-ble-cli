/**
 * The share page's logic, without the DOM, so it can be tested in Node.
 * docs/cli-share-v1.md, "Browser handoff": this page is the opener. It opens
 * bu-ble only from a click, answers one `ready` with one `offer`, accepts one
 * terminal message, and tells the local CLI. Messages count only from the
 * exact window it opened, at the exact trusted origin, with this session's
 * nonce, in the state that expects them: `live` only after the offer; an
 * error or `cancelled` also before it (bu-ble can fail before `ready`, as
 * with webrtc-unavailable or unavailable).
 */

export const PROTOCOL = 'bu-ble-cli-v1';
/** After this long without `ready`, the page suggests what to check. */
export const SLOW_READY_MS = 20_000;

const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const ROOM_ID = /^[A-Za-z0-9_-]{16,64}$/;
const ERROR_CODE = /^[a-z][a-z0-9_-]{0,63}$/;

/**
 * Which advice goes with an error code from bu-ble: `browser` (it cannot host
 * here), `not_shared` (it ended before any bubble was made), or `check_tab`
 * (a bubble may exist, live or recoverable: host-failed, host-closed, and
 * codes this build does not know).
 */
export const adviceFor = (code) => {
    if (code === 'webrtc-unavailable') return 'browser';
    if (code === 'invalid-offer' || code === 'no-offer' || code === 'unavailable') return 'not_shared';
    return 'check_tab';
};

/** States in which the person can press Review in bu-ble. */
export const CAN_REVIEW = ['ready', 'popup_blocked', 'closed_early'];
/** States in which the share is still going on. */
const ACTIVE = ['ready', 'popup_blocked', 'waiting', 'closed_early', 'reviewing'];

export const capabilityFromHash = (hash) => {
    const match = /^#([A-Za-z0-9_-]{43})$/.exec(typeof hash === 'string' ? hash : '');
    return match ? match[1] : null;
};

/** `<appOrigin>/<roomId>` exactly: no query, fragment, credentials or other path. */
export const isGuestUrl = (url, appOrigin) =>
    typeof url === 'string' && typeof appOrigin === 'string' && url.startsWith(`${appOrigin}/`) &&
    ROOM_ID.test(url.slice(appOrigin.length + 1));

const isPlainObject = (value) => {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
};

/**
 * One message from bu-ble, or null when it is not for this session. A `live`
 * message with a link that is not a guest address keeps `url: null`.
 */
export const readAppMessage = (event, { popup, appOrigin, nonce }) => {
    if (!popup || !event || event.source !== popup || event.origin !== appOrigin) return null;
    const data = event.data;
    if (!isPlainObject(data) || data.protocol !== PROTOCOL || typeof nonce !== 'string' || data.nonce !== nonce) return null;
    switch (data.type) {
        case 'ready':
        case 'cancelled':
            return { type: data.type };
        case 'live':
            return { type: 'live', url: isGuestUrl(data.url, appOrigin) ? data.url : null };
        case 'error':
            return { type: 'error', code: typeof data.code === 'string' && ERROR_CODE.test(data.code) ? data.code : 'app_error' };
        default:
            return null;
    }
};

/** The only places bu-ble can be: production, or a local test server. */
const APP_ORIGIN = /^(?:https:\/\/bu-ble\.com|http:\/\/127\.0\.0\.1:[0-9]{4,5})$/;

const validClaim = (body) => {
    if (!isPlainObject(body) || !TOKEN.test(body.session) || !TOKEN.test(body.nonce)) return false;
    if (typeof body.appOrigin !== 'string' || !APP_ORIGIN.test(body.appOrigin) || typeof body.appUrl !== 'string') return false;
    const prefix = `${body.appOrigin}/?make=1#bu-ble-cli=`;
    const fragment = body.appUrl.slice(prefix.length);
    return body.appUrl.startsWith(prefix) && /^[0-9]{4,5}\.[A-Za-z0-9_-]{43}$/.test(fragment) && fragment.endsWith(`.${body.nonce}`) &&
        Number.isFinite(body.remainingMs) && body.remainingMs >= 0 &&
        typeof body.title === 'string' && Number.isFinite(body.bytes) && isPlainObject(body.package);
};

/**
 * The page's controller.
 *
 * - `request(path, body, { keepalive })` POSTs JSON to this page's own server; resolves `{ status, body }`.
 * - `openWindow(url)` opens bu-ble (window.open); null when the browser blocked it.
 * - `render(view)` draws `{ state, title, bytes, url, code, advice, slow, remainingMs }`.
 * - `forgetHash()` takes the capability out of the address bar and history.
 */
export const createLauncher = ({ hash, request, openWindow, now, render, forgetHash }) => {
    const view = { state: 'loading', title: '', bytes: 0, url: null, code: null, advice: null, slow: false };
    let claim = null;
    let popup = null;
    let openedAt = 0;
    let deadline = 0;

    const emit = () => render({ ...view, remainingMs: Math.max(0, deadline - now()) });
    const show = (state, patch = {}) => {
        Object.assign(view, patch, { state });
        emit();
    };

    /** Tell the CLI the outcome, then show it. */
    const report = async (state, body, patch = {}) => {
        show('reporting', patch);
        let response = null;
        try {
            response = await request('/api/result', { session: claim.session, ...body });
        } catch {
            response = null;
        }
        if (response?.status === 200) return show(state, patch);
        if (response?.status === 422) return show('invalid', { url: null });
        // The CLI is gone (it stopped or timed out). What happened in bu-ble still stands.
        return show(state === 'live' ? 'report_failed' : state, patch);
    };

    return {
        get state() {
            return view.state;
        },

        async start() {
            const capability = capabilityFromHash(hash);
            forgetHash();
            if (!capability) return show('link_invalid');
            let response;
            try {
                response = await request('/api/claim', { capability });
            } catch {
                return show('server_gone');
            }
            if (response.status === 409) return show('link_used');
            if (response.status === 410) return show('server_gone');
            if (response.status !== 200 || !validClaim(response.body)) return show('link_invalid');
            claim = response.body;
            deadline = now() + claim.remainingMs;
            return show('ready', { title: claim.title, bytes: claim.bytes });
        },

        /** The click on Review in bu-ble. Opens the window synchronously, inside the click. */
        review() {
            if (!CAN_REVIEW.includes(view.state)) return;
            if (now() >= deadline) return show('timed_out');
            const opened = openWindow(claim.appUrl);
            if (!opened) return show('popup_blocked');
            popup = opened;
            openedAt = now();
            show('waiting', { slow: false });
            request('/api/progress', { session: claim.session, step: 'opened' }).catch(() => {});
        },

        message(event) {
            const { state } = view;
            if (state !== 'waiting' && state !== 'reviewing') return;
            const message = readAppMessage(event, { popup, appOrigin: claim.appOrigin, nonce: claim.nonce });
            if (!message) return;
            if (message.type === 'ready') {
                // One offer per session, and only to the window that asked.
                if (state !== 'waiting') return;
                popup.postMessage({ protocol: PROTOCOL, nonce: claim.nonce, type: 'offer', package: claim.package }, claim.appOrigin);
                show('reviewing', { slow: false });
                request('/api/progress', { session: claim.session, step: 'offered' }).catch(() => {});
                return;
            }
            if (message.type === 'live') {
                // A bubble can only come from the page this tab offered.
                if (state !== 'reviewing') return;
                if (!message.url) return report('invalid', { outcome: 'invalid' });
                return report('live', { outcome: 'live', url: message.url }, { url: message.url });
            }
            // Before the offer too: bu-ble said no, or cannot go on here. Either way this share ends.
            if (message.type === 'cancelled') return report('cancelled', { outcome: 'cancelled' });
            return report('failed', { outcome: 'error', code: message.code }, { code: message.code, advice: adviceFor(message.code) });
        },

        /** Twice a second: the countdown, the time limit, and whether bu-ble's tab was closed. */
        tick() {
            const { state } = view;
            if (!ACTIVE.includes(state)) return;
            if (now() >= deadline) return show('timed_out');
            if ((state === 'waiting' || state === 'reviewing') && popup?.closed) {
                if (state === 'waiting') {
                    // Nothing was offered yet, so opening it again cannot make a second room.
                    popup = null;
                    return show('closed_early');
                }
                return report('window_closed', { outcome: 'window_closed' });
            }
            if (state === 'waiting' && !view.slow && now() - openedAt >= SLOW_READY_MS) return show('waiting', { slow: true });
            return emit();
        },

        /** pagehide: the CLI should not wait for a page that is gone. */
        leaving() {
            if (!claim || !ACTIVE.includes(view.state)) return;
            view.state = 'closing';
            request('/api/result', { session: claim.session, outcome: 'launcher_closed' }, { keepalive: true }).catch(() => {});
        },

        /** beforeunload: ask before leaving while bu-ble is open and has not answered. */
        shouldConfirmLeave() {
            return view.state === 'waiting' || view.state === 'reviewing' || view.state === 'reporting';
        }
    };
};
