import { ErrorCode, OracleError } from '../errors';

/**
 * Reads a newline-delimited JSON body one object at a time.
 *
 * Lichess serves the game export as a stream and throttles it — twenty games a second for an
 * anonymous client — so a fortnight of blitz arrives over tens of seconds. Parsing it as it
 * arrives is what lets the caller stop at the pool's game limit instead of waiting for the
 * whole history of a player who has one.
 *
 * Abandoning the loop early cancels the body, which is the point: without it the connection
 * would stay open until Lichess finished sending games nobody is going to look at.
 */
export async function* readNdjson<T>(response: Response, what: string): AsyncGenerator<T> {
    if (!response.body) {
        return;
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    const parse = (line: string): T => {
        try {
            return JSON.parse(line) as T;
        } catch (cause) {
            throw OracleError.upstream(ErrorCode.LICHESS_UNAVAILABLE, `Lichess sent a malformed line for ${what}`, {
                cause: String(cause),
                line: line.slice(0, 200),
            });
        }
    };

    try {
        for (;;) {
            const { done, value } = await reader.read();
            if (done) {
                break;
            }
            buffer += decoder.decode(value, { stream: true });

            for (let newline = buffer.indexOf('\n'); newline >= 0; newline = buffer.indexOf('\n')) {
                const line = buffer.slice(0, newline).trim();
                buffer = buffer.slice(newline + 1);
                if (line) {
                    yield parse(line);
                }
            }
        }

        // A stream that does not end with a newline still has one object left in the buffer.
        const tail = (buffer + decoder.decode()).trim();
        if (tail) {
            yield parse(tail);
        }
    } finally {
        await reader.cancel().catch(() => undefined);
    }
}
