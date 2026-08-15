import { Address, Dictionary } from '@ton/core';
import { TonClient } from '@ton/ton';

import { ErrorCode, OracleError } from '../errors';
import { ChallengePool, ParticipantEntry, PoolState } from './contract-wrappers';
import { parsePoolConfig, PoolConfigView } from './pool-config';

/**
 * Everything a pool's own storage says about itself, without its roster.
 *
 * Split out from `PoolSnapshot` because the roster is the expensive half and most callers do
 * not want it: the watcher decides what to do from the phase and the clock, and a list of
 * pools shows how many participants there are rather than who they are. Reading a dictionary
 * of up to 255 entries once a minute per pool, to look at a number that arrives with the
 * phase anyway, is the kind of traffic that gets the endpoint everything else depends on
 * throttled.
 */
export type PoolSummary = {
    address: Address;
    state: number;
    participantCount: number;
    /** Buy-ins held right now, in jetton units. Sponsorship included; payouts subtracted. */
    pot: bigint;
    /**
     * When the money unlocks; zero until the score closes. Taken from the pool rather than
     * derived from `quarantinePeriod`, because the clock starts when the final chunk lands and
     * only the contract knows when that was.
     */
    quarantineUntil: number;
    config: PoolConfigView;
};

export type PoolSnapshot = PoolSummary & {
    participants: Dictionary<Address, ParticipantEntry>;
};

export interface PoolReader {
    read(address: Address): Promise<PoolSnapshot>;
    /** The same read without the roster; see `PoolSummary` for why that is worth a method. */
    summary(address: Address): Promise<PoolSummary>;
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
        const summary = await this.summary(address);
        const pool = this.client.open(ChallengePool.createFromAddress(address));

        const participants =
            summary.participantCount > 0
                ? await this.call(address, () => pool.getParticipants())
                : Dictionary.empty<Address, ParticipantEntry>();

        return { ...summary, participants };
    }

    async summary(address: Address): Promise<PoolSummary> {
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

        return {
            address,
            state: state.state,
            participantCount: state.participantCount,
            pot: state.pot,
            quarantineUntil: state.quarantineUntil,
            config,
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
