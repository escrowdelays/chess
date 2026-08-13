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
import { DAY_SECONDS } from '../src/rating/anchor';
import { ScoringService } from '../src/scoring/service';
import { blitzUser, historyEntry, StubLichessClient } from './helpers/lichess';
import { addressOf, poolSnapshot, StubPoolReader, StubPoolWriter } from './helpers/pool';

const oracleKeys = keyPairFromSeed(Buffer.alloc(32, 7));
const NOW = 1_800_000_000;
const PLAYER = addressOf(1);
const POOL = addressOf(7);

function setup(
    options: {
        webAppUrl?: string;
        corsOrigins?: string[];
        requestsPerMinute?: number;
        state?: number;
        adminToken?: string;
    } = {},
) {
    const lichess = new StubLichessClient();
    lichess.addUser(blitzUser({ id: 'alice', rating: 1500 }), [
        historyEntry('Blitz', [[NOW - 80 * DAY_SECONDS, 1520]]),
    ]);
    lichess.addCode('code-1', 'alice');

    const reader = new StubPoolReader();
    reader.add(
        poolSnapshot({
            address: POOL,
            state: options.state ?? PoolState.REGISTRATION,
            config: {
                oraclePublicKey: BigInt(`0x${oracleKeys.publicKey.toString('hex')}`),
                registrationDeadline: NOW + 3600,
                startsAt: NOW + 3600,
                endsAt: NOW + 10800,
            },
        }),
    );

    const store = new MemoryLinkStore();
    const now = () => NOW;
    const linking = new LinkingService(
        { store, lichess, now },
        {
            lichessBaseUrl: 'https://lichess.org',
            clientId: 'chesscrow-oracle',
            redirectUri: 'http://localhost:8787/auth/lichess/callback',
            sessionTtlSeconds: 600,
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
        { chunkSize: 25, settleAttempts: 3, settleIntervalMs: 1_000 },
    );

    const app = buildApp({
        linking,
        permits,
        scoring,
        oraclePublicKey: oracleKeys.publicKey,
        oracleWalletAddress: writer.address,
        logger: silentLogger,
        webAppUrl: options.webAppUrl,
        corsOrigins: options.corsOrigins,
        requestsPerMinute: options.requestsPerMinute ?? 100,
        adminToken: options.adminToken,
    });

    return { app, lichess, linking, store, ledger, writer };
}

/** Walks the OAuth flow the way a browser would, and returns the resulting binding. */
async function linkAlice(app: ReturnType<typeof setup>['app']) {
    const started = await request(app).post('/links/start').send({ tonAddress: PLAYER.toString() }).expect(200);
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

describe('linking over HTTP', () => {
    it('hands back a Lichess URL to send the player to', async () => {
        const { app } = setup();

        const response = await request(app)
            .post('/links/start')
            .send({ tonAddress: PLAYER.toString(), usernameHint: 'alice' })
            .expect(200);

        const url = new URL(response.body.authorizationUrl);
        expect(url.host).toBe('lichess.org');
        expect(url.searchParams.get('state')).toBe(response.body.state);
        expect(response.body.expiresAt).toBe(NOW + 600);
    });

    it('rejects an address that is not an address before starting anything', async () => {
        const { app } = setup();

        const response = await request(app).post('/links/start').send({ tonAddress: 'not-an-address' }).expect(400);

        expect(response.body.error).toBe(ErrorCode.BAD_REQUEST);
    });

    it('records the binding when Lichess sends the player back', async () => {
        const { app } = setup();

        const callback = await linkAlice(app);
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
        const { app } = setup({ webAppUrl: 'http://localhost:5173/pools' });

        const started = await request(app).post('/links/start').send({ tonAddress: PLAYER.toString() });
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
        const { app } = setup();
        await linkAlice(app);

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
        const { app } = setup();
        await linkAlice(app);

        const response = await request(app)
            .post('/permits')
            .send({ tonAddress: PLAYER.toString(), poolAddress: addressOf(99).toString() })
            .expect(404);

        expect(response.body.error).toBe(ErrorCode.POOL_NOT_FOUND);
    });

    it('answers the same question without signing anything', async () => {
        const { app } = setup();
        await linkAlice(app);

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
        const { app } = setup({ requestsPerMinute: 2 });

        await request(app).post('/links/start').send({ tonAddress: PLAYER.toString() }).expect(200);
        await request(app).post('/links/start').send({ tonAddress: PLAYER.toString() }).expect(200);
        const third = await request(app).post('/links/start').send({ tonAddress: PLAYER.toString() }).expect(429);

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
