/**
 * A failure the person can act on. `code` is stable and goes into JSON results;
 * `message` is a plain sentence that never contains a local path or page source.
 */
export class CliError extends Error {
    constructor(code, message, { exitCode = 1 } = {}) {
        super(message);
        this.name = 'CliError';
        this.code = code;
        this.exitCode = exitCode;
    }
}

export const usageError = (message) => new CliError('usage', message, { exitCode: 2 });
