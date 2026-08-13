import type { Server } from 'node:http';
import request from 'supertest';

import { HttpLichessClient } from '../../oracle/src/lichess/http-client';
import { RateLimitedFetcher } from '../../oracle/src/lichess/rate-limit';
import { checkEligibility } from '../../oracle/src/rating/eligibility';
import { scoreGames } from '../../oracle/src/scoring/rules';
import { ErrorCode } from '../../oracle/src/errors';
import type { LichessGame } from '../../oracle/src/lichess/types';

import { createMockLichess } from '../src/app';

/**
 * The test this package exists to pass: the oracle's own client, unmodified, against this
 * server over a real socket.
 *
 * Everything else here checks that the mock does what it was told; this checks that what it
 * says is what the oracle can read. A fixture the consumer cannot parse is worse than no
 * fixture — it fails in the shape of a bug in the consumer.
 */

const PERF_RAPID = 3; // PerfType.RAPID, see contracts/pool/params.tolk

describe('the oracle reading the mock', () => {
    let server: Server;
    let baseUrl: string;
    let client: HttpLichessClient;
    let now: number;

    beforeEach(async () => {
        now = Math.floor(Date.now() / 1000);
        const { app } = createMockLichess({ scenario: 'gauntlet', now: () => now });

        server = await new Promise<Server>((resolve) => {
            const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
        });
        const address = server.address();
        if (address === null || typeof address === 'string') {
            throw new Error('the mock did not bind a port');
        }
        baseUrl = `http://127.0.0.1:${address.port}`;

        // No spacing and no cooldown: the policy is the oracle's business and is tested there,
        // and an honest 1000 ms gap would make this suite take minutes.
        client = new HttpLichessClient(
            baseUrl,
            new RateLimitedFetcher(
                { fetch, sleep: async () => undefined, now: () => Date.now() },
                { minIntervalMs: 0, maxRetries: 3, defaultCooldownMs: 0 },
            ),
        );
    });

    afterEach(async () => {
        await new Promise<void>((resolve) => server.close(() => resolve()));
    });

    const rules = { perfType: PERF_RAPID, minRating: 1000, maxRating: 1800, maxRatingDrop: 100 };

    const verdictFor = async (username: string) =>
        checkEligibility({
            user: await client.getUser(username),
            history: await client.getRatingHistory(username),
            rules,
            now,
        });

    it('lets an established player in', async () => {
        const verdict = await verdictFor('whitepawn');

        expect(verdict.eligible).toBe(true);
        expect(verdict.snapshot?.currentRating).toBe(1450);
        // A flat history anchors to the rating itself, so there is no drop to refuse.
        expect(verdict.snapshot?.referenceRating).toBe(1450);
    });

    it('refuses every account the gauntlet was built to have refused', async () => {
        const reasons = Object.fromEntries(
            await Promise.all(
                ['freshface', 'sandbagger', 'newcomer', 'closedaccount', 'flagged', 'beginner', 'grandmasterish'].map(
                    async (username) => {
                        const verdict = await verdictFor(username);
                        return [username, verdict.eligible ? 'eligible' : verdict.code];
                    },
                ),
            ),
        );

        expect(reasons).toEqual({
            freshface: ErrorCode.PROVISIONAL_RATING,
            sandbagger: ErrorCode.RATING_DROP_TOO_LARGE,
            newcomer: ErrorCode.NO_RATING_FOR_PERF,
            closedaccount: ErrorCode.ACCOUNT_CLOSED,
            flagged: ErrorCode.TOS_VIOLATION,
            beginner: ErrorCode.RATING_BELOW_MIN,
            grandmasterish: ErrorCode.RATING_ABOVE_MAX,
        });
    });

    it('says nothing at all about an account that is not there', async () => {
        await expect(client.getUser('ghost')).rejects.toMatchObject({ code: ErrorCode.NOT_FOUND });
    });

    it('streams a played session the scoring rules can count', async () => {
        const startsAt = now;
        const endsAt = now + 7200;

        await post('/_control/play', {
            player: 'whitepawn',
            results: ['win', 'win', 'draw', 'loss'],
            startAt: startsAt + 60,
            spacingSeconds: 600,
        });
        // Two roster members against each other: §3.1 counts neither of them.
        await post('/_control/games', {
            games: [{ white: 'whitepawn', black: 'blackrook', winner: 'white', at: startsAt + 3600 }],
        });

        const games: LichessGame[] = [];
        for await (const game of client.streamGames({
            username: 'whitepawn',
            since: startsAt,
            until: endsAt,
            perfType: 'rapid',
            rated: true,
        })) {
            games.push(game);
        }
        expect(games).toHaveLength(5);

        const card = scoreGames({
            lichessId: 'whitepawn',
            games,
            filter: {
                perfKey: 'rapid',
                clockInitial: 600,
                clockIncrement: 0,
                startsAt,
                endsAt,
                gameLimit: 20,
                poolLichessIds: new Set(['whitepawn', 'blackrook']),
            },
        });

        // Two wins and a draw on the doubled scale of §3.2. The loss is counted and worth
        // nothing, which is not the same as being rejected; the game against the other member
        // of the pool is the one that never entered the score at all.
        expect(card.points).toBe(5);
        expect(card.counted).toHaveLength(4);
        expect(card.rejected).toEqual({ opponent_in_pool: 1 });
    });

    it('survives the rate limiting it is told to imitate', async () => {
        await post('/_control/fault', { status: 429, times: 2, path: '/api/user', retryAfter: 0 });

        // The client retries a 429 by contract; what the mock has to get right is the status
        // and the header, and a mock that could not produce them would leave that untested.
        const user = await client.getUser('whitepawn');
        expect(user.username).toBe('whitepawn');

        await post('/_control/fault', { status: 429, times: 10, path: '/api/user', retryAfter: 0 });
        await expect(client.getUser('whitepawn')).rejects.toMatchObject({
            code: ErrorCode.LICHESS_RATE_LIMITED,
        });
    });

    async function post(path: string, body: unknown): Promise<void> {
        await request(baseUrl).post(path).send(body as object).expect(200);
    }
});
