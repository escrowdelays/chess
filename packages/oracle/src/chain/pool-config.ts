import { Cell } from '@ton/core';

import {
    parseGameRules as parseGameRulesLayout,
    parsePoolConfig as parsePoolConfigLayout,
    PoolConfigLayoutError,
} from './contract-wrappers';
import type { GameRules, PoolConfigView } from './contract-wrappers';
import { ErrorCode, OracleError } from '../errors';

/**
 * Reads a pool's frozen configuration off the chain.
 *
 * The oracle must not take the rules from whoever is asking for a permit: the contract checks
 * the signature on a permit, not the rating behind it, so a client that could name its own
 * rating corridor would simply name one it passes. The rules therefore come from the pool
 * itself, where they were written at creation and cannot change.
 *
 * The layout itself lives with the serializer that writes it, in the contracts package — one
 * description of `struct PoolConfig`, not two that can drift. What this file adds is the
 * oracle's reading of a failure: a pool whose bits do not parse is a pool this service cannot
 * answer questions about, which is the same situation as a chain it cannot reach.
 */

export type PoolGameRules = GameRules;
export type { PoolConfigView };

function rethrowLayoutError<T>(read: () => T): T {
    try {
        return read();
    } catch (error) {
        if (error instanceof PoolConfigLayoutError) {
            throw OracleError.upstream(
                ErrorCode.CHAIN_UNAVAILABLE,
                `Pool ${error.what} does not match the layout this oracle was built against`,
                error.details,
            );
        }
        throw error;
    }
}

export function parseGameRules(cell: Cell): PoolGameRules {
    return rethrowLayoutError(() => parseGameRulesLayout(cell));
}

export function parsePoolConfig(cell: Cell): PoolConfigView {
    return rethrowLayoutError(() => parsePoolConfigLayout(cell));
}
