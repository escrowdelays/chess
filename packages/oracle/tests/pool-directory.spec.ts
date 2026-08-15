import { Address } from '@ton/core';

import { PoolState } from '../src/chain/contract-wrappers';
import { ErrorCode } from '../src/errors';
import { MemorySeatLedger, type SeatRecord } from '../src/permits/ledger';
import { silentLogger } from '../src/logger';
import { PoolDirectory } from '../src/pools/directory';
import { addressOf, poolSnapshot, StubPoolReader, type ParticipantInput } from './helpers/pool';

/**
 * The list of pools, which is the one endpoint whose cost grows with the tournament and not
 * with the traffic.
 *
 * Two things are being checked here, and neither is arithmetic. The first is what the list is
 * made of: the seat ledger plus `WATCH_POOLS`, with nothing hidden — a finished pool is a row
 * with a mark on it, not an absence. The second is what an answer costs: one read per pool per
 * TTL no matter how many people are looking, and the flags that depend on the clock recomputed
 * every time even when the rows are not.
 */

const NOW = 1_800_000_000;

const ALICE = addressOf(1);
const BOB = addressOf(2);

type PoolInput = {
    address: Address;
    state?: number;
    registrationDeadline?: number;
    startsAt?: number;
    endsAt?: number;
    participants?: ParticipantInput[];
    maxParticipants?: number;
    buyIn?: bigint;
    whitelist?: Address[];
};

const poolFor = (input: PoolInput) =>
    poolSnapshot({
        address: input.address,
        state: input.state ?? PoolState.REGISTRATION,
        participants: input.participants,
        config: {
            oraclePublicKey: 1n,
            registrationDeadline: input.registrationDeadline ?? NOW + 3_600,
            startsAt: input.startsAt ?? NOW + 7_200,
            endsAt: input.endsAt ?? NOW + 14_400,
            maxParticipants: input.maxParticipants ?? 8,
            buyIn: input.buyIn,
            whitelist: input.whitelist,
        },
    });

const seatIn = (pool: Address, index: number): SeatRecord => ({
    poolAddress: pool.toRawString(),
    tonAddress: ALICE.toRawString(),
    lichessId: 'alice',
    username: 'alice',
    issuedAt: NOW - 3_600 + index,
});

/**
 * `recorded` pools reach the list through the seat ledger, the way every pool somebody was
 * cleared for does; `watched` ones through `WATCH_POOLS`, which is a different branch and the
 * one an operator uses for a pool nobody has joined yet. `missing` are addresses the list knows
 * and the chain will not answer for.
 */
function setup(
    options: {
        recorded?: PoolInput[];
        watched?: PoolInput[];
        missing?: Address[];
        ttlSeconds?: number;
    } = {},
) {
    const reader = new StubPoolReader();
    for (const input of [...(options.recorded ?? []), ...(options.watched ?? [])]) {
        reader.add(poolFor(input));
    }

    const ledger = new MemorySeatLedger([
        ...(options.recorded ?? []).map((input, index) => seatIn(input.address, index)),
        ...(options.missing ?? []).map((address, index) => seatIn(address, 100 + index)),
    ]);

    const clock = { now: NOW };
    const warnings: { message: string; fields?: Record<string, unknown> }[] = [];

    const directory = new PoolDirectory(
        {
            reader,
            ledger,
            now: () => clock.now,
            logger: { ...silentLogger, warn: (message, fields) => void warnings.push({ message, fields }) },
        },
        {
            ttlSeconds: options.ttlSeconds ?? 60,
            extraPools: (options.watched ?? []).map((input) => input.address),
        },
    );

    return { directory, reader, ledger, clock, warnings };
}

const addressesOf = (listing: { pools: { pool: { address: Address } }[] }) =>
    listing.pools.map((entry) => entry.pool.address.toString());

