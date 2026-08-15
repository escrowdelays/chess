import { Address } from '@ton/core';

import { PerfType, PoolState } from '../../src/chain/contracts';
import type { PoolConfigView } from '../../src/chain/contracts';
import type { PoolView, Seat } from '../../src/chain/pool';
import type {
    Eligibility,
    ListedPool,
    OraclePool,
    PoolListing,
    Standings,
    StandingsRow,
} from '../../src/oracle/api';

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

/**
 * The oracle's answers, in the shape they arrive over HTTP.
 *
 * Built from the same `config()` as the chain fixtures, so a test can describe one pool and hand
 * the two views of it to the code that has to reconcile them. Amounts are strings and the phase is
 * a lowercase name, exactly as the service sends them — those two conversions are half of what the
 * client is for, and a fixture that skipped them would test around it.
 */
export function oraclePool(address: Address, overrides: Partial<OraclePool> = {}): OraclePool {
    const poolConfig = config();
    return {
        address: address.toString(),
        state: 'registration',
        participantCount: 0,
        maxParticipants: poolConfig.maxParticipants,
        minParticipants: poolConfig.minParticipants,
        pot: '0',
        buyIn: poolConfig.buyIn.toString(),
        jettonMasterAddress: poolConfig.jettonMasterAddress.toString(),
        registrationDeadline: poolConfig.registrationDeadline,
        startsAt: poolConfig.startsAt,
        endsAt: poolConfig.endsAt,
        gameRules: poolConfig.gameRules,
        whitelistEnabled: false,
        ...overrides,
    };
}

export function listedPool(address: Address, overrides: Partial<ListedPool> = {}): ListedPool {
    return { ...oraclePool(address), settled: false, open: true, ...overrides };
}

export function poolListing(pools: ListedPool[], overrides: Partial<PoolListing> = {}): PoolListing {
    return { computedAt: 1_800_005_000, pools, unreachable: [], ...overrides };
}

/**
 * An eligibility answer, allowed by default.
 *
 * A refusal is built by passing `allowed: false` with a reason, and the account and rating fields
 * are set to null by the caller when the refusal came before the oracle looked at them — which is
 * most of them, and the whole reason this fixture is not just `{ allowed }`.
 */
export function verdict(overrides: Partial<Eligibility> = {}): Eligibility {
    return {
        allowed: true,
        pool: oraclePool(addressOf(7)),
        lichess: { id: 'alice', username: 'alice' },
        rating: { perf: 'blitz', current: 1680, reference: 1700, gamesPlayed: 412 },
        ...overrides,
    };
}

type StandingsInput = { address: Address | string; points: number } & Partial<Omit<StandingsRow, 'address'>>;

export function standings(rows: StandingsInput[], overrides: Partial<Standings> = {}): Standings {
    const standingsRows: StandingsRow[] = rows.map((row, index) => ({
        address: typeof row.address === 'string' ? row.address : row.address.toString(),
        username: row.username ?? `player${index + 1}`,
        points: row.points,
        countedGames: row.countedGames ?? row.points,
        gamesSeen: row.gamesSeen ?? row.points + 1,
    }));

    return {
        pool: oraclePool(addressOf(7), { state: 'running' }),
        provisional: true,
        computedAt: 1_800_005_000,
        totalPoints: standingsRows.reduce((sum, row) => sum + row.points, 0),
        standings: standingsRows,
        ...overrides,
    };
}
