import { Address } from '@ton/core';

import { PerfType, PoolState } from '../../src/chain/contracts';
import type { PoolConfigView } from '../../src/chain/contracts';
import type { PoolView, Seat } from '../../src/chain/pool';

/** 1 tUSDT: six decimals, the same unit the contract suite uses. */
export const UNIT = 1_000_000n;
export const BUY_IN = 100n * UNIT;

export const addressOf = (n: number) => new Address(0, Buffer.alloc(32, n));

export const CREATOR = addressOf(1);
export const ALICE = addressOf(2);
export const BOB = addressOf(3);
export const CAROL = addressOf(4);

export function seat(address: Address, overrides: Partial<Seat> = {}): Seat {
    return {
        address,
        lichessIdHash: 0n,
        buyInPaid: BUY_IN,
        scorePoints: 0,
        scoreReported: false,
        disqualified: false,
        claimed: false,
        ...overrides,
    };
}

export function config(overrides: Partial<PoolConfigView> = {}): PoolConfigView {
    return {
        oracleAddress: addressOf(9),
        oraclePublicKey: 0x1234n,
        jettonMasterAddress: addressOf(8),
        buyIn: BUY_IN,
        minParticipants: 2,
        maxParticipants: 16,
        registrationDeadline: 1_800_000_000,
        startsAt: 1_800_003_600,
        endsAt: 1_800_010_800,
        oracleDeadline: 3600,
        quarantinePeriod: 300,
        whitelistEnabled: false,
        whitelist: null,
        gameRules: {
            gameLimit: 20,
            perfType: PerfType.BLITZ,
            clockInitial: 180,
            clockIncrement: 2,
            minRating: 1000,
            maxRating: 2200,
            maxRatingDrop: 100,
        },
        ...overrides,
    };
}

/**
 * A pool as the two get methods would report it, with the runtime counters derived from the
 * roster rather than set by hand — the same way the contract maintains them, so a fixture
 * cannot quietly describe a state the contract could never be in.
 */
export function poolView(overrides: Partial<PoolView> & { seats: Seat[] }): PoolView {
    const seats = overrides.seats;
    const poolConfig = overrides.config ?? config();
    const sponsorDeposited = overrides.sponsorDeposited ?? 0n;

    const alive = seats.filter((entry) => !entry.disqualified);
    const totalScorePoints = alive.reduce((sum, entry) => sum + entry.scorePoints, 0);
    const scoredCount = alive.filter((entry) => entry.scorePoints > 0).length;
    const pot = sponsorDeposited + seats.reduce((sum, entry) => sum + entry.buyInPaid, 0n);

    const base: PoolView = {
        address: addressOf(7),
        state: PoolState.FINALIZED,
        config: poolConfig,
        creatorAddress: CREATOR,
        factoryAddress: addressOf(6),
        poolSeqno: 1,
        participantCount: seats.length,
        disqualifiedCount: seats.length - alive.length,
        scoredCount,
        unclaimedShares: totalScorePoints > 0 ? scoredCount : alive.length,
        pot,
        sponsorDeposited,
        finalPot: pot,
        totalScorePoints,
        quarantineUntil: 1_800_011_100,
        resultsPublishedAt: 1_800_010_800,
        sponsorClaimed: false,
        poolJettonWallet: addressOf(5),
        seats,
    };

    return { ...base, ...overrides };
}
