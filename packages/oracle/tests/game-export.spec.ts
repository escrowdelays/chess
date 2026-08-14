import { ErrorCode } from '../src/errors';
import { HttpLichessClient, USER_AGENT } from '../src/lichess/http-client';
import { readNdjson } from '../src/lichess/ndjson';
import { RateLimitedFetcher } from '../src/lichess/rate-limit';
import type { LichessGame } from '../src/lichess/types';
import { ndjsonOf, poolGame } from './helpers/games';

/**
 * The transport half of scoring: turning a throttled ndjson stream into game objects.
 *
 * Nothing here reaches the network. `Response` is built over a string or a stream, which is
 * exactly what `fetch` hands back, so the parser is exercised against the same interface it
 * meets in production.
 */

const clock = { sleep: async () => undefined, now: () => 0 };

function clientOver(fetch: (url: string, init?: RequestInit) => Promise<Response>) {
    const seen: string[] = [];
    const sent: RequestInit[] = [];
    const fetcher = new RateLimitedFetcher(
        {
            fetch: (url, init) => {
                seen.push(url);
                sent.push(init ?? {});
                return fetch(url, init);
            },
            ...clock,
        },
        { minIntervalMs: 0, maxRetries: 0, defaultCooldownMs: 0 },
    );
    return { client: new HttpLichessClient('https://lichess.org', fetcher), seen, sent };
}

const headersOf = (init: RequestInit): Record<string, string> => (init.headers ?? {}) as Record<string, string>;

const collect = async (games: AsyncIterable<LichessGame>): Promise<LichessGame[]> => {
    const out: LichessGame[] = [];
    for await (const game of games) {
        out.push(game);
    }
    return out;
};

describe('reading newline delimited JSON', () => {
    it('yields one object per line, whether or not the body ends with a newline', async () => {
        const games = [
            poolGame({ id: 'a', white: 'alice', black: 'dave', at: 1_800_000_000, winner: 'white' }),
            poolGame({ id: 'b', white: 'erin', black: 'alice', at: 1_800_003_600 }),
        ];

        const withTrailing = await collect(readNdjson<LichessGame>(new Response(`${ndjsonOf(games)}\n`), 'test'));
        const without = await collect(readNdjson<LichessGame>(new Response(ndjsonOf(games)), 'test'));

        expect(withTrailing.map((game) => game.id)).toEqual(['a', 'b']);
        expect(without.map((game) => game.id)).toEqual(['a', 'b']);
    });

    it('reassembles an object split across chunks', async () => {
        const game = poolGame({ id: 'split', white: 'alice', black: 'dave', at: 1_800_000_000, winner: 'white' });
        const text = JSON.stringify(game);
        const stream = new ReadableStream<Uint8Array>({
            start(controller) {
                const encoder = new TextEncoder();
                controller.enqueue(encoder.encode(text.slice(0, 17)));
                controller.enqueue(encoder.encode(text.slice(17)));
                controller.close();
            },
        });

        const read = await collect(readNdjson<LichessGame>(new Response(stream), 'test'));

        expect(read).toEqual([game]);
    });

    it('skips the blank lines Lichess sends to keep a stream alive', async () => {
        const game = poolGame({ id: 'a', white: 'alice', black: 'dave', at: 1_800_000_000, winner: 'white' });

        const read = await collect(readNdjson<LichessGame>(new Response(`\n\n${JSON.stringify(game)}\n\n`), 'test'));

        expect(read).toHaveLength(1);
    });

    it('names the endpoint when a line is not JSON', async () => {
        const games = readNdjson<LichessGame>(new Response('{"id":"ok"}\nnot json\n'), '/api/games/user/alice');

        await expect(collect(games)).rejects.toMatchObject({ code: ErrorCode.LICHESS_UNAVAILABLE });
    });

    it('closes the connection when the reader stops early', async () => {
        let cancelled = false;
        const stream = new ReadableStream<Uint8Array>({
            start(controller) {
                const encoder = new TextEncoder();
                for (let index = 0; index < 5; index++) {
                    controller.enqueue(encoder.encode(`{"id":"g${index}"}\n`));
                }
                controller.close();
            },
            cancel() {
                cancelled = true;
            },
        });

        for await (const _ of readNdjson<{ id: string }>(new Response(stream), 'test')) {
            break;
        }

        expect(cancelled).toBe(true);
    });
});

describe('the game export request', () => {
    it('asks for the window oldest first, and drops everything scoring does not read', async () => {
        const { client, seen } = clientOver(async () => new Response('', { status: 200 }));

        await collect(
            client.streamGames({
                username: 'Alice',
                since: 1_800_000_000,
                until: 1_801_000_000,
                perfType: 'blitz',
                rated: true,
            }),
        );

        const url = new URL(seen[0]);
        expect(url.pathname).toBe('/api/games/user/Alice');
        expect(url.searchParams.get('sort')).toBe('dateAsc');
        expect(url.searchParams.get('perfType')).toBe('blitz');
        expect(url.searchParams.get('rated')).toBe('true');
        expect(url.searchParams.get('moves')).toBe('false');
        expect(url.searchParams.get('since')).toBe('1800000000000');
        // Padded past `endsAt`: a game started inside the window may finish after it, and the
        // window that decides is the one applied to `createdAt` in the scoring rules.
        expect(Number(url.searchParams.get('until'))).toBeGreaterThan(1_801_000_000_000);
    });

    it('says who is asking, because Lichess answers an anonymous export with a 404', async () => {
        const { client, sent } = clientOver(async () => new Response('', { status: 200 }));

        await collect(client.streamGames({ username: 'alice', since: 0, until: 1 }));

        // A refusal that names no account is what this looks like from the inside, so the
        // check has to be on the request: by the time the answer arrives it reads as a player
        // who deleted their account, and scoring goes on to publish a zero for them.
        expect(headersOf(sent[0])['User-Agent']).toBe(USER_AGENT);
    });

    it('names itself on the calls a permit is issued from as well', async () => {
        const { client, sent } = clientOver(async () => new Response('{}', { status: 200 }));

        await client.getUser('alice');
        await client.getRatingHistory('alice');

        expect(sent.map((init) => headersOf(init)['User-Agent'])).toEqual([USER_AGENT, USER_AGENT]);
    });

    it('reports an account that no longer exists as not found, not as an outage', async () => {
        const { client } = clientOver(async () => new Response('', { status: 404 }));

        await expect(
            collect(client.streamGames({ username: 'ghost', since: 0, until: 1 })),
        ).rejects.toMatchObject({ code: ErrorCode.NOT_FOUND });
    });

    it('waits out a 429 and then reads the games', async () => {
        const games = [poolGame({ id: 'a', white: 'alice', black: 'dave', at: 1_800_000_000, winner: 'white' })];
        const slept: number[] = [];
        const responses = [
            new Response('', { status: 429, headers: { 'Retry-After': '12' } }),
            new Response(ndjsonOf(games)),
        ];
        const fetcher = new RateLimitedFetcher(
            {
                fetch: async () => responses.shift()!,
                sleep: async (ms) => void slept.push(ms),
                now: () => 0,
            },
            { minIntervalMs: 0, maxRetries: 3, defaultCooldownMs: 60_000 },
        );

        const read = await collect(
            new HttpLichessClient('https://lichess.org', fetcher).streamGames({
                username: 'alice',
                since: 0,
                until: 1,
            }),
        );

        expect(slept).toEqual([12_000]);
        expect(read.map((game) => game.id)).toEqual(['a']);
    });
});
