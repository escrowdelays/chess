export type LogFields = Record<string, unknown>;

export interface Logger {
    info(message: string, fields?: LogFields): void;
    warn(message: string, fields?: LogFields): void;
    error(message: string, fields?: LogFields): void;
}

/** One JSON object per line: greppable, and the same shape whether it ends up in a file or a pod log. */
export function createLogger(stream: { write(line: string): void } = process.stdout): Logger {
    const emit = (level: string, message: string, fields?: LogFields) => {
        stream.write(`${JSON.stringify({ at: new Date().toISOString(), level, message, ...fields })}\n`);
    };

    return {
        info: (message, fields) => emit('info', message, fields),
        warn: (message, fields) => emit('warn', message, fields),
        error: (message, fields) => emit('error', message, fields),
    };
}

export const silentLogger: Logger = {
    info: () => {},
    warn: () => {},
    error: () => {},
};
