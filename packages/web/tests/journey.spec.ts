import { PoolState } from '../src/chain/contracts';
import { journey, timeline, type JourneyInput, type StepName } from '../src/journey';
import { liveTable } from '../src/oracle/view';
import type { PoolView } from '../src/chain/pool';
import {
    ALICE,
    BOB,
    BUY_IN,
    CAROL,
    UNIT,
    config,
    poolView,
    seat,
    standings,
    verdict,
} from './helpers/pool';

/**
 * What the page is allowed to tell one reader to do next.
 *
 * These tests exist for the states nobody can produce on demand: the oracle down in the middle of a
 * tournament, a pool that filled up before a rating was ever checked, a wallet whose session was
 * restored rather than signed. Every one of them has a wrong answer that looks helpful — telling a
 * player their rating failed when nobody looked at it, or offering a reconnect to fix an outage —
 * and a wrong instruction is worse than a blank line, because it gets followed.
 */

const emptyInput = (pool: PoolView, overrides: Partial<JourneyInput> = {}): JourneyInput => ({
    pool,
    you: null,
    signed: false,
    verdict: null,
    verdictError: null,
    table: liveTable(pool, null),
    ...overrides,
});

const registration = (seats = [seat(BOB)]) => poolView({ state: PoolState.REGISTRATION, seats });

/** The status and reason of one line, which is what nearly every case here is about. */
function line(input: JourneyInput, name: StepName) {
    const step = journey(input).steps.find((entry) => entry.name === name);
    if (!step) throw new Error(`no ${name} step`);
    return step;
}

describe('a pool that is not about this reader', () => {
    it('draws no path for an onlooker who never took a seat', () => {
        for (const state of [PoolState.RUNNING, PoolState.QUARANTINE, PoolState.FINALIZED, PoolState.CANCELLED]) {
            const pool = poolView({ state, seats: [seat(BOB)] });

            // Six lines about things this wallet cannot do read as six things that went wrong.
            expect(journey(emptyInput(pool, { you: ALICE })).steps).toEqual([]);
        }
    });

    it('draws the path anyway for a wallet that holds a seat', () => {
        const pool = poolView({ state: PoolState.FINALIZED, seats: [seat(ALICE, { scorePoints: 4, scoreReported: true })] });

        expect(journey(emptyInput(pool, { you: ALICE })).steps).toHaveLength(6);
    });
});

describe('before a wallet is connected', () => {
    const pool = registration();

    it('asks for the wallet and waits on everything else', () => {
        const path = journey(emptyInput(pool));

        expect(path.steps.map((step) => [step.name, step.status])).toEqual([
            ['wallet', 'now'],
            ['account', 'waiting'],
            ['rating', 'waiting'],
            ['seat', 'waiting'],
            ['games', 'waiting'],
            ['payout', 'waiting'],
        ]);
        expect(path.next?.name).toBe('wallet');
    });

    it('names the buy-in and the game limit before anybody has committed to anything', () => {
        const path = journey(emptyInput(pool));

        expect(path.steps.find((step) => step.name === 'seat')?.facts.amount).toBe(BUY_IN);
        expect(path.steps.find((step) => step.name === 'games')?.facts.gameLimit).toBe(
            pool.config.gameRules.gameLimit,
        );
    });
});

describe('binding a Lichess account', () => {
    const pool = registration();
    const notLinked = verdict({ allowed: false, reason: 'NOT_LINKED', message: 'no account', lichess: null, rating: null });

    it('is the next move when the wallet has signed for its address', () => {
        const step = line(emptyInput(pool, { you: ALICE, signed: true, verdict: notLinked }), 'account');

        expect(step).toMatchObject({ status: 'now', reason: 'NOT_LINKED' });
    });

    it('is blocked on a restored session, because a wallet cannot sign after the fact', () => {
        const step = line(emptyInput(pool, { you: ALICE, signed: false, verdict: notLinked }), 'account');

        // Not NOT_LINKED: the binding is not the step, the reconnect is, and offering the binding
        // here ends in a refusal from the oracle that says nothing about the wallet.
        expect(step).toMatchObject({ status: 'blocked', reason: 'NOT_SIGNED' });
    });

    it('carries the login through once the oracle names it', () => {
        const step = line(emptyInput(pool, { you: ALICE, verdict: verdict() }), 'account');

        expect(step).toMatchObject({ status: 'done', facts: { username: 'alice' } });
    });

    it('is settled by a seat, with or without an oracle', () => {
        const joined = registration([seat(ALICE)]);
        const step = line(emptyInput(joined, { you: ALICE }), 'account');

        // The contract took the buy-in only because it carried a permit naming an account.
        expect(step).toMatchObject({ status: 'done', reason: 'SEAT_PROVES_IT' });
    });
});

