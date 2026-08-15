import { Address } from '@ton/core';
import { keyPairFromSeed } from '@ton/crypto';
import request from 'supertest';

import { PoolState } from '../src/chain/contract-wrappers';
import { ErrorCode } from '../src/errors';
import { buildApp } from '../src/http/app';
import { LinkingService } from '../src/links/service';
import { MemoryLinkStore } from '../src/links/store';
import { silentLogger } from '../src/logger';
import { MemorySeatLedger } from '../src/permits/ledger';
import { PermitService } from '../src/permits/service';
import { PoolDirectory } from '../src/pools/directory';
import { DAY_SECONDS } from '../src/rating/anchor';
import { ScoringService } from '../src/scoring/service';
import { poolGame } from './helpers/games';
import { blitzUser, historyEntry, StubLichessClient } from './helpers/lichess';
import {
    addressOf,
    poolSnapshot,
    StubPoolReader,
    StubPoolWriter,
    type ParticipantInput,
} from './helpers/pool';
import { PROOF_RULES, testWallet } from './helpers/wallet';

const oracleKeys = keyPairFromSeed(Buffer.alloc(32, 7));
const NOW = 1_800_000_000;
// A real wallet, because starting a login now means signing a challenge with its key.
const PLAYER_WALLET = testWallet(1, 'v4', NOW);
const PLAYER = PLAYER_WALLET.address;
const POOL = addressOf(7);

function setup(
    options: {
        webAppUrl?: string;
        corsOrigins?: string[];
        requestsPerMinute?: number;
        state?: number;
        adminToken?: string;
        /** Seats in the pool, each with its Lichess account already bound to its wallet. */
        participants?: ParticipantInput[];
        /** The tournament window. The default is a pool whose registration is still open. */
        startsAt?: number;
        endsAt?: number;
        /** Pools the list should know about beyond the ones a permit was signed for. */
        watchPools?: Address[];
        poolListTtlSeconds?: number;
    } = {},
) {
    const lichess = new StubLichessClient();
    lichess.addUser(blitzUser({ id: 'alice', rating: 1500 }), [
        historyEntry('Blitz', [[NOW - 80 * DAY_SECONDS, 1520]]),
    ]);
    lichess.addCode('code-1', 'alice');

    const participants = options.participants ?? [];
    const reader = new StubPoolReader();
    reader.add(
        poolSnapshot({
            address: POOL,
            state: options.state ?? PoolState.REGISTRATION,
            participants,
            config: {
                oraclePublicKey: BigInt(`0x${oracleKeys.publicKey.toString('hex')}`),
                registrationDeadline: NOW + 3600,
                startsAt: options.startsAt ?? NOW + 3600,
                endsAt: options.endsAt ?? NOW + 10800,
            },
        }),
    );

    const store = new MemoryLinkStore(
        participants.map((entry) => ({
            tonAddress: entry.address.toRawString(),
            lichessId: entry.lichessId,
            username: entry.lichessId,
            linkedAt: NOW,
        })),
    );
    const now = () => NOW;
    const linking = new LinkingService(
        { store, lichess, now },
        {
            lichessBaseUrl: 'https://lichess.org',
            clientId: 'chesscrow-oracle',
            redirectUri: 'http://localhost:8787/auth/lichess/callback',
            sessionTtlSeconds: 600,
            proof: PROOF_RULES,
        },
    );
    const ledger = new MemorySeatLedger();
    const permits = new PermitService(
        { reader, links: linking, lichess, now, oracleKeys, ledger },
        { ttlSeconds: 900 },
    );

    const writer = new StubPoolWriter();
    const scoring = new ScoringService(
        { reader, writer, links: store, ledger, lichess, now, sleep: async () => undefined, logger: silentLogger },
        { chunkSize: 25, settleAttempts: 3, settleIntervalMs: 1_000, standingsTtlSeconds: 300 },
    );

    // The list is driven off the seat ledger, so a pool appears in it once somebody is cleared
    // for it; `WATCH_POOLS` is how a test puts one there without issuing a permit.
    const pools = new PoolDirectory(
        { reader, ledger, now, logger: silentLogger },
        { ttlSeconds: options.poolListTtlSeconds ?? 60, extraPools: options.watchPools ?? [] },
    );

    const app = buildApp({
        linking,
        permits,
        scoring,
        pools,
        oraclePublicKey: oracleKeys.publicKey,
        oracleWalletAddress: writer.address,
        tonProofDomains: PROOF_RULES.allowedDomains,
        logger: silentLogger,
        webAppUrl: options.webAppUrl,
        corsOrigins: options.corsOrigins,
        requestsPerMinute: options.requestsPerMinute ?? 100,
        adminToken: options.adminToken,
    });

    return { app, lichess, linking, store, ledger, reader, writer };
}

