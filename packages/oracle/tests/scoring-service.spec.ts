import { Address } from '@ton/core';

import { PoolState } from '../src/chain/contract-wrappers';
import { ErrorCode, OracleError } from '../src/errors';
import { MemoryLinkStore } from '../src/links/store';
import { silentLogger } from '../src/logger';
import { MemorySeatLedger, type SeatRecord } from '../src/permits/ledger';
import { ScoringService } from '../src/scoring/service';
import { PoolWatcher, type WatcherConfig } from '../src/scoring/watcher';
import { poolGame } from './helpers/games';
import { blitzUser, StubLichessClient } from './helpers/lichess';
import {
    addressOf,
    poolSnapshot,
    StubPoolReader,
    StubPoolWriter,
    type ParticipantInput,
} from './helpers/pool';

/**
 * The oracle's second job end to end, with Lichess and the chain both replaced by stubs.
 *
 * What is being checked is not the arithmetic — that is `scoring-rules.spec.ts` — but the
 * decisions around it: whose games get fetched, what reaches the contract and in how many
 * messages, and what happens on every path where something is missing. Most of those paths
 * end in a pool that self-cancels on `oracleDeadline` if this service gets them wrong.
 */

const NOW = 1_800_000_000;
const STARTS_AT = NOW - 14 * 24 * 3_600;
const ENDS_AT = NOW - 3_600;
const POOL = addressOf(7);
const ORACLE_WALLET = addressOf(9);

const ALICE = addressOf(1);
const BOB = addressOf(2);
const CAROL = addressOf(3);

type SetupOptions = {
    state?: number;
    /** Defaults to an hour ago, which is the state most of these tests want: play is over. */
    endsAt?: number;
    quarantineUntil?: number;
    participants?: ParticipantInput[];
    links?: { address: Address; lichessId: string }[];
    seats?: Partial<SeatRecord>[];
    chunkSize?: number;
    standingsTtlSeconds?: number;
    now?: number;
    gameLimit?: number;
    oracleAddress?: Address;
    writerAddress?: Address;
};

function setup(options: SetupOptions = {}) {
    const participants = options.participants ?? [
        { address: ALICE, lichessId: 'alice' },
        { address: BOB, lichessId: 'bob' },
    ];

    const reader = new StubPoolReader();
    const pool = reader.add(
        poolSnapshot({
            address: POOL,
            state: options.state ?? PoolState.AWAITING_RESULTS,
            quarantineUntil: options.quarantineUntil,
            participants,
            config: {
                oracleAddress: options.oracleAddress ?? ORACLE_WALLET,
                oraclePublicKey: 1n,
                registrationDeadline: STARTS_AT - 1,
                startsAt: STARTS_AT,
                endsAt: options.endsAt ?? ENDS_AT,
                oracleDeadline: 24 * 3_600,
                maxParticipants: 200,
                gameRules: {
                    gameLimit: options.gameLimit ?? 20,
                    perfType: 2,
                    clockInitial: 300,
                    clockIncrement: 3,
                    minRating: 1200,
                    maxRating: 1800,
                    maxRatingDrop: 100,
                },
            },
        }),
    );

    const linked = options.links ?? participants.map((entry) => ({ address: entry.address, lichessId: entry.lichessId }));
    const links = new MemoryLinkStore(
        linked.map((entry) => ({
            tonAddress: entry.address.toRawString(),
            lichessId: entry.lichessId,
            username: entry.lichessId,
            linkedAt: STARTS_AT,
        })),
    );

    const ledger = new MemorySeatLedger(
        (options.seats ?? []).map((seat, index) => ({
            poolAddress: POOL.toRawString(),
            tonAddress: ALICE.toRawString(),
            lichessId: 'alice',
            username: 'alice',
            issuedAt: STARTS_AT + index,
            ...seat,
        })),
    );

    const lichess = new StubLichessClient();
    const writer = new StubPoolWriter(options.writerAddress ?? ORACLE_WALLET);
    /** Nothing here ever waits; the list is only here to prove when something would have. */
    const slept: number[] = [];
    /** Movable, so a test about a cache can step over its TTL instead of waiting for it. */
    const clock = { now: options.now ?? NOW };

    const scoring = new ScoringService(
        {
            reader,
            writer,
            links,
            ledger,
            lichess,
            now: () => clock.now,
            sleep: async (ms) => void slept.push(ms),
            logger: silentLogger,
        },
        {
            chunkSize: options.chunkSize ?? 25,
            settleAttempts: 3,
            settleIntervalMs: 1_000,
            standingsTtlSeconds: options.standingsTtlSeconds ?? 300,
        },
    );

    return { scoring, reader, writer, lichess, links, ledger, pool, slept, clock };
}

/** The watcher's own settings. The grace is zero unless the test is about the grace. */
const watching = (overrides: Partial<WatcherConfig> = {}): WatcherConfig => ({
    intervalMs: 1_000,
    extraPools: [],
    finalizeGraceSeconds: 0,
    ...overrides,
});

