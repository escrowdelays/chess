import { log, sleep } from './log';

/**
 * Reads the chain again when the endpoint drops the call.
 *
 * Toncenter in testnet does not fail gracefully — it drops calls in bursts, and a burst lasting
 * half a minute is ordinary. A run makes hundreds of reads over a quarter of an hour, so without
 * this a scenario dies of a network hiccup somewhere in the middle, having already paid into a
 * pool it will now never look at again. A read that failed changed nothing, so repeating it is
 * free — which is exactly what is not true of a send, and why sends do not come through here.
 *
 * The budget is a length of time and not a count of attempts, because what has to be outlasted
 * is an outage, and an outage has a duration.
 */
export async function readAgain<T>(
    what: string,
    run: () => Promise<T>,
    forMs = 120_000,
    worthRepeating: (error: unknown) => boolean = () => true,
): Promise<T> {
    const until = Date.now() + forMs;
    let attempt = 0;
    let last: unknown;

    while (Date.now() < until) {
        try {
            return await run();
        } catch (cause) {
            if (!worthRepeating(cause)) {
                throw cause;
            }
            last = cause;
            attempt += 1;
            // Long enough to outlast a rate limit, short enough that a poll stays a poll.
            await sleep(Math.min(1_000 * attempt, 5_000));
        }
    }

    throw new Error(`Gave up reading ${what} after ${Math.round(forMs / 1000)}s: ${reasonOf(last)}`);
}

/**
 * The same read inside a loop that is already waiting for something else.
 *
 * A poll that cannot reach the network has not learned that the thing it waits for has not
 * happened — it has learned nothing. The loop's own deadline is the real bound, so a failed
 * read is worth one line in the log and nothing more.
 */
export async function peek<T>(what: string, run: () => Promise<T>): Promise<T | null> {
    try {
        return await run();
    } catch (cause) {
        log.warn(`could not read ${what}, still waiting: ${reasonOf(cause)}`);
        return null;
    }
}

export function reasonOf(error: unknown): string {
    if (error instanceof Error) {
        return error.message.slice(0, 160);
    }
    return String(error).slice(0, 160);
}