/**
 * A `/links/start` body for the player, with the challenge taken from the service directly.
 *
 * In a browser the challenge comes from `POST /links/challenge`; taking it in process keeps the
 * tests below to one HTTP call per start, which matters where the throttle is counting.
 */
function startFor(linking: LinkingService, wallet = PLAYER_WALLET) {
    const challenge = linking.challenge();
    return { tonAddress: wallet.address.toString(), proof: wallet.proofFor(challenge.payload) };
}

/** Walks the OAuth flow the way a browser would, and returns the resulting binding. */
async function linkAlice(app: ReturnType<typeof setup>['app'], linking: LinkingService) {
    const started = await request(app).post('/links/start').send(startFor(linking)).expect(200);
    return request(app)
        .get('/auth/lichess/callback')
        .query({ code: 'code-1', state: started.body.state })
        .expect(200);
}

describe('GET /health', () => {
    it('publishes the key and the address pools must be created with', async () => {
        const { app, writer } = setup();

        const response = await request(app).get('/health').expect(200);

        expect(response.body).toEqual({
            status: 'ok',
            oraclePublicKey: oracleKeys.publicKey.toString('hex'),
            oracleAddress: writer.address.toString(),
            tonProofDomains: PROOF_RULES.allowedDomains,
        });
    });
});

describe('the scoring endpoints', () => {
    const TOKEN = 'a-sufficiently-long-admin-token';

    it('are not routed at all when no token is configured', async () => {
        const { app } = setup();

        const response = await request(app).get(`/pools/${POOL.toString()}/results`).expect(404);

        expect(response.body.error).toBe(ErrorCode.NOT_FOUND);
    });

    it('refuse a caller without the token', async () => {
        const { app } = setup({ adminToken: TOKEN });

        await request(app).get(`/pools/${POOL.toString()}/results`).expect(403);
        await request(app)
            .get(`/pools/${POOL.toString()}/results`)
            .set('Authorization', 'Bearer not-the-admin-token!')
            .expect(403);
    });

    it('score a pool on request without writing anything to the chain', async () => {
        const { app, writer } = setup({ adminToken: TOKEN, state: PoolState.AWAITING_RESULTS });

        const response = await request(app)
            .get(`/pools/${POOL.toString()}/results`)
            .set('Authorization', `Bearer ${TOKEN}`)
            .expect(200);

        expect(response.body).toMatchObject({ totalPoints: 0, scores: [], unresolved: [] });
        expect(writer.chunks).toHaveLength(0);
    });
});

describe('GET /pools', () => {
    it('lists what the oracle knows about, with the two flags a client branches on', async () => {
        const { app } = setup({ watchPools: [POOL] });

        const response = await request(app).get('/pools').expect(200);

        expect(response.body).toMatchObject({ computedAt: NOW, unreachable: [] });
        expect(response.body.pools).toEqual([
            expect.objectContaining({
                address: POOL.toString(),
                state: 'registration',
                participantCount: 0,
                maxParticipants: 4,
                pot: '0',
                buyIn: '100000000',
                registrationDeadline: NOW + 3600,
                startsAt: NOW + 3600,
                endsAt: NOW + 10800,
                settled: false,
                open: true,
            }),
        ]);
    });

    it('keeps a finished pool in the list, marked, and out of the open one', async () => {
        const { app } = setup({ watchPools: [POOL], state: PoolState.FINALIZED });

        const all = await request(app).get('/pools').expect(200);
        const open = await request(app).get('/pools').query({ open: '1' }).expect(200);

        expect(all.body.pools).toHaveLength(1);
        expect(all.body.pools[0]).toMatchObject({ state: 'finalized', settled: true, open: false });
        expect(open.body.pools).toEqual([]);
    });

    it('refuses a filter it does not understand instead of ignoring it', async () => {
        // Answering the whole list to `?open=maybe` would look like an answer to the question.
        const { app } = setup({ watchPools: [POOL] });

        const response = await request(app).get('/pools').query({ open: 'maybe' }).expect(400);

        expect(response.body.error).toBe(ErrorCode.BAD_REQUEST);
    });

    it('answers an empty list, not an error, for an oracle nobody has used yet', async () => {
        const { app } = setup();

        const response = await request(app).get('/pools').expect(200);

        expect(response.body.pools).toEqual([]);
    });

    it('reads the chain once for the whole TTL, however many times it is asked', async () => {
        const { app, reader } = setup({ watchPools: [POOL] });

        for (let attempt = 0; attempt < 4; attempt++) {
            await request(app).get('/pools').expect(200);
        }

        expect(reader.reads).toHaveLength(1);
    });
});

