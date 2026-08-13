import { createHash, randomBytes } from 'node:crypto';
import request from 'supertest';
import type { Express } from 'express';

import { createMockLichess } from '../src/app';
import type { LichessGame } from '../src/types';

/**
 * What is worth testing in a fixture is the part that is not a fixture: the filtering of the
 * export, the OAuth refusals, and the fault injection. If those are wrong, every run driven
 * through this server is wrong in the same direction and looks like a bug in the oracle.
 */

const NOW = 1_800_000_000;

describe('the mock Lichess', () => {
    let app: Express;

    beforeEach(() => {
        ({ app } = createMockLichess({ scenario: 'gauntlet', now: () => NOW }));
    });

    const ndjson = (body: string): LichessGame[] =>
        body
            .split('\n')
            .filter((line) => line.length > 0)
            .map((line) => JSON.parse(line) as LichessGame);

    it('answers for an account that exists and 404s for one that does not', async () => {
        const found = await request(app).get('/api/user/whitepawn').expect(200);
        expect(found.body.id).toBe('whitepawn');
        expect(found.body.perfs.rapid.rating).toBe(1450);

        await request(app).get('/api/user/nobody').expect(404);
        await request(app).get('/api/user/nobody/rating-history').expect(404);
        await request(app).get('/api/games/user/nobody').expect(404);
    });

    it('describes each way of being refused entry, one account at a time', async () => {
        const of = async (username: string) => (await request(app).get(`/api/user/${username}`).expect(200)).body;

        expect((await of('freshface')).perfs.rapid.prov).toBe(true);
        expect((await of('newcomer')).perfs.rapid).toBeUndefined();
        expect((await of('closedaccount')).disabled).toBe(true);
        expect((await of('flagged')).tosViolation).toBe(true);

        // The anchor is the highest weekly median of the window, so a sandbagger's history has
        // to carry the rating they used to hold, not the one they are entering with.
        const history = (await request(app).get('/api/user/sandbagger/rating-history').expect(200)).body;
        const ratings = history[0].points.map((point: number[]) => point[3]);
        expect(Math.max(...ratings)).toBe(1600);
        expect(ratings[ratings.length - 1]).toBe(1150);
    });

    it('filters the export by window, category and ratedness', async () => {
        await request(app)
            .post('/_control/play')
            .send({ player: 'whitepawn', results: ['win', 'draw'], startAt: NOW, spacingSeconds: 600 })
            .expect(200);
        await request(app)
            .post('/_control/play')
            .send({ player: 'whitepawn', results: ['win'], startAt: NOW + 10_000, perf: 'blitz' })
            .expect(200);
        await request(app)
            .post('/_control/play')
            .send({ player: 'whitepawn', results: ['win'], startAt: NOW + 20_000, rated: false })
            .expect(200);

        const all = ndjson((await request(app).get('/api/games/user/whitepawn').expect(200)).text);
        expect(all).toHaveLength(4);

        const rapid = ndjson(
            (await request(app).get('/api/games/user/whitepawn?perfType=rapid&rated=true').expect(200)).text,
        );
        expect(rapid).toHaveLength(2);

        const windowed = ndjson(
            (
                await request(app)
                    .get(`/api/games/user/whitepawn?since=${NOW * 1000}&until=${(NOW + 601) * 1000}`)
                    .expect(200)
            ).text,
        );
        expect(windowed).toHaveLength(2);
    });

    it('hands the export back oldest first, which is the order the score depends on', async () => {
        await request(app)
            .post('/_control/play')
            .send({ player: 'blackrook', results: ['win', 'draw', 'loss'], startAt: NOW, spacingSeconds: 300 })
            .expect(200);

        const ascending = ndjson((await request(app).get('/api/games/user/blackrook?sort=dateAsc').expect(200)).text);
        expect(ascending.map((game) => game.createdAt)).toEqual([NOW, NOW + 300, NOW + 600].map((at) => at * 1000));

        const descending = ndjson((await request(app).get('/api/games/user/blackrook?sort=dateDesc').expect(200)).text);
        expect(descending[0].createdAt).toBe((NOW + 600) * 1000);
    });

    it('plays alternating colours and puts the result on the right side', async () => {
        await request(app)
            .post('/_control/play')
            .send({ player: 'whitepawn', results: ['win', 'win'], startAt: NOW })
            .expect(200);

        const [first, second] = ndjson((await request(app).get('/api/games/user/whitepawn').expect(200)).text);
        expect(first.players.white?.user?.id).toBe('whitepawn');
        expect(first.winner).toBe('white');
        expect(second.players.black?.user?.id).toBe('whitepawn');
        expect(second.winner).toBe('black');
        // Each game gets an opponent of its own, or two wins would hit the per-opponent cap.
        expect(second.players.white?.user?.id).not.toBe(first.players.black?.user?.id);
    });

    it('builds a game that counts, and lets one field at a time break it', async () => {
        await request(app)
            .post('/_control/games')
            .send({
                games: [
                    { white: 'whitepawn', black: 'outsider1', winner: 'white', at: NOW },
                    { white: 'whitepawn', black: 'outsider2', winner: 'white', at: NOW + 60, source: 'friend' },
                    { white: 'whitepawn', black: 'outsider3', winner: 'white', at: NOW + 120, clockInitial: 599 },
                ],
            })
            .expect(200);

        const games = ndjson((await request(app).get('/api/games/user/whitepawn').expect(200)).text);
        expect(games[0]).toMatchObject({
            rated: true,
            variant: 'standard',
            perf: 'rapid',
            source: 'pool',
            status: 'resign',
            clock: { initial: 600, increment: 0 },
        });
        expect(games[1].source).toBe('friend');
        expect(games[2].clock?.initial).toBe(599);
    });

    it('carries a browser through the whole OAuth flow', async () => {
        const verifier = randomBytes(32).toString('base64url');
        const challenge = createHash('sha256').update(verifier).digest('base64url');
        const redirectUri = 'http://localhost:8787/auth/lichess/callback';

        const screen = await request(app)
            .get('/oauth')
            .query({
                response_type: 'code',
                client_id: 'chesscrow-oracle',
                redirect_uri: redirectUri,
                state: 'state-1',
                code_challenge: challenge,
                code_challenge_method: 'S256',
            })
            .expect(200);
        expect(screen.text).toContain('whitepawn');

        const approved = await request(app)
            .get('/oauth')
            .query({
                response_type: 'code',
                client_id: 'chesscrow-oracle',
                redirect_uri: redirectUri,
                state: 'state-1',
                code_challenge: challenge,
                code_challenge_method: 'S256',
                username: 'whitepawn',
            })
            .expect(302);

        const back = new URL(approved.headers.location);
        expect(back.searchParams.get('state')).toBe('state-1');
        const code = back.searchParams.get('code')!;

        const token = await request(app)
            .post('/api/token')
            .type('form')
            .send({
                grant_type: 'authorization_code',
                code,
                code_verifier: verifier,
                redirect_uri: redirectUri,
                client_id: 'chesscrow-oracle',
            })
            .expect(200);
        expect(token.body.token_type).toBe('Bearer');

        const account = await request(app)
            .get('/api/account')
            .set('Authorization', `Bearer ${token.body.access_token}`)
            .expect(200);
        expect(account.body.username).toBe('whitepawn');

        // Single use: the second exchange of the same code is the failure a retry produces.
        await request(app)
            .post('/api/token')
            .type('form')
            .send({ grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: redirectUri })
            .expect(400);

        await request(app)
            .delete('/api/token')
            .set('Authorization', `Bearer ${token.body.access_token}`)
            .expect(200);
        await request(app)
            .get('/api/account')
            .set('Authorization', `Bearer ${token.body.access_token}`)
            .expect(401);
    });

    it('refuses a token exchange whose verifier does not match', async () => {
        const challenge = createHash('sha256').update('the-real-verifier').digest('base64url');
        const redirectUri = 'http://localhost:8787/auth/lichess/callback';

        const approved = await request(app)
            .get('/oauth')
            .query({
                redirect_uri: redirectUri,
                code_challenge: challenge,
                code_challenge_method: 'S256',
                username: 'whitepawn',
            })
            .expect(302);
        const code = new URL(approved.headers.location).searchParams.get('code')!;

        const refused = await request(app)
            .post('/api/token')
            .type('form')
            .send({
                grant_type: 'authorization_code',
                code,
                code_verifier: 'something-else',
                redirect_uri: redirectUri,
            })
            .expect(400);
        expect(refused.body.error).toBe('invalid_grant');
    });

    it('sends the player back with an error when consent is refused', async () => {
        const denied = await request(app)
            .get('/oauth')
            .query({ redirect_uri: 'http://localhost:8787/auth/lichess/callback', state: 's', deny: '1' })
            .expect(302);

        const back = new URL(denied.headers.location);
        expect(back.searchParams.get('error')).toBe('access_denied');
        expect(back.searchParams.get('state')).toBe('s');
    });

    it('injects failures for as many requests as asked, and only on the imitated API', async () => {
        await request(app)
            .post('/_control/fault')
            .send({ status: 429, times: 2, path: '/api/user', retryAfter: 3 })
            .expect(200);

        const first = await request(app).get('/api/user/whitepawn').expect(429);
        expect(first.headers['retry-after']).toBe('3');
        await request(app).get('/api/user/whitepawn').expect(429);
        await request(app).get('/api/user/whitepawn').expect(200);

        // The controls stay reachable, or a scenario could not be set up while one is armed.
        await request(app).post('/_control/fault').send({ status: 500, times: 1 }).expect(200);
        await request(app).get('/_control/state').expect(200);
    });

    it('resets to a named scenario and refuses an unknown one', async () => {
        await request(app).post('/_control/play').send({ player: 'whitepawn', results: ['win'] }).expect(200);
        expect((await request(app).get('/_control/state').expect(200)).body.games).toBe(1);

        const reset = await request(app).post('/_control/reset').send({ scenario: 'demo' }).expect(200);
        expect(reset.body.games).toBe(0);
        expect(reset.body.accounts).toHaveLength(6);

        await request(app).post('/_control/reset').send({ scenario: 'nonsense' }).expect(400);
    });
});
