import {
    Address,
    beginCell,
    Cell,
    Contract,
    contractAddress,
    ContractProvider,
    Sender,
    SendMode,
} from '@ton/core';
import { PoolOpcodes } from './pool-opcodes';
import { buildScoresDict, parseParticipants } from './pool-config';

/** The three fields that determine a pool's address. */
export type PoolIdentity = {
    factoryAddress: Address;
    creatorAddress: Address;
    poolSeqno: number;
};

/**
 * The exact storage a pool holds at deployment, before InitPool fills it in.
 * Byte-for-byte twin of buildInitialPoolStorage in contracts/pool/storage.tolk — the pool
 * address is the hash of this cell, so the two must never drift apart.
 */
export function buildInitialPoolStorage(identity: PoolIdentity): Cell {
    const emptyRuntime = beginCell()
        .storeAddress(null) // poolJettonWallet, learned via TEP-89 discovery
        .storeCoins(0) // pot
        .storeCoins(0) // sponsorDeposited
        .storeCoins(0) // finalPot, frozen when the pool is finalized
        .storeUint(0, 8) // participantCount
        .storeUint(0, 8) // disqualifiedCount
        .storeUint(0, 8) // scoredCount
        .storeUint(0, 8) // unclaimedShares
        .storeUint(0, 32) // totalScorePoints
        .storeUint(0, 32) // quarantineUntil
        .storeUint(0, 32) // resultsPublishedAt
        .storeBit(false) // sponsorClaimed
        .storeUint(0, 1) // takenLichessIds: empty dictionary
        .endCell();

    return beginCell()
        .storeAddress(identity.factoryAddress)
        .storeAddress(identity.creatorAddress)
        .storeUint(identity.poolSeqno, 32)
        .storeUint(0, 8) // state = STATE_UNINITIALIZED
        .storeMaybeRef(null) // config, written by InitPool
        .storeRef(emptyRuntime)
        .storeUint(0, 1) // participants: empty dictionary
        .endCell();
}

export type PoolStateReply = {
    state: number;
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
    creatorAddress: Address;
    factoryAddress: Address;
    poolSeqno: number;
};

export type ParticipantReply = {
    found: boolean;
    lichessIdHash: bigint;
    buyInPaid: bigint;
    scorePoints: number;
    scoreReported: boolean;
    disqualified: boolean;
    claimed: boolean;
};

export class ChallengePool implements Contract {
    constructor(
        readonly address: Address,
        readonly init?: { code: Cell; data: Cell },
    ) {}

    static createFromAddress(address: Address) {
        return new ChallengePool(address);
    }

    static createFromIdentity(identity: PoolIdentity, code: Cell, workchain = 0) {
        const init = { code, data: buildInitialPoolStorage(identity) };
        return new ChallengePool(contractAddress(workchain, init), init);
    }

    /** Permissionless nudge that applies whatever transition the clock has already earned. */
    async sendPoke(provider: ContractProvider, via: Sender, opts: { value: bigint; queryId?: bigint }) {
        await provider.internal(via, {
            value: opts.value,
            sendMode: SendMode.PAY_GAS_SEPARATELY,
            body: beginCell()
                .storeUint(PoolOpcodes.POKE_STATE, 32)
                .storeUint(opts.queryId ?? 0n, 64)
                .endCell(),
        });
    }

    /** Creator only, and only while the roster is still empty. */
    async sendCancel(provider: ContractProvider, via: Sender, opts: { value: bigint; queryId?: bigint }) {
        await provider.internal(via, {
            value: opts.value,
            sendMode: SendMode.PAY_GAS_SEPARATELY,
            body: beginCell()
                .storeUint(PoolOpcodes.CANCEL_POOL, 32)
                .storeUint(opts.queryId ?? 0n, 64)
                .endCell(),
        });
    }

    async sendClaim(provider: ContractProvider, via: Sender, opts: { value: bigint; queryId?: bigint }) {
        await provider.internal(via, {
            value: opts.value,
            sendMode: SendMode.PAY_GAS_SEPARATELY,
            body: beginCell()
                .storeUint(PoolOpcodes.CLAIM, 32)
                .storeUint(opts.queryId ?? 0n, 64)
                .endCell(),
        });
    }

    /**
     * Oracle only: one chunk of the final table. Send as many as the roster needs and mark
     * the last one `isFinal` — that is the chunk that starts the quarantine.
     */
    async sendSubmitResults(
        provider: ContractProvider,
        via: Sender,
        opts: { value: bigint; scores: [Address, number][]; isFinal: boolean; queryId?: bigint },
    ) {
        await provider.internal(via, {
            value: opts.value,
            sendMode: SendMode.PAY_GAS_SEPARATELY,
            body: beginCell()
                .storeUint(PoolOpcodes.SUBMIT_RESULTS, 32)
                .storeUint(opts.queryId ?? 0n, 64)
                .storeDict(buildScoresDict(opts.scores))
                .storeBit(opts.isFinal)
                .endCell(),
        });
    }

    /** Oracle only, quarantine only. */
    async sendDisqualify(
        provider: ContractProvider,
        via: Sender,
        opts: { value: bigint; player: Address; queryId?: bigint },
    ) {
        await provider.internal(via, {
            value: opts.value,
            sendMode: SendMode.PAY_GAS_SEPARATELY,
            body: beginCell()
                .storeUint(PoolOpcodes.DISQUALIFY_PLAYER, 32)
                .storeUint(opts.queryId ?? 0n, 64)
                .storeAddress(opts.player)
                .endCell(),
        });
    }

    async getPoolState(provider: ContractProvider): Promise<PoolStateReply> {
        const { stack } = await provider.get('get_pool_state', []);
        return {
            state: stack.readNumber(),
            participantCount: stack.readNumber(),
            disqualifiedCount: stack.readNumber(),
            scoredCount: stack.readNumber(),
            unclaimedShares: stack.readNumber(),
            pot: stack.readBigNumber(),
            sponsorDeposited: stack.readBigNumber(),
            finalPot: stack.readBigNumber(),
            totalScorePoints: stack.readNumber(),
            quarantineUntil: stack.readNumber(),
            resultsPublishedAt: stack.readNumber(),
            sponsorClaimed: stack.readBoolean(),
            poolJettonWallet: stack.readAddressOpt(),
            creatorAddress: stack.readAddress(),
            factoryAddress: stack.readAddress(),
            poolSeqno: stack.readNumber(),
        };
    }

    async getPoolConfig(provider: ContractProvider): Promise<Cell> {
        const { stack } = await provider.get('get_pool_config', []);
        return stack.readCell();
    }

    async getParticipant(provider: ContractProvider, player: Address): Promise<ParticipantReply> {
        const { stack } = await provider.get('get_participant', [
            { type: 'slice', cell: beginCell().storeAddress(player).endCell() },
        ]);
        return {
            found: stack.readBoolean(),
            lichessIdHash: stack.readBigNumber(),
            buyInPaid: stack.readBigNumber(),
            scorePoints: stack.readNumber(),
            scoreReported: stack.readBoolean(),
            disqualified: stack.readBoolean(),
            claimed: stack.readBoolean(),
        };
    }

    async getParticipants(provider: ContractProvider) {
        const { stack } = await provider.get('get_participants', []);
        return parseParticipants(stack.readCellOpt());
    }
}
