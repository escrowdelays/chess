import { ErrorCode, OracleError } from '../errors';

/**
 * Lichess asks API clients to make one request at a time and to back off on `429`; the
 * penalty for ignoring that is an IP ban, which for this project means the oracle silently
 * stops being able to score anything.
 *
 * So every call goes through one queue. Requests are serialized, spaced by at least
 * `minIntervalMs`, and a `429` puts the whole queue to sleep for `Retry-After` — because the
 * limit is per client, not per request, letting the next call through immediately would just
 * collect another `429`.
 */
export type RateLimitOptions = {
    /** Minimum gap between the end of one request and the start of the next. */
    minIntervalMs: number;
    /** How many times a `429` or a 5xx is retried before the call fails. */
    maxRetries: number;
    /** Used when a `429` arrives without a usable `Retry-After` header. */
    defaultCooldownMs: number;
};

export const defaultRateLimitOptions: RateLimitOptions = {
    minIntervalMs: 1_000,
    maxRetries: 3,
    defaultCooldownMs: 60_000,
};

export type Fetcher = (url: string, init?: RequestInit) => Promise<Response>;

export type RateLimitDeps = {
    fetch: Fetcher;
    sleep: (ms: number) => Promise<void>;
    now: () => number;
};

export const realSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Serializes requests to one host and applies the back-off policy above.
 *
 * Retries are only ever applied to requests that are safe to repeat: a `429` means the
 * request never ran, and the only non-idempotent call in this service (the token exchange)
 * opts out through `retry: false`, since a code that has already been spent must not be
 * spent again.
 */
export class RateLimitedFetcher {
    private queue: Promise<unknown> = Promise.resolve();
    /** null until the first request completes; a plain 0 would be a real timestamp to a fake clock. */
    private lastFinishedAt: number | null = null;

    constructor(
        private readonly deps: RateLimitDeps,
        private readonly options: RateLimitOptions = defaultRateLimitOptions,
    ) {}

    async fetch(url: string, init: RequestInit = {}, opts: { retry?: boolean } = {}): Promise<Response> {
        const run = this.queue.then(
            () => this.execute(url, init, opts.retry ?? true),
            () => this.execute(url, init, opts.retry ?? true),
        );
        // The queue must survive a failing request, so it tracks completion rather than value.
        this.queue = run.then(
            () => undefined,
            () => undefined,
        );
        return run;
    }

    private async execute(url: string, init: RequestInit, retry: boolean): Promise<Response> {
        const attempts = retry ? this.options.maxRetries + 1 : 1;

        for (let attempt = 1; ; attempt++) {
            await this.waitForSlot();

            let response: Response;
            try {
                response = await this.deps.fetch(url, init);
            } catch (cause) {
                this.lastFinishedAt = this.deps.now();
                if (attempt >= attempts) {
                    throw OracleError.upstream(ErrorCode.LICHESS_UNAVAILABLE, `Lichess request failed: ${url}`, {
                        cause: String(cause),
                    });
                }
                await this.deps.sleep(this.options.defaultCooldownMs);
                continue;
            }
            this.lastFinishedAt = this.deps.now();

            const isRetryable = response.status === 429 || response.status >= 500;
            if (!isRetryable) {
                return response;
            }
            if (attempt >= attempts) {
                if (response.status === 429) {
                    throw OracleError.upstream(ErrorCode.LICHESS_RATE_LIMITED, 'Lichess is rate limiting the oracle');
                }
                return response;
            }

            await this.deps.sleep(this.cooldownFor(response));
        }
    }

    private async waitForSlot(): Promise<void> {
        if (this.lastFinishedAt === null) {
            return;
        }
        const idleFor = this.deps.now() - this.lastFinishedAt;
        if (idleFor < this.options.minIntervalMs) {
            await this.deps.sleep(this.options.minIntervalMs - idleFor);
        }
    }

    private cooldownFor(response: Response): number {
        const header = response.headers.get('retry-after');
        const seconds = header === null ? NaN : Number(header);
        return Number.isFinite(seconds) && seconds > 0 ? seconds * 1_000 : this.options.defaultCooldownMs;
    }
}
