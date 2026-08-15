import { PoolState } from '../src/chain/contracts';
import { listedPools, liveTable, phaseFromOracle } from '../src/oracle/view';
import {
    ALICE,
    BOB,
    BUY_IN,
    CAROL,
    UNIT,
    addressOf,
    listedPool,
    poolListing,
    poolView,
    seat,
    standings,
} from './helpers/pool';

/**
 * What a screen is allowed to show when two sources describe the same pool.
 *
 * The rule these tests hold to is one: the contract decides, the oracle fills in. A pool with the
 * oracle switched off must still show every seat, every buy-in and every share the chain knows
 * about, and a provisional number must never appear next to a seat the contract has already
 * scored — that pairing is how a table that says one thing ends up beside a payout that says
 * another.
 */

describe('phaseFromOracle', () => {
    it('reads the lowercase names the service sends', () => {
        expect(phaseFromOracle('registration')).toBe('REGISTRATION');
        expect(phaseFromOracle('awaiting_results')).toBe('AWAITING_RESULTS');
        expect(phaseFromOracle('cancelled')).toBe('CANCELLED');
    });

    it('reads an unknown phase as uninitialized rather than throwing', () => {
        expect(phaseFromOracle('gone_fishing')).toBe('UNINITIALIZED');
        expect(phaseFromOracle('')).toBe('UNINITIALIZED');
    });
});

describe('liveTable with no answer from the oracle', () => {
    it('keeps every seat, in registration order, with no numbers invented', () => {
        const pool = poolView({ state: PoolState.RUNNING, seats: [seat(ALICE), seat(BOB), seat(CAROL)] });

        const table = liveTable(pool, null);

        expect(table.rows.map((row) => row.seat.address)).toEqual([ALICE, BOB, CAROL]);
        expect(table.rows.map((row) => row.points)).toEqual([null, null, null]);
        expect(table.rows.map((row) => row.share)).toEqual([null, null, null]);
        expect(table.rows.map((row) => row.username)).toEqual([null, null, null]);
        expect(table.provisional).toBe(false);
        expect(table.totalPoints).toBeNull();
        expect(table.computedAt).toBeNull();
    });

    it('still pays out from the chain on a finalized pool', () => {
        const pool = poolView({
            state: PoolState.FINALIZED,
            seats: [
                seat(ALICE, { scorePoints: 6, scoreReported: true }),
                seat(BOB, { scorePoints: 2, scoreReported: true }),
            ],
        });

        const table = liveTable(pool, null);

        expect(table.provisional).toBe(false);
        expect(table.totalPoints).toBe(8);
        // 200 tUSDT in the pot, divided 6:2.
        expect(table.rows.map((row) => row.share)).toEqual([150n * UNIT, 50n * UNIT]);
    });
});