/**
 * The one endpoint players read during a tournament, and the only public one that costs
 * Lichess requests. Two things are checked: that it says the same thing the admin report says,
 * and that it cannot be used to spend the quota the report depends on.
 */
describe('GET /pools/:pool/standings', () => {
    const TOKEN = 'a-sufficiently-long-admin-token';
    const BRUNO = addressOf(11);
    const CARLA = addressOf(12);
    const PLAYERS: ParticipantInput[] = [
        { address: BRUNO, lichessId: 'bruno' },
        { address: CARLA, lichessId: 'carla' },
    ];

    /** A pool halfway through its window, which is the state this endpoint exists for. */
    const live = (extra: Parameters<typeof setup>[0] = {}) => {
        const context = setup({
            state: PoolState.RUNNING,
            participants: PLAYERS,
            startsAt: NOW - 3600,
            endsAt: NOW + 3600,
            ...extra,
        });
        context.lichess.addGames('bruno', [
            poolGame({ white: 'bruno', black: 'dave', at: NOW - 3000, winner: 'white' }),
            poolGame({ id: 'b2', white: 'erin', black: 'bruno', at: NOW - 2400 }),
        ]);
        context.lichess.addGames('carla', []);
        return context;
    };

    it('shows the table, how old it is, and that it is not final', async () => {
        const { app } = live();

        const response = await request(app).get(`/pools/${POOL.toString()}/standings`).expect(200);

        expect(response.body).toMatchObject({
            provisional: true,
            computedAt: NOW,
            totalPoints: 3,
            pool: { state: 'running', participantCount: 2 },
        });
        // Best first, and the games looked at are shown next to the ones that counted: a
        // player checking their own row wants to know whether the oracle saw their games.
        expect(response.body.standings).toEqual([
            { address: BRUNO.toString(), username: 'bruno', points: 3, countedGames: 2, gamesSeen: 2 },
            { address: CARLA.toString(), username: 'carla', points: 0, countedGames: 0, gamesSeen: 0 },
        ]);
    });

    it('agrees with the admin report about the score', async () => {
        // The public view is a narrower projection of the same pass; if these two ever differ,
        // one of the two tables is lying to somebody who can compare them.
        const { app } = live({ adminToken: TOKEN });

        const table = await request(app).get(`/pools/${POOL.toString()}/standings`).expect(200);
        const report = await request(app)
            .get(`/pools/${POOL.toString()}/results`)
            .set('Authorization', `Bearer ${TOKEN}`)
            .expect(200);

        const points = (rows: { address: string; points: number }[]) =>
            Object.fromEntries(rows.map((row) => [row.address, row.points]));
        expect(points(table.body.standings)).toEqual(points(report.body.scores));
        expect(table.body.totalPoints).toBe(report.body.totalPoints);
    });

    it('says nothing about why a game was not counted', async () => {
        // Whose games were rated, against whom, inside which window: that is a description of
        // a person's play, and it stays on the endpoint an operator has a token for.
        const { app } = live();

        const response = await request(app).get(`/pools/${POOL.toString()}/standings`).expect(200);

        expect(JSON.stringify(response.body)).not.toContain('rejected');
    });

    it('reads Lichess once for a page that keeps refreshing', async () => {
        const { app, lichess } = live();

        for (let attempt = 0; attempt < 4; attempt++) {
            await request(app).get(`/pools/${POOL.toString()}/standings`).expect(200);
        }

        expect(lichess.gameQueries).toHaveLength(2);
    });

    it('answers 409 for a pool with no live table, with a code to branch on', async () => {
        const { app } = live({ state: PoolState.FINALIZED });

        const response = await request(app).get(`/pools/${POOL.toString()}/standings`).expect(409);

        expect(response.body.error).toBe(ErrorCode.NO_LIVE_STANDINGS);
    });

    it('answers 404 for a pool that is not there', async () => {
        const { app } = live();

        await request(app).get(`/pools/${addressOf(99).toString()}/standings`).expect(404);
    });

    it('is throttled like everything else that reaches Lichess', async () => {
        // Being public is what makes this necessary: the cache protects the quota against a
        // page that refreshes, and the throttle against somebody who means to spend it.
        const { app } = live({ requestsPerMinute: 2 });

        await request(app).get(`/pools/${POOL.toString()}/standings`).expect(200);
        await request(app).get(`/pools/${POOL.toString()}/standings`).expect(200);
        const third = await request(app).get(`/pools/${POOL.toString()}/standings`).expect(429);

        expect(third.body.error).toBe(ErrorCode.TOO_MANY_REQUESTS);
    });
});

