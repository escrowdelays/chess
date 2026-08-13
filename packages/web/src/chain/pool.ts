import type { Address } from '@ton/core';

import { PoolState } from './contracts';
import type { ParticipantEntry, PoolConfigView } from './contracts';

/** One row of `get_participants`, with the key folded in. */
export type Seat = ParticipantEntry & { address: Address };

/** Everything two get methods say about a pool, in one object. */
export type PoolView = {
    address: Address;
    state: number;
    config: PoolConfigView;
    creatorAddress: Address;
    factoryAddress: Address;
    poolSeqno: number;
    participantCount: number;
    disqualifiedCount: number;
    scoredCount: number;
    unclaimedShares: number;
    pot: bigint;
    sponsorDeposited: bigint;
    finalPot: bigint;
    totalScorePoints: number;
    quarantineUntil: number;
    resultsPublishedAt: number;
    sponsorClaimed: boolean;
    poolJettonWallet: Address | null;
    seats: Seat[];
};

export type PoolPhase = keyof typeof PoolState;

const phaseNames = Object.fromEntries(
    Object.entries(PoolState).map(([name, code]) => [code, name as PoolPhase]),
) as Record<number, PoolPhase>;

export function phaseOf(pool: PoolView): PoolPhase {
    return phaseNames[pool.state] ?? 'UNINITIALIZED';
}

/**
 * The transition the clock has already earned but nobody has applied yet.
 *
 * A pool cannot wake itself: every timed transition waits for a `PokeState` from any sender.
 * That is invisible on chain and confusing on screen — a tournament whose `endsAt` passed an
 * hour ago still reports `Running` — so the app works out what the next poke would do and
 * offers to send it. `null` means the state on screen is the state the clock agrees with.
 */
export type DueTransition =
    | { to: 'RUNNING'; because: 'the start time has passed and the pool has enough players' }
    | { to: 'CANCELLED'; because: 'the start time has passed with too few players' }
    | { to: 'AWAITING_RESULTS'; because: 'the tournament is over and the score is due' }
    | { to: 'CANCELLED'; because: 'the oracle did not report in time' }
    | { to: 'FINALIZED'; because: 'the quarantine has expired' };

export function dueTransition(pool: PoolView, nowSeconds: number): DueTransition | null {
    switch (pool.state) {
        case PoolState.REGISTRATION:
            if (nowSeconds < pool.config.startsAt) return null;
            return pool.participantCount >= pool.config.minParticipants
                ? { to: 'RUNNING', because: 'the start time has passed and the pool has enough players' }
                : { to: 'CANCELLED', because: 'the start time has passed with too few players' };
        case PoolState.RUNNING:
            if (nowSeconds < pool.config.endsAt) return null;
            return { to: 'AWAITING_RESULTS', because: 'the tournament is over and the score is due' };
        case PoolState.AWAITING_RESULTS:
            if (nowSeconds < pool.config.endsAt + pool.config.oracleDeadline) return null;
            return { to: 'CANCELLED', because: 'the oracle did not report in time' };
        case PoolState.QUARANTINE:
            if (nowSeconds < pool.quarantineUntil) return null;
            return { to: 'FINALIZED', because: 'the quarantine has expired' };
        default:
            return null;
    }
}

/** The deadline the pool is currently counting down to, if it is counting down to anything. */
export function nextDeadline(pool: PoolView): { label: string; at: number } | null {
    switch (pool.state) {
        case PoolState.REGISTRATION:
            return { label: 'Starts', at: pool.config.startsAt };
        case PoolState.RUNNING:
            return { label: 'Ends', at: pool.config.endsAt };
        case PoolState.AWAITING_RESULTS:
            return { label: 'Oracle deadline', at: pool.config.endsAt + pool.config.oracleDeadline };
        case PoolState.QUARANTINE:
            return { label: 'Payouts unlock', at: pool.quarantineUntil };
        default:
            return null;
    }
}

export function seatOf(pool: PoolView, address: Address | null | undefined): Seat | null {
    if (!address) return null;
    return pool.seats.find((seat) => seat.address.equals(address)) ?? null;
}

export function isCreator(pool: PoolView, address: Address | null | undefined): boolean {
    return !!address && pool.creatorAddress.equals(address);
}
