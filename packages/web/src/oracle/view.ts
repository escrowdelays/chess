import { Address } from '@ton/core';

import { PoolState } from '../chain/contracts';
import type { GameRules } from '../chain/contracts';
import type { PoolPhase, PoolView, Seat } from '../chain/pool';
import { proportionalShare, projectedShare } from '../chain/settlement';
import type { ListedPool, PoolListing, Standings } from './api';

/**
 * The oracle's answers turned into what a screen needs, with no React in it.
 *
 * One rule shapes everything here: the chain is the spine and the oracle is an overlay. Rows come
 * from the pool's own registry, so the table has exactly as many players as the pool says it has
 * whether or not the oracle answered; the oracle adds the two things the contract cannot know —
 * which Lichess account a seat belongs to, and what it has scored before the report lands.
 *
 * Which is also why nothing in here can throw on a bad answer. An oracle that is down, stale, or
 * describing a pool a few minutes younger than the one on screen must degrade to the chain's own
 * table, not to an error.
 */

const phaseNames = new Set(Object.keys(PoolState));

/** The oracle spells a phase as a lowercase name; anything unrecognized reads as uninitialized. */
export function phaseFromOracle(state: string): PoolPhase {
    const name = state.toUpperCase();
    return (phaseNames.has(name) ? name : 'UNINITIALIZED') as PoolPhase;
}

export type ListedPoolView = {
    address: string;
    phase: PoolPhase;
    /** Null when the oracle sent something that is not a jetton amount; the row still shows. */
    pot: bigint | null;
    buyIn: bigint | null;
    participantCount: number;
    maxParticipants: number;
    minParticipants: number;
    registrationDeadline: number;
    startsAt: number;
    endsAt: number;
    gameRules: GameRules;
    whitelistEnabled: boolean;
    settled: boolean;
    open: boolean;
};

/**
 * The public list as rows to draw, filtered where the reader asked for it.
 *
 * The filter is applied here rather than by asking for `?open=1`, because every row already
 * carries the flag the endpoint would filter on: unticking the box costs no request and no wait
 * for the list's cache to turn over. The order the oracle chose is kept — about to start first,
 * over last — so the list does not reorder itself under a cursor.
 *
 * Nothing is dropped. A row whose numbers do not parse keeps its address, phase and seats and
 * shows a dash where the money would be; a pool quietly missing from a list is the one failure
 * that reads as "the app lost my tournament".
 */
export function listedPools(listing: PoolListing | null, options: { openOnly?: boolean } = {}): ListedPoolView[] {
    const pools = listing?.pools ?? [];
    return pools.filter((entry) => !options.openOnly || entry.open).map(listedPoolView);
}

function listedPoolView(entry: ListedPool): ListedPoolView {
    return {
        address: entry.address,
        phase: phaseFromOracle(entry.state),
        pot: amountOf(entry.pot),
        buyIn: amountOf(entry.buyIn),
        participantCount: entry.participantCount,
        maxParticipants: entry.maxParticipants,
        minParticipants: entry.minParticipants,
        registrationDeadline: entry.registrationDeadline,
        startsAt: entry.startsAt,
        endsAt: entry.endsAt,
        gameRules: entry.gameRules,
        whitelistEnabled: entry.whitelistEnabled,
        settled: entry.settled,
        open: entry.open,
    };
}

/**
 * Jetton units arrive as a digit string, because a pot does not fit in a JSON number.
 *
 * The digits are checked rather than left to `BigInt`, which reads an empty string as zero — and a
 * missing pot shown as zero is a wrong number, while a dash is an honest one.
 */
function amountOf(value: string): bigint | null {
    return /^\d+$/.test(value) ? BigInt(value) : null;
}

export type TableRow = {
    seat: Seat;
    /** The Lichess account, when the oracle could name it: the contract stores only a hash. */
    username: string | null;
    /** Null until there is a number from either source. */
    points: number | null;
    /** True when the points came from the oracle rather than from the contract. */
    provisional: boolean;
    countedGames: number | null;
    gamesSeen: number | null;
    /** What this seat would be paid if the pool settled on these points. Null when unknowable. */
    share: bigint | null;
};