describe('what the list is made of', () => {
    it('answers with what a reader needs to choose a pool', async () => {
        const { directory } = setup({
            recorded: [
                {
                    address: addressOf(11),
                    participants: [{ address: ALICE, lichessId: 'alice' }, { address: BOB, lichessId: 'bob' }],
                    maxParticipants: 6,
                    buyIn: 5_000_000_000n,
                },
            ],
        });

        const listing = await directory.list();

        expect(listing.computedAt).toBe(NOW);
        expect(listing.pools).toHaveLength(1);
        const [entry] = listing.pools;
        expect(entry.pool).toMatchObject({
            state: PoolState.REGISTRATION,
            participantCount: 2,
            // The pot comes with the phase in one get method, so the bank costs nothing extra.
            pot: 10_000_000_000n,
        });
        expect(entry.pool.config).toMatchObject({
            maxParticipants: 6,
            buyIn: 5_000_000_000n,
            startsAt: NOW + 7_200,
            endsAt: NOW + 14_400,
        });
        expect(entry).toMatchObject({ settled: false, open: true });
    });

    it('includes a pool named in the config that no permit was ever signed for', async () => {
        // WATCH_POOLS reaches the list through a different branch than the ledger, and it is
        // how a pool created a minute ago — nobody in it yet — is findable at all.
        const { directory } = setup({
            recorded: [{ address: addressOf(11) }],
            watched: [{ address: addressOf(12) }],
        });

        const listing = await directory.list();

        expect(addressesOf(listing)).toEqual([addressOf(11).toString(), addressOf(12).toString()]);
    });

    it('names a pool twice in neither branch', async () => {
        const both = { address: addressOf(11) };
        const { directory, reader } = setup({ recorded: [both], watched: [both] });

        const listing = await directory.list();

        expect(listing.pools).toHaveLength(1);
        expect(reader.reads).toHaveLength(1);
    });

    it('marks a finished pool instead of dropping it', async () => {
        // A tournament that disappears from the list the moment it pays out is a tournament
        // whose community cannot point at what happened.
        const { directory } = setup({
            recorded: [
                { address: addressOf(11), state: PoolState.FINALIZED },
                { address: addressOf(12), state: PoolState.CANCELLED },
                { address: addressOf(13), state: PoolState.RUNNING },
            ],
        });

        const listing = await directory.list();

        expect(
            listing.pools.map((entry) => [entry.pool.address.toString(), entry.settled, entry.open]),
        ).toEqual([
            [addressOf(13).toString(), false, false],
            [addressOf(11).toString(), true, false],
            [addressOf(12).toString(), true, false],
        ]);
    });

    it('puts what is about to happen first and what is over last', async () => {
        const { directory } = setup({
            recorded: [
                { address: addressOf(11), state: PoolState.FINALIZED, startsAt: NOW - 1_000 },
                { address: addressOf(12), startsAt: NOW + 9_000 },
                { address: addressOf(13), startsAt: NOW + 1_000 },
            ],
        });

        const listing = await directory.list();

        expect(addressesOf(listing)).toEqual([
            addressOf(13).toString(),
            addressOf(12).toString(),
            addressOf(11).toString(),
        ]);
    });

    it('names a pool it could not read rather than leaving it out', async () => {
        // Dropped, it would read as "the app lost my tournament"; and an empty list would be
        // indistinguishable from a chain nobody could reach.
        const { directory, warnings } = setup({
            recorded: [{ address: addressOf(11) }],
            missing: [addressOf(99)],
        });

        const listing = await directory.list();

        expect(addressesOf(listing)).toEqual([addressOf(11).toString()]);
        expect(listing.unreachable.map((address) => address.toString())).toEqual([addressOf(99).toString()]);
        expect(warnings[0].fields).toMatchObject({
            pool: addressOf(99).toString(),
            error: ErrorCode.POOL_NOT_FOUND,
        });
    });

    it('answers an empty list for an oracle nobody has used yet', async () => {
        const { directory } = setup();

        await expect(directory.list()).resolves.toEqual({ pools: [], unreachable: [], computedAt: NOW });
    });
});