describe('linking over HTTP', () => {
    it('hands out a challenge for the wallet to sign', async () => {
        const { app } = setup();

        const response = await request(app).post('/links/challenge').expect(200);

        expect(response.body.payload).toEqual(expect.any(String));
        expect(response.body.expiresAt).toBe(NOW + PROOF_RULES.maxAgeSeconds);
    });

    it('hands back a Lichess URL to send the player to', async () => {
        const { app, linking } = setup();

        const response = await request(app)
            .post('/links/start')
            .send({ ...startFor(linking), usernameHint: 'alice' })
            .expect(200);

        const url = new URL(response.body.authorizationUrl);
        expect(url.host).toBe('lichess.org');
        expect(url.searchParams.get('state')).toBe(response.body.state);
        expect(response.body.expiresAt).toBe(NOW + 600);
    });

    it('rejects an address that is not an address before starting anything', async () => {
        const { app, linking } = setup();

        const response = await request(app)
            .post('/links/start')
            .send({ ...startFor(linking), tonAddress: 'not-an-address' })
            .expect(400);

        expect(response.body.error).toBe(ErrorCode.BAD_REQUEST);
    });

    it('refuses a start with no wallet signature at all', async () => {
        const { app } = setup();

        const response = await request(app).post('/links/start').send({ tonAddress: PLAYER.toString() }).expect(400);

        expect(response.body.error).toBe(ErrorCode.BAD_REQUEST);
    });

    it('reports a wallet signing for the wrong address as a refusal', async () => {
        const { app, linking } = setup();
        const impostor = testWallet(2, 'v4', NOW);

        const response = await request(app)
            .post('/links/start')
            .send({ ...startFor(linking, impostor), tonAddress: PLAYER.toString() })
            .expect(400);

        expect(response.body.error).toBe(ErrorCode.TON_PROOF_INVALID);
    });

    it('records the binding when Lichess sends the player back', async () => {
        const { app, linking } = setup();

        const callback = await linkAlice(app, linking);
        expect(callback.body.linked).toMatchObject({ username: 'alice' });

        const link = await request(app).get(`/links/${PLAYER.toString()}`).expect(200);
        expect(link.body).toMatchObject({ lichessId: 'alice', username: 'alice' });
    });

    it('answers 404 for a wallet that never linked anything', async () => {
        const { app } = setup();

        const response = await request(app).get(`/links/${addressOf(2).toString()}`).expect(404);

        expect(response.body.error).toBe(ErrorCode.NOT_LINKED);
    });

    it('reports a cancelled login as a refusal rather than a failure', async () => {
        const { app } = setup();

        const response = await request(app)
            .get('/auth/lichess/callback')
            .query({ error: 'access_denied', error_description: 'user cancelled' })
            .expect(400);

        expect(response.body.error).toBe(ErrorCode.OAUTH_DENIED);
    });

    it('rejects a callback whose state it never issued', async () => {
        const { app } = setup();

        const response = await request(app)
            .get('/auth/lichess/callback')
            .query({ code: 'code-1', state: 'made-up' })
            .expect(400);

        expect(response.body.error).toBe(ErrorCode.UNKNOWN_STATE);
    });

    it('sends the browser back to the web app when one is configured', async () => {
        const { app, linking } = setup({ webAppUrl: 'http://localhost:5173/pools' });

        const started = await request(app).post('/links/start').send(startFor(linking));
        const response = await request(app)
            .get('/auth/lichess/callback')
            .query({ code: 'code-1', state: started.body.state })
            .expect(302);

        const target = new URL(response.headers.location);
        expect(target.origin + target.pathname).toBe('http://localhost:5173/pools');
        expect(target.searchParams.get('linked')).toBe('alice');
    });

    it('sends the browser back with the reason when the login failed', async () => {
        const { app } = setup({ webAppUrl: 'http://localhost:5173/pools' });

        const response = await request(app)
            .get('/auth/lichess/callback')
            .query({ error: 'access_denied' })
            .expect(302);

        expect(new URL(response.headers.location).searchParams.get('linkError')).toBe(ErrorCode.OAUTH_DENIED);
    });
});