describe('liveTable while the tournament is on', () => {
    const pool = poolView({
        state: PoolState.RUNNING,
        seats: [seat(ALICE), seat(BOB), seat(CAROL)],
    });

    const live = standings([
        { address: ALICE, points: 2, username: 'alice' },
        { address: BOB, points: 6, username: 'bob' },
        { address: CAROL, points: 0, username: 'carol' },
    ]);

    it('names the accounts the chain only stores a hash of', () => {
        expect(liveTable(pool, live).rows.map((row) => row.username)).toEqual(['bob', 'alice', 'carol']);
    });

    it('sorts by points and marks every number as provisional', () => {
        const table = liveTable(pool, live);

        expect(table.rows.map((row) => row.points)).toEqual([6, 2, 0]);
        expect(table.rows.every((row) => row.provisional)).toBe(true);
        expect(table.provisional).toBe(true);
        expect(table.totalPoints).toBe(8);
        expect(table.computedAt).toBe(live.computedAt);
    });

    it('divides the pot the way the contract will, from the points it has now', () => {
        const shares = liveTable(pool, live).rows.map((row) => row.share);

        // 300 tUSDT in the pot, 8 points scored: 6:2:0.
        expect(shares).toEqual([225n * UNIT, 75n * UNIT, 0n]);
    });

    it('matches the final table once the same points reach the chain', () => {
        const provisional = liveTable(pool, live);
        const settled = liveTable(
            poolView({
                state: PoolState.FINALIZED,
                seats: [
                    seat(ALICE, { scorePoints: 2, scoreReported: true }),
                    seat(BOB, { scorePoints: 6, scoreReported: true }),
                    seat(CAROL, { scorePoints: 0, scoreReported: true }),
                ],
            }),
            null,
        );

        expect(provisional.rows.map((row) => row.share)).toEqual(settled.rows.map((row) => row.share));
        expect(provisional.rows.map((row) => row.seat.address.toString())).toEqual(
            settled.rows.map((row) => row.seat.address.toString()),
        );
    });

    it('shows no share at all until somebody has scored', () => {
        const table = liveTable(
            pool,
            standings([
                { address: ALICE, points: 0 },
                { address: BOB, points: 0 },
                { address: CAROL, points: 0 },
            ]),
        );

        // Not zero and not the buy-in: nobody is owed anything yet, and a buy-in shown as a share
        // is what a cancelled pool pays, not a running one.
        expect(table.rows.map((row) => row.share)).toEqual([null, null, null]);
        expect(table.totalPoints).toBe(0);
    });

    it('carries the games behind each number', () => {
        const table = liveTable(
            pool,
            standings([{ address: ALICE, points: 4, countedGames: 3, gamesSeen: 11 }]),
        );
        const alice = table.rows.find((row) => row.seat.address.equals(ALICE));

        expect(alice).toMatchObject({ countedGames: 3, gamesSeen: 11 });
    });
});

describe('liveTable when the two sources disagree about who is in the pool', () => {
    it('keeps a seat the oracle has not seen yet', () => {
        // The list is a cached snapshot; somebody who joined after it is on the chain and not in it.
        const pool = poolView({ state: PoolState.RUNNING, seats: [seat(ALICE), seat(CAROL)] });

        const table = liveTable(pool, standings([{ address: ALICE, points: 4, username: 'alice' }]));

        expect(table.rows).toHaveLength(2);
        const carol = table.rows.find((row) => row.seat.address.equals(CAROL));
        expect(carol).toMatchObject({ username: null, points: null, provisional: false, share: null });
    });

    it('ignores a row for an address with no seat', () => {
        const pool = poolView({ state: PoolState.RUNNING, seats: [seat(ALICE)] });

        const table = liveTable(
            pool,
            standings([
                { address: ALICE, points: 4 },
                { address: addressOf(42), points: 99 },
            ]),
        );

        expect(table.rows).toHaveLength(1);
        expect(table.rows[0].points).toBe(4);
    });

    it('survives a row whose address does not parse', () => {
        const pool = poolView({ state: PoolState.RUNNING, seats: [seat(ALICE)] });

        const table = liveTable(
            pool,
            standings([
                { address: 'not-an-address', points: 99 },
                { address: ALICE, points: 4 },
            ]),
        );

        expect(table.rows[0]).toMatchObject({ points: 4, provisional: true });
    });
});