describe('what an answer costs', () => {
    it('reads the chain once per pool inside the TTL, however many times it is asked', async () => {
        const { directory, reader } = setup({
            recorded: [{ address: addressOf(11) }, { address: addressOf(12) }],
        });

        for (let attempt = 0; attempt < 5; attempt++) {
            await directory.list();
        }

        expect(reader.reads).toHaveLength(2);
    });

    it('joins a refresh already running instead of starting a second one', async () => {
        const { directory, reader } = setup({ recorded: [{ address: addressOf(11) }] });

        const [first, second] = await Promise.all([directory.list(), directory.list()]);

        expect(reader.reads).toHaveLength(1);
        expect(second.computedAt).toBe(first.computedAt);
    });

    it('reads again once the TTL is over', async () => {
        const { directory, reader, clock } = setup({ recorded: [{ address: addressOf(11) }], ttlSeconds: 60 });

        await directory.list();
        clock.now += 59;
        await directory.list();
        expect(reader.reads).toHaveLength(1);

        clock.now += 1;
        const listing = await directory.list();

        expect(reader.reads).toHaveLength(2);
        expect(listing.computedAt).toBe(NOW + 60);
    });

    it('picks up a pool that appeared since the last refresh', async () => {
        const { directory, reader, ledger, clock } = setup({ recorded: [{ address: addressOf(11) }], ttlSeconds: 60 });

        await directory.list();
        reader.add(poolFor({ address: addressOf(12) }));
        await ledger.record(seatIn(addressOf(12), 5));
        clock.now += 60;

        expect(addressesOf(await directory.list())).toEqual([
            addressOf(11).toString(),
            addressOf(12).toString(),
        ]);
    });
});

/**
 * `open` is not a promise to the reader — the list cannot know who is reading it — but a
 * property of the pool: registration open, deadline ahead, a seat free, and no whitelist.
 */
describe('which pools can still be joined', () => {
    const openOnly = (options: Parameters<typeof setup>[0]) => setup(options).directory.list({ openOnly: true });

    it('leaves out a pool that is full', async () => {
        const listing = await openOnly({
            recorded: [
                {
                    address: addressOf(11),
                    maxParticipants: 2,
                    participants: [{ address: ALICE, lichessId: 'alice' }, { address: BOB, lichessId: 'bob' }],
                },
                { address: addressOf(12) },
            ],
        });

        expect(addressesOf(listing)).toEqual([addressOf(12).toString()]);
    });

    it('leaves out a pool whose registration has closed', async () => {
        const listing = await openOnly({
            recorded: [
                { address: addressOf(11), registrationDeadline: NOW },
                { address: addressOf(12), registrationDeadline: NOW + 1 },
            ],
        });

        expect(addressesOf(listing)).toEqual([addressOf(12).toString()]);
    });

    it('leaves out a pool that has already started, and one that has finished', async () => {
        const listing = await openOnly({
            recorded: [
                { address: addressOf(11), state: PoolState.RUNNING },
                { address: addressOf(12), state: PoolState.FINALIZED },
                { address: addressOf(13) },
            ],
        });

        expect(addressesOf(listing)).toEqual([addressOf(13).toString()]);
    });

    it('leaves out a whitelisted pool, because its players are invited by link', async () => {
        // Somebody will certainly be admitted to it, but nobody has to find it here, and a
        // private pool in a public list is a refusal waiting for everyone who clicks.
        const listing = await openOnly({
            recorded: [
                { address: addressOf(11), whitelist: [ALICE] },
                { address: addressOf(12) },
            ],
        });

        expect(addressesOf(listing)).toEqual([addressOf(12).toString()]);
    });

    it('closes a pool the moment its deadline passes, without reading the chain again', async () => {
        // The rows may be a TTL old; the clock is not. A deadline that passed inside the TTL
        // has to stop the pool being offered, or the list invites people into a refusal.
        const { directory, reader, clock } = setup({
            recorded: [{ address: addressOf(11), registrationDeadline: NOW + 30 }],
            ttlSeconds: 600,
        });

        expect(addressesOf(await directory.list({ openOnly: true }))).toHaveLength(1);
        clock.now += 30;

        expect(await directory.list({ openOnly: true })).toMatchObject({ pools: [] });
        expect((await directory.list()).pools[0]).toMatchObject({ open: false, settled: false });
        expect(reader.reads).toHaveLength(1);
    });
});
