import type { NextFunction, Request, Response } from 'express';

import { ErrorCode, OracleError } from '../errors';

/**
 * A fixed window per client on the endpoints that reach out to Lichess.
 *
 * Not a security boundary — it protects the one resource this service cannot replace, its
 * standing with the Lichess API. Anyone may ask whether an address is eligible for a pool, and
 * each such question costs two upstream requests, so an unthrottled endpoint hands a stranger
 * the ability to get the oracle rate limited out of the tournament it is supposed to score.
 */
export function rateLimit(options: { perMinute: number; nowMs: () => number }) {
    const windows = new Map<string, { count: number; startedAt: number }>();
    const windowMs = 60_000;

    return (req: Request, _res: Response, next: NextFunction) => {
        const now = options.nowMs();
        const key = req.ip ?? 'unknown';

        const current = windows.get(key);
        if (!current || now - current.startedAt >= windowMs) {
            windows.set(key, { count: 1, startedAt: now });
            pruneStale(windows, now, windowMs);
            next();
            return;
        }

        current.count += 1;
        if (current.count > options.perMinute) {
            next(
                new OracleError(
                    ErrorCode.TOO_MANY_REQUESTS,
                    429,
                    `More than ${options.perMinute} requests per minute from one client`,
                ),
            );
            return;
        }
        next();
    };
}

function pruneStale(windows: Map<string, { count: number; startedAt: number }>, now: number, windowMs: number): void {
    for (const [key, window] of windows) {
        if (now - window.startedAt >= windowMs) {
            windows.delete(key);
        }
    }
}