/** A second pool in a state of its own, for the tests about which pools get visited at all. */
const otherPool = (address: Address, state: number) =>
    poolSnapshot({
        address,
        state,
        config: {
            oraclePublicKey: 1n,
            registrationDeadline: STARTS_AT - 1,
            startsAt: STARTS_AT,
            endsAt: ENDS_AT,
        },
    });

describe('scoring a pool', () => {
    it('fetches each participant in the pool window and reports what they scored', async () => {
        const { scoring, writer, lichess } = setup();
        lichess.addGames('alice', [
            poolGame({ white: 'alice', black: 'dave', at: STARTS_AT + 3_600, winner: 'white' }),
            poolGame({ id: 'a2', white: 'erin', black: 'alice', at: STARTS_AT + 7_200 }),
        ]);
        lichess.addGames('bob', [poolGame({ white: 'bob', black: 'dave', at: STARTS_AT + 60, winner: 'black' })]);

        const outcome = await scoring.publish(POOL);

        expect(writer.scoreTable()).toEqual({ [ALICE.toString()]: 3, [BOB.toString()]: 0 });
        expect(outcome.report.totalPoints).toBe(3);
        expect(lichess.gameQueries.map((query) => query.username).sort()).toEqual(['alice', 'bob']);
        expect(lichess.gameQueries[0]).toMatchObject({ since: STARTS_AT, until: ENDS_AT, perfType: 'blitz', rated: true });
    });

    it('does not count a game two members of the pool played against each other', async () => {
        const { scoring, writer, lichess } = setup();
        lichess.addGames('alice', [poolGame({ white: 'alice', black: 'bob', at: STARTS_AT + 60, winner: 'white' })]);
        lichess.addGames('bob', []);

        await scoring.publish(POOL);

        expect(writer.scoreTable()).toEqual({ [ALICE.toString()]: 0, [BOB.toString()]: 0 });
    });

    it('stops reading a player once the game limit is reached', async () => {
        const { scoring, lichess } = setup({ gameLimit: 3 });
        lichess.addGames(
            'alice',
            Array.from({ length: 40 }, (_, index) =>
                poolGame({
                    id: `g${index}`,
                    white: 'alice',
                    black: `rival${index}`,
                    at: STARTS_AT + (index + 1) * 60,
                    winner: 'white',
                }),
            ),
        );
        lichess.addGames('bob', []);

        await scoring.publish(POOL);

        // Thirty-seven games never left the stub, and would never have left Lichess either.
        expect(lichess.streamed).toEqual(['g0', 'g1', 'g2']);
    });

    it('scores the rest of the pool when one account cannot be read', async () => {
        const { scoring, writer, lichess } = setup();
        lichess.gamesFailFor.add('alice');
        lichess.addGames('bob', [poolGame({ white: 'bob', black: 'dave', at: STARTS_AT + 60, winner: 'white' })]);

        const outcome = await scoring.publish(POOL);

        expect(writer.scoreTable()).toEqual({ [ALICE.toString()]: 0, [BOB.toString()]: 2 });
        expect(outcome.report.scores.find((score) => score.seat.username === 'alice')?.failure).toBeDefined();
    });
});

describe('naming the account behind a seat', () => {
    it('finds a player who moved their Lichess account to another wallet after joining', async () => {
        // Alice re-linked from a third wallet, so the binding for hers is gone. The pool still
        // holds the hash she paid in with, and the account is still bound somewhere.
        const { scoring, writer, lichess } = setup({
            links: [
                { address: CAROL, lichessId: 'alice' },
                { address: BOB, lichessId: 'bob' },
            ],
        });
        lichess.addGames('alice', [poolGame({ white: 'alice', black: 'dave', at: STARTS_AT + 60, winner: 'white' })]);
        lichess.addGames('bob', []);

        await scoring.publish(POOL);

        expect(writer.scoreTable()).toEqual({ [ALICE.toString()]: 2, [BOB.toString()]: 0 });
    });

    it('falls back on the permit it signed when no binding points at the account anymore', async () => {
        const { scoring, writer, lichess } = setup({
            links: [{ address: BOB, lichessId: 'bob' }],
            seats: [{ tonAddress: ALICE.toRawString(), lichessId: 'alice', username: 'alice' }],
        });
        lichess.addGames('alice', [poolGame({ white: 'alice', black: 'dave', at: STARTS_AT + 60, winner: 'white' })]);
        lichess.addGames('bob', []);

        await scoring.publish(POOL);

        expect(writer.scoreTable()).toEqual({ [ALICE.toString()]: 2, [BOB.toString()]: 0 });
    });

    it('ignores a permit whose account is not the one the pool recorded', async () => {
        // The pool is the record of who paid. A permit naming somebody else is a stale hint,
        // and scoring the wrong person's games would be worse than scoring nobody's.
        const { scoring, writer, lichess } = setup({
            links: [{ address: BOB, lichessId: 'bob' }],
            seats: [{ tonAddress: ALICE.toRawString(), lichessId: 'mallory', username: 'mallory' }],
        });
        lichess.addGames('mallory', [
            poolGame({ white: 'mallory', black: 'dave', at: STARTS_AT + 60, winner: 'white' }),
        ]);
        lichess.addGames('bob', []);

        const outcome = await scoring.publish(POOL);

        expect(outcome.report.unresolved.map((seat) => seat.address.toString())).toEqual([ALICE.toString()]);
        expect(writer.scoreTable()).toEqual({ [ALICE.toString()]: 0, [BOB.toString()]: 0 });
        expect(lichess.calls).not.toContain('streamGames:mallory');
    });

    it('still refuses games against a member it could not name', async () => {
        // Alice holds a seat the oracle cannot put a name to, so she is not in the roster by
        // name — but the contract has her account hash, and the opponent's id hashes to it.
        const { scoring, writer, lichess } = setup({ links: [{ address: BOB, lichessId: 'bob' }] });
        lichess.addGames('bob', [poolGame({ white: 'bob', black: 'alice', at: STARTS_AT + 60, winner: 'white' })]);

        const outcome = await scoring.publish(POOL);

        expect(outcome.report.unresolved).toHaveLength(1);
        expect(writer.scoreTable()).toEqual({ [ALICE.toString()]: 0, [BOB.toString()]: 0 });
    });
});

