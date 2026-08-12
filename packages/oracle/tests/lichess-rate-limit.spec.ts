import { ErrorCode } from '../src/errors';
import { HttpLichessClient } from '../src/lichess/http-client';
import { RateLimitedFetcher } from '../src/lichess/rate-limit';

/**
 * Lichess bans by IP for hammering its API, and an oracle that cannot read Lichess cannot
 * score a pool — so the back-off policy is load-bearing infrastructure, not politeness.
 * A fake clock keeps these tests instant: nothing here actually waits.
 */
class FakeClock {
    private current = 0;
    readonly slept: number[] = [];

    now = (): number => this.current;

    sleep = async (ms: number): Promise<void> => {
        this.slept.push(ms);
        this.current += ms;
    };

    advance(ms: number): void {
        this.current += ms;
    }
}

const jsonResponse = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });

describe('talking to Lichess', () => {
    it('waits out a 429 for as long as Retry-After says, then retries', async () => {
        const clock = new FakeClock();
        const responses = [jsonResponse({}, 429, { 'Retry-After': '30' }), jsonResponse({ id: 'alice' })];
        const fetcher = new RateLimitedFetcher(
            { fetch: async () => responses.shift()!, sleep: clock.sleep, now: clock.now },
            { minIntervalMs: 0, maxRetries: 3, defaultCooldownMs: 60_000 },
        );

        const user = await new HttpLichessClient('https://lichess.org', fetcher).getUser('alice');

        expect(user.id).toBe('alice');
        expect(clock.slept).toEqual([30_000]);
    });

    it('falls back to a fixed cooldown when the 429 carries no Retry-After', async () => {
        const clock = new FakeClock();
        const responses = [jsonResponse({}, 429), jsonResponse({ id: 'alice' })];
        const fetcher = new RateLimitedFetcher(
            { fetch: async () => responses.shift()!, sleep: clock.sleep, now: clock.now },
            { minIntervalMs: 0, maxRetries: 3, defaultCooldownMs: 60_000 },
        );

        await new HttpLichessClient('https://lichess.org', fetcher).getUser('alice');

        expect(clock.slept).toEqual([60_000]);
    });

    it('gives up rather than hammering, and says why', async () => {
        const clock = new FakeClock();
        const fetcher = new RateLimitedFetcher(
            { fetch: async () => jsonResponse({}, 429), sleep: clock.sleep, now: clock.now },
            { minIntervalMs: 0, maxRetries: 2, defaultCooldownMs: 1_000 },
        );

        await expect(new HttpLichessClient('https://lichess.org', fetcher).getUser('alice')).rejects.toMatchObject({
            code: ErrorCode.LICHESS_RATE_LIMITED,
        });
        expect(clock.slept).toHaveLength(2);
    });

    it('keeps at least one interval between requests', async () => {
        const clock = new FakeClock();
        const startedAt: number[] = [];
        const fetcher = new RateLimitedFetcher(
            {
                fetch: async () => {
                    startedAt.push(clock.now());
                    return jsonResponse({ id: 'alice' });
                },
                sleep: clock.sleep,
                now: clock.now,
            },
            { minIntervalMs: 1_000, maxRetries: 0, defaultCooldownMs: 1_000 },
        );
        const client = new HttpLichessClient('https://lichess.org', fetcher);

        await Promise.all([client.getUser('alice'), client.getUser('bob'), client.getUser('carol')]);

        expect(startedAt).toEqual([0, 1_000, 2_000]);
    });

    it('runs requests one at a time even when they are asked for at once', async () => {
        const clock = new FakeClock();
        const order: string[] = [];
        let inFlight = 0;
        const fetcher = new RateLimitedFetcher(
            {
                fetch: async (url) => {
                    inFlight += 1;
                    expect(inFlight).toBe(1);
                    order.push(url);
                    await Promise.resolve();
                    inFlight -= 1;
                    return jsonResponse({ id: 'x' });
                },
                sleep: clock.sleep,
                now: clock.now,
            },
            { minIntervalMs: 0, maxRetries: 0, defaultCooldownMs: 0 },
        );
        const client = new HttpLichessClient('https://lichess.org', fetcher);

        await Promise.all([client.getUser('a'), client.getUser('b')]);

        expect(order).toEqual(['https://lichess.org/api/user/a', 'https://lichess.org/api/user/b']);
    });

    it('never retries a token exchange: an authorization code is single-use', async () => {
        const clock = new FakeClock();
        let attempts = 0;
        const fetcher = new RateLimitedFetcher(
            {
                fetch: async () => {
                    attempts += 1;
                    return jsonResponse({}, 429, { 'Retry-After': '1' });
                },
                sleep: clock.sleep,
                now: clock.now,
            },
            { minIntervalMs: 0, maxRetries: 3, defaultCooldownMs: 1_000 },
        );

        await expect(
            new HttpLichessClient('https://lichess.org', fetcher).exchangeCode({
                code: 'code-1',
                codeVerifier: 'verifier',
                redirectUri: 'http://localhost:8787/auth/lichess/callback',
                clientId: 'chesscrow-oracle',
            }),
        ).rejects.toBeDefined();
        expect(attempts).toBe(1);
    });

    it('reports a closed account lookup as not found rather than as an outage', async () => {
        const clock = new FakeClock();
        const fetcher = new RateLimitedFetcher(
            { fetch: async () => new Response('', { status: 404 }), sleep: clock.sleep, now: clock.now },
            { minIntervalMs: 0, maxRetries: 0, defaultCooldownMs: 0 },
        );

        await expect(new HttpLichessClient('https://lichess.org', fetcher).getUser('ghost')).rejects.toMatchObject({
            code: ErrorCode.NOT_FOUND,
        });
    });

    it('sends the token exchange as the form Lichess expects', async () => {
        const clock = new FakeClock();
        let seen: { url: string; init?: RequestInit } | null = null;
        const fetcher = new RateLimitedFetcher(
            {
                fetch: async (url, init) => {
                    seen = { url, init };
                    return jsonResponse({ token_type: 'Bearer', access_token: 'lio_x', expires_in: 31_536_000 });
                },
                sleep: clock.sleep,
                now: clock.now,
            },
            { minIntervalMs: 0, maxRetries: 0, defaultCooldownMs: 0 },
        );

        const token = await new HttpLichessClient('https://lichess.org', fetcher).exchangeCode({
            code: 'code-1',
            codeVerifier: 'verifier',
            redirectUri: 'http://localhost:8787/auth/lichess/callback',
            clientId: 'chesscrow-oracle',
        });

        const request = seen as unknown as { url: string; init: { method: string; body: string } };
        expect(token.access_token).toBe('lio_x');
        expect(request.url).toBe('https://lichess.org/api/token');
        expect(request.init.method).toBe('POST');
        expect(Object.fromEntries(new URLSearchParams(request.init.body))).toEqual({
            grant_type: 'authorization_code',
            code: 'code-1',
            code_verifier: 'verifier',
            redirect_uri: 'http://localhost:8787/auth/lichess/callback',
            client_id: 'chesscrow-oracle',
        });
    });
});