describe('the rating check', () => {
    const pool = registration();

    it('prints the numbers behind a pass', () => {
        const step = line(emptyInput(pool, { you: ALICE, verdict: verdict() }), 'rating');

        expect(step).toMatchObject({ status: 'done', facts: { rating: 1680, anchor: 1700 } });
    });

    it('blocks on a drop below the anchor and keeps the numbers', () => {
        const refused = verdict({
            allowed: false,
            reason: 'RATING_DROP_TOO_LARGE',
            message: 'Rating 1500 is more than 100 below the 90-day reference rating of 1700',
            rating: { perf: 'blitz', current: 1500, reference: 1700, gamesPlayed: 412 },
        });
        const path = journey(emptyInput(pool, { you: ALICE, verdict: refused }));

        expect(path.steps.map((step) => [step.name, step.status])).toEqual([
            ['wallet', 'done'],
            ['account', 'done'],
            ['rating', 'blocked'],
            ['seat', 'waiting'],
            ['games', 'waiting'],
            ['payout', 'waiting'],
        ]);
        // The account is bound and fine: the oracle only reaches a rating with the login in hand.
        expect(path.steps[2].facts).toMatchObject({ rating: 1500, anchor: 1700 });
        expect(path.steps[3].reason).toBe('EARLIER_STEP');
    });

    it('says nothing about a rating the oracle never looked at', () => {
        // The oracle checks the pool before the account, and stops at the first refusal — so a full
        // pool is not evidence about anybody's rating, and a crossed-out rating line here would be
        // a second refusal that nobody made.
        const full = verdict({
            allowed: false,
            reason: 'POOL_FULL',
            message: 'This pool is full (16 participants)',
            lichess: null,
            rating: null,
        });
        const path = journey(emptyInput(pool, { you: ALICE, verdict: full }));

        expect(path.steps.map((step) => [step.name, step.status, step.reason])).toEqual([
            ['wallet', 'done', null],
            ['account', 'unknown', 'NOT_CHECKED'],
            ['rating', 'unknown', 'NOT_CHECKED'],
            ['seat', 'blocked', 'POOL_FULL'],
            ['games', 'waiting', 'EARLIER_STEP'],
            ['payout', 'waiting', 'EARLIER_STEP'],
        ]);
    });

    it('is history once there is a seat, and not re-run against the corridor', () => {
        const joined = registration([seat(ALICE)]);

        expect(line(emptyInput(joined, { you: ALICE }), 'rating')).toMatchObject({
            status: 'done',
            reason: 'SEAT_PROVES_IT',
        });
    });
});

describe('the buy-in', () => {
    const pool = registration();

    it('is the move once the oracle would sign for it', () => {
        const path = journey(emptyInput(pool, { you: ALICE, verdict: verdict() }));

        expect(path.next).toMatchObject({ name: 'seat', status: 'now', facts: { amount: BUY_IN } });
    });

    it('is blocked rather than unknown when the oracle is silent', () => {
        const path = journey(emptyInput(pool, { you: ALICE }));

        // Entering needs a permit, and the oracle is its only source: with the oracle down nobody
        // can enter this pool from any browser, which is a wall and not a missing number.
        expect(path.steps.map((step) => [step.name, step.status, step.reason])).toEqual([
            ['wallet', 'done', null],
            ['account', 'unknown', 'ORACLE_SILENT'],
            ['rating', 'unknown', 'ORACLE_SILENT'],
            ['seat', 'blocked', 'ORACLE_SILENT'],
            ['games', 'waiting', 'EARLIER_STEP'],
            ['payout', 'waiting', 'EARLIER_STEP'],
        ]);
    });

    it('passes a failure code through instead of inventing a reason of its own', () => {
        const path = journey(emptyInput(pool, { you: ALICE, verdictError: 'WRONG_ORACLE' }));

        expect(path.steps.map((step) => step.reason)).toEqual([
            null,
            'WRONG_ORACLE',
            'WRONG_ORACLE',
            'WRONG_ORACLE',
            'EARLIER_STEP',
            'EARLIER_STEP',
        ]);
    });

    it('counts a buy-in the chain has not caught up with as paid', () => {
        // The oracle read the pool a moment after the transfer landed; this page is six seconds
        // behind it, and the roster it is missing from is stale rather than wrong.
        const joined = verdict({ allowed: false, reason: 'ALREADY_JOINED', message: 'already joined', lichess: null, rating: null });
        const step = line(emptyInput(pool, { you: ALICE, verdict: joined }), 'seat');

        expect(step).toMatchObject({ status: 'done', reason: 'ALREADY_JOINED' });
    });

    it('is done, with the amount actually paid, once the seat is on the chain', () => {
        const joined = registration([seat(ALICE, { buyInPaid: 7n * UNIT })]);

        expect(line(emptyInput(joined, { you: ALICE }), 'seat')).toMatchObject({
            status: 'done',
            facts: { amount: 7n * UNIT },
        });
    });
});