describe('getting the table onto the chain', () => {
    it('splits the report into chunks and closes it with the last one', async () => {
        const participants = Array.from({ length: 7 }, (_, index) => ({
            address: addressOf(20 + index),
            lichessId: `player${index}`,
        }));
        const { scoring, writer, lichess } = setup({ participants, chunkSize: 3 });
        for (const entry of participants) {
            lichess.addGames(entry.lichessId, []);
        }

        const outcome = await scoring.publish(POOL);

        expect(writer.chunks.map((chunk) => chunk.scores.length)).toEqual([3, 3, 1]);
        expect(writer.chunks.map((chunk) => chunk.isFinal)).toEqual([false, false, true]);
        expect(outcome.chunks).toBe(3);
    });

    it('leaves out participants the pool has already scored', async () => {
        // A run that died between chunks: re-reporting a wallet is refused for the whole chunk
        // it travels in, so the second attempt has to carry only what is missing.
        const { scoring, writer, lichess } = setup({
            participants: [
                { address: ALICE, lichessId: 'alice', scorePoints: 4, scoreReported: true },
                { address: BOB, lichessId: 'bob' },
            ],
        });
        lichess.addGames('alice', []);
        lichess.addGames('bob', [poolGame({ white: 'bob', black: 'dave', at: STARTS_AT + 60, winner: 'white' })]);

        await scoring.publish(POOL);

        expect(writer.scoreTable()).toEqual({ [BOB.toString()]: 2 });
        expect(writer.chunks[0].isFinal).toBe(true);
    });

    it('still sends a closing chunk when there is nothing left to report', async () => {
        const { scoring, writer } = setup({ participants: [] });

        await scoring.publish(POOL);

        expect(writer.chunks).toEqual([{ pool: POOL.toRawString(), scores: [], isFinal: true }]);
    });

    it('pokes a pool that is still Running past endsAt, then reports', async () => {
        const { scoring, reader, writer, lichess, pool } = setup({ state: PoolState.RUNNING });
        lichess.addGames('alice', []);
        lichess.addGames('bob', []);
        // Nobody has woken the pool up, and the contract refuses a score in Running. The poke
        // is what moves it on; the service then re-reads and finds it waiting.
        writer.onPoke = () => void reader.add({ ...pool, state: PoolState.AWAITING_RESULTS });

        const outcome = await scoring.publish(POOL);

        expect(outcome.poked).toBe(true);
        expect(writer.pokes).toEqual([POOL.toRawString()]);
        expect(writer.chunks).toHaveLength(1);
    });

    it('gives the poke time to be delivered before giving up on the pass', async () => {
        // The wallet accepting the poke says nothing about the pool having processed it, and
        // reading the state straight back would normally find the pool exactly as it was.
        const { scoring, reader, writer, lichess, pool, slept } = setup({ state: PoolState.RUNNING });
        lichess.addGames('alice', []);
        lichess.addGames('bob', []);
        let looksSincePoke = -1;
        writer.onPoke = () => void (looksSincePoke = 0);
        const read = reader.read.bind(reader);
        reader.read = async (address) => {
            const snapshot = await read(address);
            if (looksSincePoke < 0) {
                return snapshot;
            }
            // The internal message arrives somewhere between the first and the second look.
            looksSincePoke += 1;
            return looksSincePoke >= 2 ? { ...snapshot, state: PoolState.AWAITING_RESULTS } : snapshot;
        };

        const outcome = await scoring.publish(pool.address);

        expect(slept).toEqual([1_000]);
        expect(outcome.chunks).toBe(1);
    });

    it('stops waiting for a poke that never lands, leaving the next pass to retry', async () => {
        const { scoring, writer, slept } = setup({ state: PoolState.RUNNING });

        await expect(scoring.publish(POOL)).rejects.toMatchObject({
            code: ErrorCode.POOL_NOT_AWAITING_RESULTS,
        });
        expect(slept).toEqual([1_000, 1_000, 1_000]);
        expect(writer.chunks).toHaveLength(0);
    });

    it('refuses to report before the tournament window closes', async () => {
        const { scoring, writer } = setup({ state: PoolState.RUNNING, now: ENDS_AT - 1 });

        await expect(scoring.publish(POOL)).rejects.toMatchObject({ code: ErrorCode.POOL_STILL_RUNNING });
        expect(writer.chunks).toHaveLength(0);
    });

    it('refuses to report a pool that is already past the point of accepting one', async () => {
        const { scoring, writer } = setup({ state: PoolState.QUARANTINE });

        await expect(scoring.publish(POOL)).rejects.toMatchObject({
            code: ErrorCode.POOL_NOT_AWAITING_RESULTS,
        });
        expect(writer.chunks).toHaveLength(0);
    });

    it('sends nothing to a pool that reports to a different oracle', async () => {
        const { scoring, writer } = setup({ oracleAddress: addressOf(99) });

        await expect(scoring.publish(POOL)).rejects.toMatchObject({ code: ErrorCode.WRONG_ORACLE });
        expect(writer.chunks).toHaveLength(0);
    });
});