describe('permits over HTTP', () => {
    it('issues one for a linked, eligible wallet', async () => {
        const { app, linking } = setup();
        await linkAlice(app, linking);

        const response = await request(app)
            .post('/permits')
            .send({ tonAddress: PLAYER.toString(), poolAddress: POOL.toString() })
            .expect(200);

        expect(response.body).toMatchObject({
            lichessId: 'alice',
            validUntil: NOW + 900,
            currentRating: 1500,
        });
        expect(typeof response.body.payload).toBe('string');
    });

    it('answers 409 with a reason a client can act on', async () => {
        const { app } = setup();

        const response = await request(app)
            .post('/permits')
            .send({ tonAddress: PLAYER.toString(), poolAddress: POOL.toString() })
            .expect(409);

        expect(response.body.error).toBe(ErrorCode.NOT_LINKED);
    });

    it('answers 404 for a pool that is not there', async () => {
        const { app, linking } = setup();
        await linkAlice(app, linking);

        const response = await request(app)
            .post('/permits')
            .send({ tonAddress: PLAYER.toString(), poolAddress: addressOf(99).toString() })
            .expect(404);

        expect(response.body.error).toBe(ErrorCode.POOL_NOT_FOUND);
    });

    it('answers the same question without signing anything', async () => {
        const { app, linking } = setup();
        await linkAlice(app, linking);

        const response = await request(app)
            .get(`/pools/${POOL.toString()}/eligibility/${PLAYER.toString()}`)
            .expect(200);

        expect(response.body).toMatchObject({
            allowed: true,
            pool: { state: 'registration', buyIn: '100000000' },
            rating: { current: 1500, reference: 1520 },
        });
        expect(response.body.payload).toBeUndefined();
    });

    it('explains a refusal in the dry run too', async () => {
        const { app } = setup({ state: PoolState.QUARANTINE });

        const response = await request(app)
            .get(`/pools/${POOL.toString()}/eligibility/${PLAYER.toString()}`)
            .expect(200);

        expect(response.body).toMatchObject({ allowed: false, reason: ErrorCode.POOL_NOT_IN_REGISTRATION });
    });
});

describe('the service protects its Lichess quota', () => {
    it('throttles a client that asks too often', async () => {
        const { app, linking } = setup({ requestsPerMinute: 2 });

        await request(app).post('/links/start').send(startFor(linking)).expect(200);
        await request(app).post('/links/start').send(startFor(linking)).expect(200);
        const third = await request(app).post('/links/start').send(startFor(linking)).expect(429);

        expect(third.body.error).toBe(ErrorCode.TOO_MANY_REQUESTS);
    });

    it('does not throttle the endpoints that cost nothing upstream', async () => {
        const { app } = setup({ requestsPerMinute: 1 });

        await request(app).get('/health').expect(200);
        await request(app).get('/health').expect(200);
    });
});

/**
 * The web app is a page on another origin, and a browser will not let it read an answer from
 * here unless the answer says so. Without these headers every call the app makes fails before
 * it reaches any of the logic above.
 */
describe('calls from the web app', () => {
    const WEB = 'http://localhost:5173';

    it('lets a listed origin read the answer', async () => {
        const { app } = setup({ corsOrigins: [WEB] });

        const response = await request(app).get('/health').set('Origin', WEB).expect(200);

        expect(response.headers['access-control-allow-origin']).toBe(WEB);
        // The header depends on the request, so a cache in between must not reuse it blindly.
        expect(response.headers.vary).toContain('Origin');
    });

    it('answers a preflight without routing it', async () => {
        const { app } = setup({ corsOrigins: [WEB] });

        const response = await request(app)
            .options('/permits')
            .set('Origin', WEB)
            .set('Access-Control-Request-Method', 'POST')
            .expect(204);

        expect(response.headers['access-control-allow-headers']).toContain('content-type');
    });

    it('says nothing to an origin that is not listed', async () => {
        const { app } = setup({ corsOrigins: [WEB] });

        const response = await request(app).get('/health').set('Origin', 'http://evil.example').expect(200);

        // The response still exists — CORS is enforced by the browser, not by hiding data that
        // `curl` can read anyway — but the browser will refuse to hand it to the page.
        expect(response.headers['access-control-allow-origin']).toBeUndefined();
        await request(app).options('/permits').set('Origin', 'http://evil.example').expect(403);
    });

    it('allows nothing when no origin is configured', async () => {
        const { app } = setup();

        const response = await request(app).get('/health').set('Origin', WEB).expect(200);

        expect(response.headers['access-control-allow-origin']).toBeUndefined();
    });
});

describe('unknown endpoints', () => {
    it('answer 404 in the same shape as everything else', async () => {
        const { app } = setup();

        const response = await request(app).get('/nope').expect(404);

        expect(response.body.error).toBe(ErrorCode.NOT_FOUND);
    });
});
