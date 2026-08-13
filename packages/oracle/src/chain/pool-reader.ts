import { Address, Dictionary } from '@ton/core';
import { TonClient } from '@ton/ton';

import { ErrorCode, OracleError } from '../errors';
import { ChallengePool, ParticipantEntry, PoolState } from './contract-wrappers';
import { parsePoolConfig, PoolConfigView } from './pool-config';

export type PoolSnapshot = {
    address: Address;
    state: number;
    participantCount: number;
    /**
     * When the money unlocks; zero until the score closes. Taken from the pool rather than
     * derived from `quarantinePeriod`, because the clock starts when the final chunk lands and
     * only the contract knows when that was.
     */
    quarantineUntil: number;
    config: PoolConfigView;
    participants: Dictionary<Address, ParticipantEntry>;
};

export interface PoolReader {
    read(address: Address): Promise<PoolSnapshot>;
}

/**
 * Reads a pool through a TON HTTP endpoint.
 *
 * Configuration is cached forever and state is not cached at all, which follows from the
 * contract rather than from a guess about traffic: a pool's config is written once at
 * initialization and no message rewrites it, while the roster changes with every buy-in and a
 * stale roster would let the oracle hand out a permit for a seat that is already taken.
 */
export class TonPoolReader implements PoolReader {
    private configCache = new Map<string, PoolConfigView>();

    constructor(private readonly client: TonClient) {}

    async read(address: Address): Promise<PoolSnapshot> {
        const pool = this.client.open(ChallengePool.createFromAddress(address));

        const state = await this.call(address, () => pool.getPoolState());
        if (state.state === PoolState.UNINITIALIZED) {
            throw OracleError.notFound(
                ErrorCode.POOL_NOT_FOUND,
                'That address holds a pool that was never initialized',
                { pool: address.toString() },
            );
        }

        const key = address.toRawString();
        let config = this.configCache.get(key);
        if (!config) {
            config = parsePoolConfig(await this.call(address, () => pool.getPoolConfig()));
            this.configCache.set(key, config);
        }

        const participants =
            state.participantCount > 0
                ? await this.call(address, () => pool.getParticipants())
                : Dictionary.empty<Address, ParticipantEntry>();

        return {
            address,
            state: state.state,
            participantCount: state.participantCount,
            quarantineUntil: state.quarantineUntil,
            config,
            participants,
        };
    }

    /**
     * A get method on an address that holds no contract fails the same way a network outage
     * does — with an exception — and the two must not be reported the same way: one is the
     * player's typo, the other is the oracle's problem.
     */
    private async call<T>(address: Address, run: () => Promise<T>): Promise<T> {
        try {
            return await run();
        } catch (cause) {
            const message = String(cause);
            const looksUninitialized = /exit_code|not deployed|uninitialized|-256/i.test(message);
            if (looksUninitialized) {
                throw OracleError.notFound(ErrorCode.POOL_NOT_FOUND, 'No pool contract at that address', {
                    pool: address.toString(),
                });
            }
            throw OracleError.upstream(ErrorCode.CHAIN_UNAVAILABLE, 'Could not read the pool over the TON network', {
                cause: message.slice(0, 300),
            });
        }
    }
}