/**
 * The table anybody may read while the tournament is on.
 *
 * The rules behind it are the ones already checked above — it is the same pass — so what is
 * being checked here is the price of an answer. Every one of these tests is about the same
 * failure: a page that shows a live table is refreshed by a timer and by everyone who opens
 * it, and a pass per reader is a stream of games per participant per reader against a site
 * that bans by IP. The ban would land on the oracle that still owes this pool a report.
 */
describe('the live table', () => {
    const running = (options: SetupOptions = {}) =>
        setup({ state: PoolState.RUNNING, now: STARTS_AT + 60, ...options });

    it('scores a tournament that is still being played', async () => {
        const { scoring, lichess } = running();
        lichess.addGames('alice', [poolGame({ white: 'alice', black: 'dave', at: STARTS_AT + 30, winner: 'white' })]);
        lichess.addGames('bob', []);

        const { report, computedAt } = await scoring.standings(POOL);

        expect(computedAt).toBe(STARTS_AT + 60);
        expect(report.totalPoints).toBe(2);
        expect(report.scores.map((score) => [score.seat.username, score.card.points])).toEqual([
            ['alice', 2],
            ['bob', 0],
        ]);
    });

    it('reads Lichess once however many times it is asked inside the TTL', async () => {
        const { scoring, lichess } = running();
        lichess.addGames('alice', []);
        lichess.addGames('bob', []);

        for (let attempt = 0; attempt < 5; attempt++) {
            await scoring.standings(POOL);
        }

        expect(lichess.gameQueries).toHaveLength(2);
    });

    it('joins the pass already running instead of starting a second one', async () => {
        // Two tabs opened together, or a page and its own refresh timer: both arrive before
        // anything has been cached, and a cache written at the end of the pass cannot help.
        const { scoring, lichess } = running();
        lichess.addGames('alice', []);
        lichess.addGames('bob', []);

        const [first, second] = await Promise.all([scoring.standings(POOL), scoring.standings(POOL)]);

        expect(lichess.gameQueries).toHaveLength(2);
        expect(second).toBe(first);
    });

    it('computes again once the TTL is over', async () => {
        const { scoring, lichess, clock } = running({ standingsTtlSeconds: 300 });
        lichess.addGames('alice', []);
        lichess.addGames('bob', []);

        await scoring.standings(POOL);
        clock.now += 299;
        await scoring.standings(POOL);
        expect(lichess.gameQueries).toHaveLength(2);

        clock.now += 1;
        const fresh = await scoring.standings(POOL);

        expect(lichess.gameQueries).toHaveLength(4);
        expect(fresh.computedAt).toBe(STARTS_AT + 60 + 300);
    });

    it('caches each pool on its own', async () => {
        const { scoring, reader, lichess } = running();
        const second = reader.add(otherPool(addressOf(23), PoolState.RUNNING));
        lichess.addGames('alice', []);
        lichess.addGames('bob', []);

        await scoring.standings(POOL);
        await scoring.standings(second.address);
        await scoring.standings(POOL);

        expect(lichess.gameQueries).toHaveLength(2);
        expect(reader.reads.filter((raw) => raw === second.address.toRawString())).toHaveLength(1);
    });

    it('remembers nothing about a pass that failed', async () => {
        // A minute the endpoint was down must not become five minutes of an error being served
        // from cache, and a table that could not be computed must not replace the last one.
        const { scoring, reader, lichess } = running();
        lichess.addGames('alice', []);
        lichess.addGames('bob', []);
        const read = reader.read.bind(reader);
        let failNext = true;
        reader.read = async (address) => {
            if (failNext) {
                failNext = false;
                throw OracleError.upstream(ErrorCode.CHAIN_UNAVAILABLE, 'Could not read the pool');
            }
            return read(address);
        };

        await expect(scoring.standings(POOL)).rejects.toMatchObject({ code: ErrorCode.CHAIN_UNAVAILABLE });
        const table = await scoring.standings(POOL);

        expect(table.report.scores).toHaveLength(2);
    });

    it('refuses a pool whose tournament has not started', async () => {
        const { scoring, lichess } = setup({ state: PoolState.REGISTRATION, now: STARTS_AT - 60 });

        await expect(scoring.standings(POOL)).rejects.toMatchObject({ code: ErrorCode.NO_LIVE_STANDINGS });
        expect(lichess.calls).toHaveLength(0);
    });

    it('refuses a pool that is over, because the contract holds its score', async () => {
        for (const state of [PoolState.FINALIZED, PoolState.CANCELLED]) {
            const { scoring, lichess } = setup({ state });

            await expect(scoring.standings(POOL)).rejects.toMatchObject({
                code: ErrorCode.NO_LIVE_STANDINGS,
                status: 409,
            });
            expect(lichess.calls).toHaveLength(0);
        }
    });

    it('answers for a pool that is waiting for its score and for one in quarantine', async () => {
        for (const state of [PoolState.AWAITING_RESULTS, PoolState.QUARANTINE]) {
            const { scoring, lichess } = setup({ state });
            lichess.addGames('alice', []);
            lichess.addGames('bob', []);

            await expect(scoring.standings(POOL)).resolves.toMatchObject({ computedAt: NOW });
        }
    });

    it('says nothing about a pool that reports to a different oracle', async () => {
        // Its roster would be resolved from permits this oracle never signed, so the table
        // would be a list of wallets with nothing next to them, offered as if it meant something.
        const { scoring, lichess } = running({ oracleAddress: addressOf(99) });

        await expect(scoring.standings(POOL)).rejects.toMatchObject({ code: ErrorCode.WRONG_ORACLE });
        expect(lichess.calls).toHaveLength(0);
    });
});

