import { Address, Cell, TupleBuilder } from '@ton/core';
import { TonClient } from '@ton/ton';

import { settings } from '../config';
import {
    ChallengePool,
    parsePoolConfig,
    PoolConfigLayoutError,
    PoolFactory,
    TestUsdtMaster,
    TestUsdtWallet,
} from './contracts';
import type { PoolView, Seat } from './pool';
import type { Language } from '../i18n';

/**
 * Everything the app reads from the chain.
 *
 * The score comes from here and not from the oracle: `get_participants` returns the registry
 * with points, disqualification flags and who has claimed, and `get_pool_state` returns the
 * two numbers every share is computed from. Asking the oracle instead would mean showing a
 * table recomputed from Lichess rather than the one the contract will actually pay out on —
 * and the oracle's scoring endpoints re-stream every participant's games to answer, which is
 * not something a page should do on a timer.
 */

export class PoolNotFoundError extends Error {
    constructor(readonly address: Address) {
        super('There is no pool at this address yet');
        this.name = 'PoolNotFoundError';
    }
}

let cached: { endpoint: string; apiKey: string; client: TonClient } | null = null;

export function tonClient(): TonClient {
    const { tonEndpoint, tonApiKey } = settings();
    if (!cached || cached.endpoint !== tonEndpoint || cached.apiKey !== tonApiKey) {
        cached = {
            endpoint: tonEndpoint,
            apiKey: tonApiKey,
            client: new TonClient({ endpoint: tonEndpoint, ...(tonApiKey ? { apiKey: tonApiKey } : {}) }),
        };
    }
    return cached.client;
}

export async function readPool(address: Address): Promise<PoolView> {
    const client = tonClient();
    if (!(await client.isContractDeployed(address))) {
        throw new PoolNotFoundError(address);
    }

    const pool = client.open(ChallengePool.createFromAddress(address));
    const state = await pool.getPoolState();
    if (state.state === 0) {
        // Deployed but never initialized: the factory's deploy message has not landed yet.
        throw new PoolNotFoundError(address);
    }

    const [configCell, participants] = await Promise.all([pool.getPoolConfig(), pool.getParticipants()]);

    const seats: Seat[] = [];
    for (const key of participants.keys()) {
        const entry = participants.get(key);
        if (entry) seats.push({ ...entry, address: key });
    }
    // Highest score first, then whoever paid; a table that reorders itself on every poll is
    // unreadable, and the registry's own order is the hash order of addresses.
    seats.sort((a, b) => b.scorePoints - a.scorePoints || a.address.toString().localeCompare(b.address.toString()));

    return {
        address,
        state: state.state,
        config: parsePoolConfig(configCell),
        creatorAddress: state.creatorAddress,
        factoryAddress: state.factoryAddress,
        poolSeqno: state.poolSeqno,
        participantCount: state.participantCount,
        disqualifiedCount: state.disqualifiedCount,
        scoredCount: state.scoredCount,
        unclaimedShares: state.unclaimedShares,
        pot: state.pot,
        sponsorDeposited: state.sponsorDeposited,
        finalPot: state.finalPot,
        totalScorePoints: state.totalScorePoints,
        quarantineUntil: state.quarantineUntil,
        resultsPublishedAt: state.resultsPublishedAt,
        sponsorClaimed: state.sponsorClaimed,
        poolJettonWallet: state.poolJettonWallet,
        seats,
    };
}

export type FactoryView = {
    address: Address;
    adminAddress: Address;
    jettonMasterAddress: Address;
    poolsCreated: number;
    minQuarantinePeriod: number;
    oracleAddress: Address;
    oraclePublicKey: bigint;
    poolCode: Cell;
};

export async function readFactory(address: Address): Promise<FactoryView> {
    const factory = tonClient().open(PoolFactory.createFromAddress(address));
    return { address, ...(await factory.getFactoryData()) };
}

/**
 * The address a pool will have, computed before it exists.
 *
 * `(factory, creator, seqno)` determines it, so the app can show the link and let the creator
 * hand it out while the deploy is still in flight. The pool code comes from the factory rather
 * than from this bundle: a factory whose code was replaced would otherwise make this app quote
 * addresses that nothing ever deploys to.
 */
export async function predictPoolAddress(
    factory: Address,
    creator: Address,
    poolSeqno: number,
): Promise<Address> {
    const args = new TupleBuilder();
    args.writeAddress(creator);
    args.writeNumber(poolSeqno);
    const { stack } = await tonClient().runMethod(factory, 'get_pool_address', args.build());
    return stack.readAddress();
}

export async function jettonWalletOf(jettonMaster: Address, owner: Address): Promise<Address> {
    const master = tonClient().open(TestUsdtMaster.createFromAddress(jettonMaster));
    return master.getWalletAddress(owner);
}

/** Zero for a wallet that was never deployed, which is what an empty balance looks like. */
export async function jettonBalanceOf(jettonWallet: Address): Promise<bigint> {
    return tonClient().open(TestUsdtWallet.createFromAddress(jettonWallet)).getBalance();
}

export function describeChainError(error: unknown, language: Language = 'en'): string {
    if (error instanceof PoolNotFoundError) {
        return language === 'ru' ? 'По этому адресу пока нет пула' : error.message;
    }
    if (error instanceof PoolConfigLayoutError) {
        return language === 'ru'
            ? `Не удалось разобрать конфигурацию пула (${error.message}). Приложение собрано для другой версии контрактов.`
            : `${error.message}. This app was built against a different version of the contracts.`;
    }
    return error instanceof Error ? error.message : String(error);
}