export type LiveTable = {
    rows: TableRow[];
    /** True when any number in the table is the oracle's rather than the one that will be paid. */
    provisional: boolean;
    /** Sum of the points the rows are divided by, from whichever source they came. */
    totalPoints: number | null;
    /** When the oracle walked the games, for a table that is by nature a few minutes old. */
    computedAt: number | null;
};

/**
 * The roster with whatever is known about each seat, in the order it should be read.
 *
 * A seat's points come from the contract the moment it has them — `scoreReported` is set per seat
 * as the report arrives in chunks, so a half-published pool shows the published rows as final and
 * the rest as provisional, rather than pretending either way. The provisional number is only ever
 * a fallback, so the table cannot end up disagreeing with the payout it is standing next to.
 *
 * Ties keep registration order instead of being broken by address: an order that changes between
 * two refreshes is an order people lose their place in, and addresses sort by nothing a reader
 * can see.
 */
export function liveTable(pool: PoolView, live: Standings | null): LiveTable {
    const fromOracle = new Map<string, Standings['standings'][number]>();
    for (const row of live?.standings ?? []) {
        try {
            fromOracle.set(Address.parse(row.address).toRawString(), row);
        } catch {
            // An address this app cannot parse is a row it cannot attach to a seat. The seat is
            // still in the table; it just carries the chain's numbers alone.
        }
    }

    // The complete report puts the score in the contract, and a cancelled pool will never have
    // one, so in both cases the oracle's count is not a fallback but a second opinion — and a
    // second opinion next to a payout is only ever read as a discrepancy. In between, while the
    // report arrives in chunks and the pool is still awaiting results, the two live side by side
    // seat by seat: a published row is final, an unpublished one is still a count.
    const chainScored = pool.state === PoolState.QUARANTINE || pool.state === PoolState.FINALIZED;
    const noScoreEver = pool.state === PoolState.CANCELLED;

    const rows = pool.seats.map((seat, index) => {
        const oracleRow = fromOracle.get(seat.address.toRawString());
        const fromChain = chainScored || seat.scoreReported || seat.disqualified;
        const provisional = !noScoreEver && !fromChain && !!oracleRow;

        const points = noScoreEver ? null : fromChain ? seat.scorePoints : (oracleRow?.points ?? null);

        return {
            index,
            row: {
                seat,
                username: oracleRow?.username ?? null,
                points,
                provisional,
                countedGames: oracleRow?.countedGames ?? null,
                gamesSeen: oracleRow?.gamesSeen ?? null,
                share: shareOf(pool, seat, { chainScored, provisional, points, live }),
            } satisfies TableRow,
        };
    });

    rows.sort((left, right) => (right.row.points ?? 0) - (left.row.points ?? 0) || left.index - right.index);

    return {
        rows: rows.map((entry) => entry.row),
        provisional: rows.some((entry) => entry.row.provisional),
        totalPoints: chainScored ? pool.totalScorePoints : noScoreEver ? null : (live?.totalPoints ?? null),
        computedAt: live?.computedAt ?? null,
    };
}

/**
 * A preview of the division, computed the way the contract computes it.
 *
 * Either side may answer, and never both at once: the contract's points over the contract's total,
 * or the oracle's points over the oracle's total. A share is a fraction, and one taken from a
 * numerator and a denominator that were counted at different moments is a number nobody can
 * reproduce — which is why a seat whose score has already been published, in a report that is
 * still arriving, shows no share until the rest of it lands.
 *
 * Nothing is shown before the pool has any points at all, either: a running tournament in which
 * nobody has played yet would otherwise show everybody their buy-in back, which is what a
 * cancellation pays and nothing else does.
 */
function shareOf(
    pool: PoolView,
    seat: Seat,
    context: { chainScored: boolean; provisional: boolean; points: number | null; live: Standings | null },
): bigint | null {
    if (pool.state === PoolState.CANCELLED || context.chainScored) return projectedShare(pool, seat);
    if (!context.provisional || seat.disqualified) return null;

    const totalPoints = context.live?.totalPoints ?? 0;
    if (totalPoints <= 0) return null;
    return proportionalShare(pool.pot, context.points ?? 0, totalPoints);
}