describe('the quarantine sweep', () => {
    it('disqualifies an account Lichess flagged, and only that one', async () => {
        const { scoring, writer, lichess } = setup({ state: PoolState.QUARANTINE });
        lichess.addUser(blitzUser({ id: 'alice', tosViolation: true }));
        lichess.addUser(blitzUser({ id: 'bob' }));

        const outcome = await scoring.sweepQuarantine(POOL);

        expect(outcome.checked).toBe(2);
        expect(writer.disqualifications).toEqual([{ pool: POOL.toRawString(), player: ALICE.toRawString() }]);
    });

    it('leaves a closed account alone: it already scores nothing', async () => {
        const { scoring, writer, lichess } = setup({ state: PoolState.QUARANTINE });
        lichess.addUser(blitzUser({ id: 'alice', disabled: true }));
        lichess.addUser(blitzUser({ id: 'bob' }));

        await scoring.sweepQuarantine(POOL);

        expect(writer.disqualifications).toHaveLength(0);
    });

    it('does not disqualify somebody twice', async () => {
        const { scoring, writer, lichess } = setup({
            state: PoolState.QUARANTINE,
            participants: [
                { address: ALICE, lichessId: 'alice', disqualified: true },
                { address: BOB, lichessId: 'bob' },
            ],
        });
        lichess.addUser(blitzUser({ id: 'alice', tosViolation: true }));
        lichess.addUser(blitzUser({ id: 'bob' }));

        const outcome = await scoring.sweepQuarantine(POOL);

        expect(outcome.checked).toBe(1);
        expect(writer.disqualifications).toHaveLength(0);
    });

    it('keeps quiet about an account it could not re-check', async () => {
        // Not being able to ask is not a conviction, and the contract cannot undo this one.
        const { scoring, writer, lichess } = setup({ state: PoolState.QUARANTINE });
        lichess.addUser(blitzUser({ id: 'bob' }));

        await scoring.sweepQuarantine(POOL);

        expect(writer.disqualifications).toHaveLength(0);
    });

    it('refuses to disqualify outside the quarantine', async () => {
        const { scoring, writer } = setup({ state: PoolState.FINALIZED });

        await expect(scoring.sweepQuarantine(POOL)).rejects.toMatchObject({
            code: ErrorCode.POOL_NOT_IN_QUARANTINE,
        });
        expect(writer.disqualifications).toHaveLength(0);
    });
});