describe('the games, while the tournament is on', () => {
    const running = poolView({ state: PoolState.RUNNING, seats: [seat(ALICE), seat(BOB)] });
    const live = standings([
        { address: ALICE, points: 4, countedGames: 3, gamesSeen: 11, username: 'alice' },
        { address: BOB, points: 2, countedGames: 2, gamesSeen: 2, username: 'bob' },
    ]);

    it('counts them out of the limit, with the games the oracle looked at', () => {
        const step = line(
            emptyInput(running, { you: ALICE, table: liveTable(running, live) }),
            'games',
        );

        expect(step).toMatchObject({
            status: 'now',
            reason: 'PLAYING',
            facts: { countedGames: 3, gamesSeen: 11, gameLimit: 20 },
        });
    });

    it('keeps the limit and admits the count is missing when the oracle is silent', () => {
        const step = line(emptyInput(running, { you: ALICE }), 'games');

        // Still the reader's move: games played while the oracle is down are read from their public
        // history afterwards, so the only thing lost is the number on this page.
        expect(step).toMatchObject({ status: 'now', reason: 'ORACLE_SILENT', facts: { gameLimit: 20 } });
        expect(step.facts.countedGames).toBeUndefined();
    });

    it('names the oracle as the one working while the score is due', () => {
        const awaiting = poolView({ state: PoolState.AWAITING_RESULTS, seats: [seat(ALICE)] });

        expect(line(emptyInput(awaiting, { you: ALICE }), 'games')).toMatchObject({
            status: 'waiting',
            reason: 'COUNTING',
        });
    });

    it('says nothing was counted in a cancelled pool', () => {
        const cancelled = poolView({ state: PoolState.CANCELLED, seats: [seat(ALICE)] });

        expect(line(emptyInput(cancelled, { you: ALICE }), 'games')).toMatchObject({
            status: 'blocked',
            reason: 'CANCELLED',
        });
    });
});

