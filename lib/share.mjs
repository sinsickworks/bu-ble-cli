import { CliError } from './errors.mjs';
import { openBrowser as systemOpenBrowser } from './open-browser.mjs';
import { trustedOrigin } from './origin.mjs';
import { startShareServer } from './server.mjs';

export const DEFAULT_TIMEOUT_SECONDS = 180;
export const MAX_TIMEOUT_SECONDS = 3600;
/** How long an opened browser has to load the share page before the link is printed anyway. */
export const FALLBACK_LINK_MS = 10_000;

/**
 * Manual mode on stderr: exactly these three lines. The second is the
 * one-time link alone: http://127.0.0.1:PORT/#CAPABILITY.
 */
export const manualLinkText = (url, seconds) =>
    'bu-ble: Open this one-time link in your browser to review and share your page:\n' +
    `${url}\n` +
    `bu-ble: Keep this terminal open. Waiting up to ${seconds} seconds.\n`;

/** After an outcome that leaves a bubble possible: look before sharing again, so the page is not opened twice. */
const CHECK_FIRST = 'Check the bu-ble tab and use Copy link there before you run bu-ble share again.';

/**
 * Errors reported by the browser under the v1 handoff protocol.
 * The code goes into the JSON result exactly as bu-ble sent it.
 * The first four end the share before any bubble is made; after the last two,
 * a bubble may exist and may still be live or come back.
 */
export const BROWSER_ERRORS = {
    'webrtc-unavailable': 'This browser cannot host a bubble because it does not provide WebRTC, so nothing was shared. ' +
        'Run bu-ble share --no-open, and open the link it prints in a current version of Chrome, Edge, Firefox or Safari.',
    'invalid-offer': 'bu-ble did not accept the page, so nothing was shared. The bu-ble tab says why: fix the file and run bu-ble share again.',
    'no-offer': 'The page did not reach bu-ble in time, so nothing was shared. Run bu-ble share again, and keep the share page open until bu-ble shows the review.',
    unavailable: 'bu-ble could not load what it needs to review the page, so nothing was shared. Check your connection and run bu-ble share again.',
    'host-failed': 'bu-ble made the bubble, but the bu-ble tab could not confirm hosting it. ' +
        `The page may still be live, or may come back when you reload that tab. ${CHECK_FIRST}`,
    'host-closed': 'The bu-ble tab closed or left the new bubble before it confirmed the page as live. ' +
        `The bubble may still be open or may come back. ${CHECK_FIRST}`
};

const outcomeError = (result, timeoutSeconds) => {
    switch (result.outcome) {
        case 'cancelled':
            return new CliError('cancelled', 'Sharing was cancelled in bu-ble. Nothing was published.');
        case 'timeout':
            return new CliError('timeout', `Stopped waiting after ${timeoutSeconds} seconds, and nothing was retried. ` +
                `The page may already be live in the bu-ble tab, or go live if you still open it there. ${CHECK_FIRST}`);
        case 'window_closed':
            return new CliError('window_closed', 'The share page lost touch with the bu-ble tab before it reported back. ' +
                `If you chose Open publicly, the page may still be live. ${CHECK_FIRST}`);
        case 'launcher_closed':
            return new CliError('launcher_closed', 'The share page was closed before bu-ble reported back. ' +
                `If you opened the page in the bu-ble tab, it may be live there. ${CHECK_FIRST}`);
        case 'invalid_result':
            return new CliError('invalid_result', 'bu-ble reported a link that could not be verified, so it was not used. ' +
                'Check the bu-ble tab and use Copy link there.');
        case 'interrupted':
            return new CliError('interrupted', 'Stopped. Nothing was retried. If the bu-ble tab is still open, you can finish or cancel there.',
                { exitCode: 130 });
        case 'error':
            // A code this build does not know is still passed on as bu-ble sent it (the server allows [a-z][a-z0-9_-]*).
            return new CliError(result.code, Object.hasOwn(BROWSER_ERRORS, result.code)
                ? BROWSER_ERRORS[result.code]
                : `bu-ble reported a problem (${result.code}). ${CHECK_FIRST}`);
        default:
            return new CliError('internal', 'The share ended without a result.');
    }
};

const settleWithin = (promise, ms) => new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
    promise.then(() => {
        clearTimeout(timer);
        resolve();
    });
});

/**
 * Hand one checked package to bu-ble through the browser and wait for one
 * outcome. Resolves with the live result; throws a CliError otherwise. Nothing
 * is retried, and a timeout says nothing about whether a room exists.
 */
export const share = async ({
    pkg, bytes, env, stderr,
    timeoutSeconds = DEFAULT_TIMEOUT_SECONDS,
    open = true,
    openBrowser = systemOpenBrowser,
    fallbackMs = FALLBACK_LINK_MS,
    signals = process
}) => {
    const appOrigin = trustedOrigin(env);
    const say = (line) => stderr.write(`bu-ble: ${line}\n`);
    const onProgress = (step) => {
        if (step === 'claimed') say('The share page is open in your browser. Press Review in bu-ble there.');
        else if (step === 'opened') say('bu-ble opened in a new tab. Review your page there, and keep both tabs open.');
        else if (step === 'offered') say('Your page is waiting in the bu-ble tab for your choice.');
    };

    let server;
    try {
        server = await startShareServer({ pkg, bytes, appOrigin, timeoutMs: timeoutSeconds * 1000, onProgress });
    } catch {
        throw new CliError('server_failed', 'Could not start the local share page. Try again, or use bu-ble pack and Paste a page in bu-ble.');
    }

    const stop = () => server.abort('interrupted');
    signals.once('SIGINT', stop);
    signals.once('SIGTERM', stop);
    let fallback;
    const printLink = () => stderr.write(manualLinkText(server.launchUrl, Math.ceil(server.remainingMs() / 1000)));

    try {
        if (!open) {
            printLink();
        } else {
            say('Opening the share page in your browser…');
            const opened = await openBrowser(server.launchUrl).catch(() => false);
            if (!server.claimed) {
                if (!opened) {
                    say('Could not open a browser.');
                    printLink();
                } else {
                    fallback = setTimeout(() => {
                        if (server.claimed) return;
                        say('No browser tab has opened the share page yet.');
                        printLink();
                    }, fallbackMs);
                }
            }
        }
        const result = await server.outcome;
        if (result.outcome === 'live') {
            return { ok: true, status: 'live', url: result.url, hosting: 'browser', requiresOpenTab: true };
        }
        throw outcomeError(result, timeoutSeconds);
    } finally {
        clearTimeout(fallback);
        signals.off('SIGINT', stop);
        signals.off('SIGTERM', stop);
        server.abort('interrupted');
        await settleWithin(server.closed, 2_000);
    }
};