describe('the watcher', () => {
    it('reports a pool that is waiting and sweeps one in quarantine, without being asked', async () => {
        const { scoring, reader, writer, lichess, ledger } = setup();
        lichess.addGames('alice', []);
        lichess.addGames('bob', []);
        await ledger.record({
            poolAddress: POOL.toRawString(),
            tonAddress: ALICE.toRawString(),
            lichessId: 'alice',
            username: 'alice',
            issuedAt: STARTS_AT,
        });

        const watcher = new PoolWatcher(
            { reader, scoring, ledger, now: () => NOW, logger: silentLogger },
            watching(),
        );

        await watcher.pass();
        expect(writer.chunks).toHaveLength(1);
    });

    it('decides from the phase and the clock, without downloading the roster', async () => {
        // A pass that pulls a dictionary of up to 255 participants per pool, once a minute, to
        // then look only at how many there are — and the three actions it may take each re-read
        // the pool in full anyway. The saving is on the endpoint the live pools share.
        const { scoring, reader, ledger } = setup({ state: PoolState.RUNNING, endsAt: NOW + 3_600 });
        await ledger.record({
            poolAddress: POOL.toRawString(),
            tonAddress: ALICE.toRawString(),
            lichessId: 'alice',
            username: 'alice',
            issuedAt: STARTS_AT,
        });

        const watcher = new PoolWatcher(
            { reader, scoring, ledger, now: () => NOW, logger: silentLogger },
            watching(),
        );

        await watcher.pass();

        expect(reader.reads).toEqual([POOL.toRawString()]);
        expect(reader.rosterReads).toEqual([]);
    });

    it('wakes a pool that slept through its own start', async () => {
        // Nobody is paid to poke a pool, so a pool with no traffic can sit in Registration
        // long after the tournament it was for should have finished.
        const { scoring, reader, writer, ledger } = setup({ state: PoolState.REGISTRATION });
        await ledger.record({
            poolAddress: POOL.toRawString(),
            tonAddress: ALICE.toRawString(),
            lichessId: 'alice',
            username: 'alice',
            issuedAt: STARTS_AT,
        });

        const watcher = new PoolWatcher(
            { reader, scoring, ledger, now: () => NOW, logger: silentLogger },
            watching(),
        );

        await watcher.pass();

        expect(writer.pokes).toEqual([POOL.toRawString()]);
        expect(writer.chunks).toHaveLength(0);
    });

    it('leaves a quarantine that is still running alone, without asking Lichess again', async () => {
        // A flag Lichess raises is not taken back, so only the last look decides anything.
        // Looking on every pass would ask about every participant every minute for as long as
        // the quarantine lasts — days, at the 72 hours the specification asks for.
        const { scoring, reader, writer, lichess, ledger } = setup({
            state: PoolState.QUARANTINE,
            quarantineUntil: NOW + 3_600,
        });
        await ledger.record({
            poolAddress: POOL.toRawString(),
            tonAddress: ALICE.toRawString(),
            lichessId: 'alice',
            username: 'alice',
            issuedAt: STARTS_AT,
        });

        const watcher = new PoolWatcher(
            { reader, scoring, ledger, now: () => NOW, logger: silentLogger },
            watching(),
        );

        await watcher.pass();

        expect(lichess.calls).toHaveLength(0);
        expect(writer.pokes).toHaveLength(0);
        expect(writer.disqualifications).toHaveLength(0);
    });

    it('releases the money once the quarantine is over, after one last look at Lichess', async () => {
        // Otherwise the score is public, the payouts are unlocked, and the pool waits in
        // Quarantine for whoever happens to open its page — nobody is paid to poke it.
        const { scoring, reader, writer, lichess, ledger } = setup({
            state: PoolState.QUARANTINE,
            quarantineUntil: NOW - 1,
        });
        lichess.addUser(blitzUser({ id: 'alice' }));
        lichess.addUser(blitzUser({ id: 'bob' }));
        await ledger.record({
            poolAddress: POOL.toRawString(),
            tonAddress: ALICE.toRawString(),
            lichessId: 'alice',
            username: 'alice',
            issuedAt: STARTS_AT,
        });

        const watcher = new PoolWatcher(
            { reader, scoring, ledger, now: () => NOW, logger: silentLogger },
            watching(),
        );

        await watcher.pass();

        expect(lichess.calls).toEqual(['getUser:alice', 'getUser:bob']);
        expect(writer.pokes).toEqual([POOL.toRawString()]);
        expect(writer.disqualifications).toHaveLength(0);
    });

    it('disqualifies a cheater before it releases the money, not after', async () => {
        const { scoring, reader, writer, lichess, ledger } = setup({
            state: PoolState.QUARANTINE,
            quarantineUntil: NOW - 1,
        });
        lichess.addUser(blitzUser({ id: 'alice', tosViolation: true }));
        lichess.addUser(blitzUser({ id: 'bob' }));
        await ledger.record({
            poolAddress: POOL.toRawString(),
            tonAddress: ALICE.toRawString(),
            lichessId: 'alice',
            username: 'alice',
            issuedAt: STARTS_AT,
        });
        // The order is the whole point: a poke that arrives first finalizes the pool with the
        // cheater's score still standing, and no message can take a payout back.
        let disqualifiedByThen = -1;
        writer.onPoke = () => void (disqualifiedByThen = writer.disqualifications.length);

        const watcher = new PoolWatcher(
            { reader, scoring, ledger, now: () => NOW, logger: silentLogger },
            watching(),
        );

        await watcher.pass();

        expect(writer.disqualifications).toEqual([{ pool: POOL.toRawString(), player: ALICE.toRawString() }]);
        expect(disqualifiedByThen).toBe(1);
    });

    it('leaves the last poke to whoever wants paying, for as long as the grace lasts', async () => {
        // The one message the oracle can hand over: getting paid needs FINALIZED, so the first
        // person who wants their share sends it and the share is what pays them for it. The
        // verdict still lands at the end of the quarantine, because that is the earliest moment
        // somebody else can finalize the pool.
        const { scoring, reader, writer, lichess, ledger } = setup({
            state: PoolState.QUARANTINE,
            quarantineUntil: NOW - 1,
        });
        lichess.addUser(blitzUser({ id: 'alice' }));
        lichess.addUser(blitzUser({ id: 'bob' }));
        await ledger.record({
            poolAddress: POOL.toRawString(),
            tonAddress: ALICE.toRawString(),
            lichessId: 'alice',
            username: 'alice',
            issuedAt: STARTS_AT,
        });

        const watcher = new PoolWatcher(
            { reader, scoring, ledger, now: () => NOW, logger: silentLogger },
            watching({ finalizeGraceSeconds: 300 }),
        );

        await watcher.pass();

        expect(lichess.calls).toEqual(['getUser:alice', 'getUser:bob']);
        expect(writer.pokes).toHaveLength(0);
    });

    it('sends the poke itself once the grace is up and nobody else has', async () => {
        // The waiting is an economy, not a policy: a pool that nobody claims from still has to
        // reach the state where claiming is possible, or the money waits for a page to be opened.
        const { scoring, reader, writer, lichess, ledger } = setup({
            state: PoolState.QUARANTINE,
            quarantineUntil: NOW - 301,
        });
        lichess.addUser(blitzUser({ id: 'alice' }));
        lichess.addUser(blitzUser({ id: 'bob' }));
        await ledger.record({
            poolAddress: POOL.toRawString(),
            tonAddress: ALICE.toRawString(),
            lichessId: 'alice',
            username: 'alice',
            issuedAt: STARTS_AT,
        });

        const watcher = new PoolWatcher(
            { reader, scoring, ledger, now: () => NOW, logger: silentLogger },
            watching({ finalizeGraceSeconds: 300 }),
        );

        await watcher.pass();

        expect(writer.pokes).toEqual([POOL.toRawString()]);
    });

    it('looks at Lichess once when the quarantine ends, however long it waits after that', async () => {
        // The verdict and the poke used to travel on the same pass, so the check was naturally
        // once. Now they are apart, and a check per pass would be one request per participant
        // per minute for the whole grace — the traffic that gets an IP banned.
        const { scoring, reader, writer, lichess, ledger } = setup({
            state: PoolState.QUARANTINE,
            quarantineUntil: NOW - 1,
        });
        lichess.addUser(blitzUser({ id: 'alice' }));
        lichess.addUser(blitzUser({ id: 'bob' }));
        await ledger.record({
            poolAddress: POOL.toRawString(),
            tonAddress: ALICE.toRawString(),
            lichessId: 'alice',
            username: 'alice',
            issuedAt: STARTS_AT,
        });

        const watcher = new PoolWatcher(
            { reader, scoring, ledger, now: () => NOW, logger: silentLogger },
            watching({ finalizeGraceSeconds: 300 }),
        );

        await watcher.pass();
        await watcher.pass();
        await watcher.pass();

        expect(lichess.calls).toEqual(['getUser:alice', 'getUser:bob']);
        expect(writer.pokes).toHaveLength(0);
    });

    it('holds the poke back when the last look at Lichess could not be acted on', async () => {
        // A disqualification that was not sent is a cheater still in the divisor, and the poke
        // that follows pays everybody out around them. Better a pool that stays locked for
        // another pass than one that pays on a verdict nobody managed to record.
        const { scoring, reader, writer, lichess, ledger } = setup({
            state: PoolState.QUARANTINE,
            quarantineUntil: NOW - 1,
        });
        lichess.addUser(blitzUser({ id: 'alice', tosViolation: true }));
        lichess.addUser(blitzUser({ id: 'bob' }));
        await ledger.record({
            poolAddress: POOL.toRawString(),
            tonAddress: ALICE.toRawString(),
            lichessId: 'alice',
            username: 'alice',
            issuedAt: STARTS_AT,
        });
        let sends = 0;
        writer.onDisqualify = () => {
            sends += 1;
            if (sends === 1) {
                throw OracleError.upstream(ErrorCode.CHAIN_UNAVAILABLE, 'Could not send from the oracle wallet');
            }
        };

        const watcher = new PoolWatcher(
            { reader, scoring, ledger, now: () => NOW, logger: silentLogger },
            watching(),
        );

        await watcher.pass();
        expect(writer.pokes).toHaveLength(0);

        await watcher.pass();
        expect(writer.disqualifications).toEqual([{ pool: POOL.toRawString(), player: ALICE.toRawString() }]);
        expect(writer.pokes).toEqual([POOL.toRawString()]);
    });

    it('carries on after a pool it cannot reach', async () => {
        const { scoring, reader, writer, lichess, ledger, pool } = setup();
        lichess.addGames('alice', []);
        lichess.addGames('bob', []);
        for (const address of [addressOf(77), pool.address]) {
            await ledger.record({
                poolAddress: address.toRawString(),
                tonAddress: ALICE.toRawString(),
                lichessId: 'alice',
                username: 'alice',
                issuedAt: STARTS_AT,
            });
        }

        const watcher = new PoolWatcher(
            { reader, scoring, ledger, now: () => NOW, logger: silentLogger },
            watching(),
        );

        await watcher.pass();

        expect(writer.chunks).toHaveLength(1);
    });

    it('stops reading a pool that has settled, and keeps reading the one next to it', async () => {
        // The watch list is built from every permit this oracle ever signed, so it only grows.
        // A pool that paid out months ago would otherwise be read once a minute forever, and
        // what that spends is the endpoint the live pool next to it depends on.
        const { scoring, reader, ledger } = setup({ state: PoolState.QUARANTINE, quarantineUntil: NOW + 3_600 });
        const finished = reader.add(otherPool(addressOf(21), PoolState.FINALIZED));
        for (const address of [POOL, finished.address]) {
            await ledger.record({
                poolAddress: address.toRawString(),
                tonAddress: ALICE.toRawString(),
                lichessId: 'alice',
                username: 'alice',
                issuedAt: STARTS_AT,
            });
        }
        const notes: { message: string; fields?: Record<string, unknown> }[] = [];

        const watcher = new PoolWatcher(
            {
                reader,
                scoring,
                ledger,
                now: () => NOW,
                logger: { ...silentLogger, info: (message, fields) => void notes.push({ message, fields }) },
            },
            watching(),
        );

        await watcher.pass();
        await watcher.pass();

        const reads = (address: Address) => reader.reads.filter((raw) => raw === address.toRawString()).length;
        expect(reads(finished.address)).toBe(1);
        expect(reads(POOL)).toBe(2);
        expect(notes).toHaveLength(1);
        expect(notes[0].fields).toMatchObject({ pool: finished.address.toString(), state: 'FINALIZED' });
    });

    it('keeps a pool it could not read, because a failed read says nothing about its state', async () => {
        // Otherwise one bad minute from the endpoint retires a pool the oracle still owes a
        // score to, and the pool self-cancels on `oracleDeadline` while the oracle sits idle.
        const { scoring, ledger } = setup();
        await ledger.record({
            poolAddress: POOL.toRawString(),
            tonAddress: ALICE.toRawString(),
            lichessId: 'alice',
            username: 'alice',
            issuedAt: STARTS_AT,
        });
        let attempts = 0;
        const unreachable = async () => {
            attempts += 1;
            throw OracleError.upstream(ErrorCode.CHAIN_UNAVAILABLE, 'Could not read the pool');
        };

        const watcher = new PoolWatcher(
            {
                reader: { read: unreachable, summary: unreachable },
                scoring,
                ledger,
                now: () => NOW,
                logger: silentLogger,
            },
            watching(),
        );

        await watcher.pass();
        await watcher.pass();

        expect(attempts).toBe(2);
    });

    it('drops a pool named in the config once it is over, same as any other', async () => {
        // WATCH_POOLS is the list an operator adds by hand, and it reaches the pass through a
        // different branch than the ledger does. Being named is a reason to look, not a reason
        // to keep looking after there is nothing left to see.
        const { scoring, reader, ledger } = setup();
        const cancelled = reader.add(otherPool(addressOf(22), PoolState.CANCELLED));

        const watcher = new PoolWatcher(
            { reader, scoring, ledger, now: () => NOW, logger: silentLogger },
            watching({ extraPools: [cancelled.address] }),
        );

        await watcher.pass();
        await watcher.pass();

        expect(reader.reads).toEqual([cancelled.address.toRawString()]);
    });

    it('says why it skipped a pool, and not merely that it did', async () => {
        // A pass that could not read and a send whose confirmation never arrived are the same
        // sentence with the cause stripped off, and only one of them may already be in flight.
        const { scoring, ledger } = setup();
        await ledger.record({
            poolAddress: POOL.toRawString(),
            tonAddress: ALICE.toRawString(),
            lichessId: 'alice',
            username: 'alice',
            issuedAt: STARTS_AT,
        });
        const warnings: { message: string; fields?: Record<string, unknown> }[] = [];
        const unreachable = async () => {
            throw OracleError.upstream(ErrorCode.CHAIN_UNAVAILABLE, 'Could not read the pool', {
                cause: 'Error: socket hang up',
            });
        };

        const watcher = new PoolWatcher(
            {
                reader: { read: unreachable, summary: unreachable },
                scoring,
                ledger,
                now: () => NOW,
                logger: { ...silentLogger, warn: (message, fields) => void warnings.push({ message, fields }) },
            },
            watching(),
        );

        await watcher.pass();

        expect(warnings).toHaveLength(1);
        expect(warnings[0].fields).toMatchObject({
            pool: POOL.toString(),
            error: ErrorCode.CHAIN_UNAVAILABLE,
            cause: 'Error: socket hang up',
        });
    });
});