describe('the share', () => {
    it('is the row from the table, not a second division of the pot', () => {
        const running = poolView({ state: PoolState.RUNNING, seats: [seat(ALICE), seat(BOB)] });
        const table = liveTable(
            running,
            standings([
                { address: ALICE, points: 6 },
                { address: BOB, points: 2 },
            ]),
        );
        const mine = table.rows.find((row) => row.seat.address.equals(ALICE))?.share;

        const step = line(emptyInput(running, { you: ALICE, table }), 'payout');

        // 200 tUSDT in the pot, 6 of 8 points: the same 150 the table prints next to the name.
        expect(mine).toBe(150n * UNIT);
        expect(step).toMatchObject({ status: 'waiting', reason: 'PLAYING', facts: { amount: mine } });
    });

    it('promises nothing before anybody has scored', () => {
        const running = poolView({ state: PoolState.RUNNING, seats: [seat(ALICE), seat(BOB)] });
        const table = liveTable(
            running,
            standings([
                { address: ALICE, points: 0 },
                { address: BOB, points: 0 },
            ]),
        );

        // A buy-in shown as a share is what a cancellation pays, and this is not one.
        expect(line(emptyInput(running, { you: ALICE, table }), 'payout').facts.amount).toBeUndefined();
    });

    it('is locked, and known, in quarantine', () => {
        const pool = poolView({
            state: PoolState.QUARANTINE,
            seats: [
                seat(ALICE, { scorePoints: 6, scoreReported: true }),
                seat(BOB, { scorePoints: 2, scoreReported: true }),
            ],
        });

        expect(line(emptyInput(pool, { you: ALICE }), 'payout')).toMatchObject({
            status: 'waiting',
            reason: 'LOCKED',
            facts: { amount: 150n * UNIT },
        });
    });

    it('is the reader’s move once the pool has settled', () => {
        const pool = poolView({
            state: PoolState.FINALIZED,
            seats: [
                seat(ALICE, { scorePoints: 6, scoreReported: true }),
                seat(BOB, { scorePoints: 2, scoreReported: true }),
            ],
        });
        const path = journey(emptyInput(pool, { you: ALICE }));

        expect(path.next).toMatchObject({ name: 'payout', status: 'now', reason: 'CLAIMABLE' });
        expect(path.next?.facts.amount).toBe(150n * UNIT);
    });

    it('reads as paid out once it has been claimed', () => {
        const pool = poolView({
            state: PoolState.FINALIZED,
            seats: [
                seat(ALICE, { scorePoints: 6, scoreReported: true, claimed: true }),
                seat(BOB, { scorePoints: 2, scoreReported: true }),
            ],
        });
        const path = journey(emptyInput(pool, { you: ALICE }));

        expect(path.next).toBeNull();
        expect(path.steps[5]).toMatchObject({ status: 'done', reason: 'CLAIMED' });
    });

    it('explains a disqualification and an empty scoresheet differently', () => {
        const pool = poolView({
            state: PoolState.FINALIZED,
            seats: [
                seat(ALICE, { scorePoints: 6, scoreReported: true }),
                seat(BOB, { scorePoints: 4, scoreReported: true, disqualified: true }),
                seat(CAROL, { scoreReported: true }),
            ],
        });

        expect(line(emptyInput(pool, { you: BOB }), 'payout')).toMatchObject({
            status: 'blocked',
            reason: 'DISQUALIFIED',
        });
        expect(line(emptyInput(pool, { you: CAROL }), 'payout')).toMatchObject({
            status: 'blocked',
            reason: 'NO_POINTS',
        });
    });

    it('is the buy-in back on a cancelled pool', () => {
        const pool = poolView({ state: PoolState.CANCELLED, seats: [seat(ALICE), seat(BOB)] });

        expect(line(emptyInput(pool, { you: ALICE }), 'payout')).toMatchObject({
            status: 'now',
            reason: 'CLAIMABLE',
            facts: { amount: BUY_IN },
        });
    });
});

describe('timeline', () => {
    const now = 1_800_005_000;

    it('leaves out a registration deadline that is the start time', () => {
        const pool = poolView({
            state: PoolState.REGISTRATION,
            config: config({ registrationDeadline: 1_800_003_600, startsAt: 1_800_003_600 }),
            seats: [],
        });

        // The same instant under two labels is how a reader learns to stop reading the row.
        expect(timeline(pool, now).map((moment) => moment.name)).toEqual(['start', 'end', 'oracle']);
    });

    it('keeps one that closes early', () => {
        const pool = poolView({ state: PoolState.REGISTRATION, seats: [] });

        expect(timeline(pool, now).map((moment) => moment.name)).toEqual([
            'registration',
            'start',
            'end',
            'oracle',
        ]);
    });

    it('marks what has passed and what is being counted down to', () => {
        const pool = poolView({ state: PoolState.RUNNING, seats: [seat(ALICE)] });

        expect(timeline(pool, now)).toEqual([
            { name: 'registration', at: 1_800_000_000, passed: true, next: false },
            { name: 'start', at: 1_800_003_600, passed: true, next: false },
            { name: 'end', at: 1_800_010_800, passed: false, next: true },
            { name: 'oracle', at: 1_800_014_400, passed: false, next: false },
        ]);
    });

    it('replaces the oracle deadline with the unlock once the score is in', () => {
        const pool = poolView({
            state: PoolState.QUARANTINE,
            resultsPublishedAt: 1_800_010_900,
            quarantineUntil: 1_800_011_200,
            seats: [seat(ALICE, { scorePoints: 2, scoreReported: true })],
        });

        // A deadline the oracle met is history, and a countdown to it would only ask whether it did.
        expect(timeline(pool, now).map((moment) => moment.name)).toEqual([
            'registration',
            'start',
            'end',
            'payouts',
        ]);
    });

    it('is empty for a pool that has nothing left to do', () => {
        for (const state of [PoolState.FINALIZED, PoolState.CANCELLED]) {
            expect(timeline(poolView({ state, seats: [seat(ALICE)] }), now)).toEqual([]);
        }
    });
});
