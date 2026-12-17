import { spawn } from 'node:child_process';
import path from 'node:path';

/** Only ever the share page this process serves. */
const SHARE_PAGE = /^http:\/\/127\.0\.0\.1:[0-9]{4,5}\/#[A-Za-z0-9_-]{43}$/;

/**
 * The system's own "open this link" program, called directly with the link as
 * one argument: no shell, so nothing in it is interpreted.
 */
export const browserCommand = (url, platform = process.platform, env = process.env) => {
    if (!SHARE_PAGE.test(url)) throw new Error('Refusing to open anything but the local share page.');
    if (platform === 'win32') {
        const root = /^[A-Za-z]:\\[^"<>|?*]*$/.test(env.SystemRoot ?? '') ? env.SystemRoot : 'C:\\Windows';
        return { file: path.win32.join(root, 'System32', 'rundll32.exe'), args: ['url.dll,FileProtocolHandler', url] };
    }
    if (platform === 'darwin') return { file: '/usr/bin/open', args: [url] };
    return { file: 'xdg-open', args: [url] };
};

/**
 * Ask the system to open the share page in the default browser. True when the
 * opener started and did not report a failure within `waitMs`. It cannot know
 * whether a tab really appeared: the caller prints the link if no tab
 * claims it soon.
 */
export const openBrowser = (url, { spawnImpl = spawn, platform = process.platform, env = process.env, waitMs = 2_000 } = {}) =>
    new Promise((resolve) => {
        let command;
        try {
            command = browserCommand(url, platform, env);
        } catch {
            resolve(false);
            return;
        }
        let child;
        try {
            child = spawnImpl(command.file, command.args, {
                stdio: 'ignore',
                shell: false,
                windowsHide: true,
                detached: platform !== 'win32'
            });
        } catch {
            resolve(false);
            return;
        }
        let done = false;
        let timer;
        const settle = (value) => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            child.unref?.();
            resolve(value);
        };
        timer = setTimeout(() => settle(true), waitMs);
        child.once('error', () => settle(false));
        // rundll32, open and xdg-open hand the link over and exit; a failure is a nonzero code.
        child.once('exit', (code) => settle(code === 0));
    });
