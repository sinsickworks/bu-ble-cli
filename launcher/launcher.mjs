// The share page's DOM. All logic is in core.mjs. Text comes from the page's
// own markup; the few values shown here go in with textContent only.
import { CAN_REVIEW, createLauncher } from './core.mjs';

const TAB_TITLES = {
    loading: 'Share your page',
    ready: 'Share your page',
    popup_blocked: 'Allow the bu-ble tab',
    waiting: 'Waiting for bu-ble',
    closed_early: 'Share your page',
    reviewing: 'Review in the bu-ble tab',
    reporting: 'Reporting back',
    live: 'Live',
    report_failed: 'Live',
    cancelled: 'Cancelled',
    failed: 'Problem reported',
    invalid: 'Could not check the link',
    window_closed: 'Lost touch',
    timed_out: 'Timed out',
    link_invalid: 'Link expired',
    link_used: 'Link already used',
    server_gone: 'Stopped'
};

const request = async (path, body, { keepalive = false } = {}) => {
    const response = await fetch(path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        keepalive,
        cache: 'no-store',
        credentials: 'omit',
        redirect: 'error'
    });
    let data = null;
    if (response.status !== 204) {
        try {
            data = await response.json();
        } catch {
            data = null;
        }
    }
    return { status: response.status, body: data };
};

const formatSize = (bytes) => (bytes < 1024 ? `${bytes} bytes` : `${(bytes / 1024).toFixed(1).replace(/\.0$/, '')} KB`);
const formatTime = (ms) => {
    const seconds = Math.ceil(ms / 1000);
    return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
};

const button = document.getElementById('review');
const shown = [...document.querySelectorAll('[data-show]')];
const fields = (name) => document.querySelectorAll(`[data-field="${name}"]`);
let lastState = null;

const render = (view) => {
    for (const element of shown) {
        const visible = element.dataset.show.split(' ').includes(view.state);
        element.hidden = !visible;
    }
    for (const hint of document.querySelectorAll('[data-slow]')) hint.hidden = !view.slow;
    for (const advice of document.querySelectorAll('[data-advice]')) advice.hidden = advice.dataset.advice !== view.advice;
    for (const element of fields('title')) element.textContent = view.title;
    for (const element of fields('size')) element.textContent = formatSize(view.bytes);
    for (const element of fields('time')) element.textContent = formatTime(view.remainingMs);
    for (const element of fields('code')) element.textContent = view.code ?? '';
    for (const element of fields('link')) {
        if (view.url) {
            element.href = view.url;
            element.textContent = view.url;
        } else {
            element.removeAttribute('href');
            element.textContent = '';
        }
    }
    document.title = `${TAB_TITLES[view.state] ?? 'Share your page'} · bu-ble`;
    if (view.state === lastState) return;
    lastState = view.state;
    // Keyboard and screen reader users land on what changed. On first load the
    // button is already the first stop, so focus stays where the browser put it.
    if (view.state === 'ready') return;
    const heading = document.querySelector(`section[data-show~="${view.state}"]:not([hidden]) h2[tabindex]`);
    heading?.focus();
};

const launcher = createLauncher({
    hash: window.location.hash,
    request,
    openWindow: (url) => window.open(url, '_blank'),
    now: () => Date.now(),
    render,
    forgetHash: () => window.history.replaceState(null, '', window.location.pathname)
});

button.addEventListener('click', () => {
    if (CAN_REVIEW.includes(launcher.state)) launcher.review();
});
window.addEventListener('message', (event) => launcher.message(event));
window.addEventListener('pagehide', () => launcher.leaving());
window.addEventListener('beforeunload', (event) => {
    if (!launcher.shouldConfirmLeave()) return;
    event.preventDefault();
    event.returnValue = '';
});
window.setInterval(() => launcher.tick(), 500);
launcher.start();
