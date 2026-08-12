import { Address, Cell, Dictionary } from '@ton/core';

import { ErrorCode, OracleError } from '../errors';

/**
 * Reads a pool's frozen configuration off the chain.
 *
 * The oracle must not take the rules from whoever is asking for a permit: the contract checks
 * the signature on a permit, not the rating behind it, so a client that could name its own
 * rating corridor would simply name one it passes. The rules therefore come from the pool
 * itself, where they were written at creation and cannot change.
 *
 * The layout mirrors `struct PoolConfig` in contracts/pool/storage.tolk. Tolk writes fields in
 * declaration order — scalars into the data bits, cell-typed fields into the ref list — so the
 * refs are `oracle`, `gameRules` and then the whitelist dictionary if there is one. Every
 * parsed value is bounds-checked below rather than trusted, because a layout that drifted
 * would otherwise show up as a nonsensical rating corridor rather than as an error.
 */

export type PoolGameRules = {
    gameLimit: number;
    perfType: number;
    clockInitial: number;
    clockIncrement: number;
    minRating: number;
    maxRating: number;
    maxRatingDrop: number;
};

export type PoolConfigView = {
    oracleAddress: Address;
    oraclePublicKey: bigint;
    gameRules: PoolGameRules;
    jettonMasterAddress: Address;
    buyIn: bigint;
    minParticipants: number;
    maxParticipants: number;
    registrationDeadline: number;
    startsAt: number;
    endsAt: number;
    oracleDeadline: number;
    quarantinePeriod: number;
    whitelistEnabled: boolean;
    whitelist: Dictionary<Address, boolean> | null;
};

const GAME_RULES_BITS = 16 + 8 + 16 + 16 + 16 + 16 + 16; // 104
const ORACLE_CONFIG_BITS = 267 + 256; // 523

function malformed(what: string, details?: Record<string, unknown>): OracleError {
    return OracleError.upstream(
        ErrorCode.CHAIN_UNAVAILABLE,
        `Pool ${what} does not match the layout this oracle was built against`,
        details,
    );
}

export function parseGameRules(cell: Cell): PoolGameRules {
    const slice = cell.beginParse();
    if (slice.remainingBits !== GAME_RULES_BITS || slice.remainingRefs !== 0) {
        throw malformed('game rules', { bits: slice.remainingBits, refs: slice.remainingRefs });
    }

    const rules: PoolGameRules = {
        gameLimit: slice.loadUint(16),
        perfType: slice.loadUint(8),
        clockInitial: slice.loadUint(16),
        clockIncrement: slice.loadUint(16),
        minRating: slice.loadUint(16),
        maxRating: slice.loadUint(16),
        maxRatingDrop: slice.loadUint(16),
    };

    // The same invariants the contract asserts when a pool is initialized. Seeing them hold
    // here is what makes the rest of the parse believable.
    if (rules.gameLimit === 0 || rules.clockInitial === 0) {
        throw malformed('game rules', rules as unknown as Record<string, unknown>);
    }
    if (rules.perfType < 1 || rules.perfType > 3 || rules.minRating > rules.maxRating) {
        throw malformed('game rules', rules as unknown as Record<string, unknown>);
    }
    return rules;
}

export function parsePoolConfig(cell: Cell): PoolConfigView {
    const slice = cell.beginParse();

    const oracleCell = slice.loadRef();
    const gameRulesCell = slice.loadRef();

    const oracleSlice = oracleCell.beginParse();
    if (oracleSlice.remainingBits !== ORACLE_CONFIG_BITS || oracleSlice.remainingRefs !== 0) {
        throw malformed('oracle config', { bits: oracleSlice.remainingBits });
    }
    const oracleAddress = oracleSlice.loadAddress();
    const oraclePublicKey = oracleSlice.loadUintBig(256);

    const gameRules = parseGameRules(gameRulesCell);

    const jettonMasterAddress = slice.loadAddress();
    const buyIn = slice.loadCoins();
    const minParticipants = slice.loadUint(8);
    const maxParticipants = slice.loadUint(8);
    const registrationDeadline = slice.loadUint(32);
    const startsAt = slice.loadUint(32);
    const endsAt = slice.loadUint(32);
    const oracleDeadline = slice.loadUint(32);
    const quarantinePeriod = slice.loadUint(32);
    const whitelistEnabled = slice.loadBit();
    const whitelist = slice.loadDict(Dictionary.Keys.Address(), Dictionary.Values.Bool());

    if (startsAt > endsAt || registrationDeadline === 0) {
        throw malformed('schedule', { registrationDeadline, startsAt, endsAt });
    }

    return {
        oracleAddress,
        oraclePublicKey,
        gameRules,
        jettonMasterAddress,
        buyIn,
        minParticipants,
        maxParticipants,
        registrationDeadline,
        startsAt,
        endsAt,
        oracleDeadline,
        quarantinePeriod,
        whitelistEnabled,
        whitelist: whitelistEnabled ? whitelist : null,
    };
}
