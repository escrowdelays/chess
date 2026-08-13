import { Address, Dictionary, type Contract, type OpenedContract } from '@ton/core';
import type { TonClient } from '@ton/ton';

import { ChallengePool, type ParticipantReply, type PoolStateReply } from '../wrappers/ChallengePool';
import { PoolFactory, type FactoryDataReply } from '../wrappers/PoolFactory';
import { parsePoolConfig, type ParticipantEntry, type PoolConfigView } from '../wrappers/pool-config';
import { PoolState } from '../wrappers/pool-opcodes';
import { TestUsdtMaster } from '../wrappers/TestUsdtMaster';
import { TestUsdtWallet } from '../wrappers/TestUsdtWallet';
import { log, sleep } from './log';
import { peek, readAgain } from './retry';

export type Roster = Dictionary<Address, ParticipantEntry>;

/**
 * Everything the runner reads, and the two things it knows about reading.
 *
 * The first is that a get method is cheap but the endpoint is not: a pool poll is several calls
 * and a run makes hundreds, so what cannot change is asked for once — a pool's configuration is
 * written by the factory at initialization and no message rewrites it — and what changes is
 * never cached at all.
 *
 * The second is that the wallet accepting a message and the recipient having acted on it are
 * different events, minutes apart when a schedule is involved. So nothing here reads a state
 * once and believes it; a scenario says what it is waiting for and waits.
 */
export class Chain {
    private factoryData: FactoryDataReply | null = null;
    private readonly configs = new Map<string, PoolConfigView>();
    private readonly jettonWallets = new Map<string, Address>();

    constructor(
        private readonly client: TonClient,
        readonly factoryAddress: Address,
    ) {}

    /** One owner of the client, so nothing else has to decide how to reach the network. */
    open<T extends Contract>(contract: T): OpenedContract<T> {
        return this.client.open(contract);
    }

    async factory(): Promise<FactoryDataReply> {
        if (!this.factoryData) {
            const factory = this.client.open(PoolFactory.createFromAddress(this.factoryAddress));
            this.factoryData = await readAgain('the factory', () => factory.getFactoryData());
        }
        return this.factoryData;
    }

    /** The address of a pool that does not exist yet; `(factory, creator, seqno)` decide it. */
    async poolAddress(creator: Address, poolSeqno: number): Promise<Address> {
        const factory = this.client.open(PoolFactory.createFromAddress(this.factoryAddress));
        return readAgain('a pool address', () => factory.getPoolAddress(creator, poolSeqno));
    }

    async poolState(pool: Address): Promise<PoolStateReply> {
        const contract = this.client.open(ChallengePool.createFromAddress(pool));
        return readAgain('the pool state', () => contract.getPoolState());
    }

    async poolConfig(pool: Address): Promise<PoolConfigView> {
        const key = pool.toRawString();
        const known = this.configs.get(key);
        if (known) {
            return known;
        }
        const contract = this.client.open(ChallengePool.createFromAddress(pool));
        const config = parsePoolConfig(await readAgain('the pool config', () => contract.getPoolConfig()));
        this.configs.set(key, config);
        return config;
    }

    async roster(pool: Address): Promise<Roster> {
        const state = await this.poolState(pool);
        if (state.participantCount === 0) {
            return Dictionary.empty<Address, ParticipantEntry>();
        }
        const contract = this.client.open(ChallengePool.createFromAddress(pool));
        return readAgain('the roster', () => contract.getParticipants());
    }

    async participant(pool: Address, player: Address): Promise<ParticipantReply> {
        const contract = this.client.open(ChallengePool.createFromAddress(pool));
        return readAgain('a participant', () => contract.getParticipant(player));
    }

    /**
     * Polls until the pool answers the question the way the scenario expects, or until it has
     * waited longer than the thing being waited for could possibly take.
     */
    async awaitPool(
        pool: Address,
        want: string,
        holds: (state: PoolStateReply) => boolean,
        timeoutMs = 10 * 60_000,
        intervalMs = 6_000,
    ): Promise<PoolStateReply> {
        log.step(`waiting for ${want}`);
        const until = Date.now() + timeoutMs;
        let announced = '';

        while (Date.now() < until) {
            const state = await peek('the pool state', () => this.poolState(pool));
            if (state && holds(state)) {
                return state;
            }
            const now = state ? nameOfState(state.state) : announced;
            if (now !== announced) {
                log.detail(`still ${now}`);
                announced = now;
            }
            await sleep(intervalMs);
        }
        throw new Error(`Waited ${Math.round(timeoutMs / 1000)}s for ${want} and it did not happen`);
    }

    async awaitState(pool: Address, state: number, timeoutMs?: number): Promise<PoolStateReply> {
        return this.awaitPool(pool, nameOfState(state), (seen) => seen.state === state, timeoutMs);
    }

    async awaitSeat(
        pool: Address,
        player: Address,
        want: string,
        holds: (seat: ParticipantReply) => boolean,
        timeoutMs = 4 * 60_000,
        intervalMs = 6_000,
    ): Promise<ParticipantReply> {
        log.step(`waiting for ${want}`);
        const until = Date.now() + timeoutMs;
        while (Date.now() < until) {
            const seat = await peek('a participant', () => this.participant(pool, player));
            if (seat && holds(seat)) {
                return seat;
            }
            await sleep(intervalMs);
        }
        throw new Error(`Waited ${Math.round(timeoutMs / 1000)}s for ${want} and it did not happen`);
    }

    /** Deterministic and immutable, so it is asked for once per owner and then remembered. */
    async jettonWalletOf(owner: Address): Promise<Address> {
        const key = owner.toRawString();
        const known = this.jettonWallets.get(key);
        if (known) {
            return known;
        }
        const master = this.client.open(TestUsdtMaster.createFromAddress(await this.jettonMasterAddress()));
        const wallet = await readAgain('a jetton wallet address', () => master.getWalletAddress(owner));
        this.jettonWallets.set(key, wallet);
        return wallet;
    }

    async jettonMasterAddress(): Promise<Address> {
        return (await this.factory()).jettonMasterAddress;
    }

    /** Zero for a wallet that was never deployed, which is what an untouched address has. */
    async jettonBalance(owner: Address): Promise<bigint> {
        const wallet = this.client.open(TestUsdtWallet.createFromAddress(await this.jettonWalletOf(owner)));
        return readAgain('a jetton balance', () => wallet.getBalance());
    }

    async awaitJettons(
        owner: Address,
        want: string,
        holds: (balance: bigint) => boolean,
        timeoutMs = 3 * 60_000,
        intervalMs = 6_000,
    ): Promise<bigint> {
        log.step(`waiting for ${want}`);
        const until = Date.now() + timeoutMs;
        while (Date.now() < until) {
            const balance = await peek('a jetton balance', () => this.jettonBalance(owner));
            if (balance !== null && holds(balance)) {
                return balance;
            }
            await sleep(intervalMs);
        }
        throw new Error(`Waited ${Math.round(timeoutMs / 1000)}s for ${want} and it did not happen`);
    }
}

export function nameOfState(state: number): string {
    return Object.entries(PoolState).find(([, code]) => code === state)?.[0] ?? `state ${state}`;
}