describe('liveTable once the report starts landing on the chain', () => {
    it('prefers the published score and stops calling it provisional', () => {
        const pool = poolView({
            state: PoolState.QUARANTINE,
            seats: [
                seat(ALICE, { scorePoints: 6, scoreReported: true }),
                seat(BOB, { scorePoints: 2, scoreReported: true }),
            ],
        });

        // A stale pass, or one that read a game the report did not include. Either way it loses.
        const table = liveTable(
            pool,
            standings([
                { address: ALICE, points: 1 },
                { address: BOB, points: 9 },
            ]),
        );

        expect(table.rows.map((row) => row.points)).toEqual([6, 2]);
        expect(table.provisional).toBe(false);
        expect(table.totalPoints).toBe(8);
    });

    it('marks the rows that are published and the ones that are not, in the same table', () => {
        // The report arrives in chunks and the pool stays in AwaitingResults until the last one, so
        // half a roster can be final while the rest is still a count.
        const pool = poolView({
            state: PoolState.AWAITING_RESULTS,
            seats: [seat(ALICE, { scorePoints: 6, scoreReported: true }), seat(BOB)],
        });

        const table = liveTable(
            pool,
            standings([
                { address: ALICE, points: 6 },
                { address: BOB, points: 2 },
            ]),
        );

        expect(table.rows.map((row) => [row.points, row.provisional])).toEqual([
            [6, false],
            [2, true],
        ]);
        expect(table.provisional).toBe(true);
        // Published points over an unfinished total is a fraction nobody can reproduce, so the
        // row that is already final shows no share until the rest of the report lands.
        // 200 tUSDT in the pot, 8 points counted, 2 of them Bob's.
        expect(table.rows.map((row) => row.share)).toEqual([null, 50n * UNIT]);
    });

    it('keeps the oracle out of a disqualified seat', () => {
        const pool = poolView({
            state: PoolState.QUARANTINE,
            seats: [
                seat(ALICE, { scorePoints: 6, scoreReported: true }),
                seat(BOB, { scorePoints: 4, scoreReported: true, disqualified: true }),
            ],
        });

        const table = liveTable(pool, standings([{ address: BOB, points: 4, username: 'bob' }]));
        const bob = table.rows.find((row) => row.seat.address.equals(BOB));

        expect(bob).toMatchObject({ provisional: false, share: 0n, username: 'bob' });
        // The disqualified buy-in stays in the pot, so the one player left takes all 200.
        expect(table.rows.find((row) => row.seat.address.equals(ALICE))?.share).toBe(200n * UNIT);
    });

    it('hands back the buy-in on a cancelled pool and shows no points at all', () => {
        const pool = poolView({ state: PoolState.CANCELLED, seats: [seat(ALICE), seat(BOB)] });

        const table = liveTable(pool, standings([{ address: ALICE, points: 8, username: 'alice' }]));

        expect(table.rows.map((row) => row.share)).toEqual([BUY_IN, BUY_IN]);
        // A cancelled pool divides nothing, so a count of any kind next to a refund is noise that
        // reads as a score somebody was cheated out of. The login stays: it is still useful.
        expect(table.rows.map((row) => row.points)).toEqual([null, null]);
        expect(table.rows[0].username).toBe('alice');
        expect(table.provisional).toBe(false);
        expect(table.totalPoints).toBeNull();
    });
});

describe('listedPools', () => {
    it('is empty, not broken, with no answer', () => {
        expect(listedPools(null)).toEqual([]);
    });

    it('keeps the order the oracle chose and converts what it sent', () => {
        const listing = poolListing([
            listedPool(addressOf(11), { state: 'running', pot: (300n * UNIT).toString(), open: false }),
            listedPool(addressOf(12), { state: 'registration', pot: (100n * UNIT).toString() }),
        ]);

        const rows = listedPools(listing);

        expect(rows.map((row) => row.address)).toEqual([addressOf(11).toString(), addressOf(12).toString()]);
        expect(rows.map((row) => row.phase)).toEqual(['RUNNING', 'REGISTRATION']);
        expect(rows.map((row) => row.pot)).toEqual([300n * UNIT, 100n * UNIT]);
        expect(rows[0].buyIn).toBe(BUY_IN);
    });

    it('filters on the flag the oracle sent, not on the phase', () => {
        // A pool in registration whose seats ran out is in registration and closed; the flag knows.
        const listing = poolListing([
            listedPool(addressOf(11), { state: 'registration', open: false }),
            listedPool(addressOf(12), { state: 'registration', open: true }),
        ]);

        expect(listedPools(listing, { openOnly: true }).map((row) => row.address)).toEqual([
            addressOf(12).toString(),
        ]);
        expect(listedPools(listing, { openOnly: false })).toHaveLength(2);
    });

    it('keeps a row whose amounts make no sense, with the amounts blank', () => {
        const listing = poolListing([listedPool(addressOf(11), { pot: 'a lot', buyIn: '' })]);

        expect(listedPools(listing)[0]).toMatchObject({
            address: addressOf(11).toString(),
            pot: null,
            buyIn: null,
            phase: 'REGISTRATION',
        });
    });

    it('passes the marks a settled pool carries through', () => {
        const listing = poolListing([
            listedPool(addressOf(11), { state: 'finalized', settled: true, open: false, whitelistEnabled: true }),
        ]);

        expect(listedPools(listing)[0]).toMatchObject({ settled: true, open: false, whitelistEnabled: true });
    });
});
