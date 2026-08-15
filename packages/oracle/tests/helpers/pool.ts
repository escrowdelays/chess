import { Address, beginCell, Cell, Dictionary } from '@ton/core';

import {
    buildWhitelist,
    gameRulesToCell,
    oracleConfigToCell,
    participantEntryValue,
    PoolState,
    type GameRules,
    type ParticipantEntry,
} from '../../src/chain/contract-wrappers';
import { parsePoolConfig } from '../../src/chain/pool-config';
import type { PoolReader, PoolSnapshot, PoolSummary } from '../../src/chain/pool-reader';
import type { PoolWriter, ScoreChunk } from '../../src/chain/pool-writer';
import { ErrorCode, OracleError } from '../../src/errors';
import { lichessIdHash } from '../../src/permits/lichess-id';

/** Deterministic addresses, so a failing test names the same wallet every run. */
export const addressOf = (seed: number): Address => new Address(0, Buffer.alloc(32, seed));

export const defaultGameRules: GameRules = {
    gameLimit: 20,
    perfType: 2, // blitz
    clockInitial: 300,
    clockIncrement: 3,
    minRating: 1200,
    maxRating: 1800,
    maxRatingDrop: 100,
};

export type PoolConfigInput = {
    oracleAddress?: Address;
    oraclePublicKey: bigint;
    gameRules?: GameRules;
    jettonMasterAddress?: Address;
    buyIn?: bigint;
    minParticipants?: number;
    maxParticipants?: number;
    registrationDeadline: number;
    startsAt: number;
    endsAt: number;
    oracleDeadline?: number;
    quarantinePeriod?: number;
    whitelist?: Address[] | null;
};

/**
 * Byte-for-byte twin of `struct PoolConfig` in contracts/pool/storage.tolk: scalars in
 * declaration order, cell-typed fields as refs in the same order. The two refs are built by
 * the contract package's own serializers, so at least those halves are the exact bytes the
 * factory writes rather than this file's opinion of them.
 */
export function buildPoolConfigCell(input: PoolConfigInput): Cell {
    const whitelistEnabled = !!input.whitelist && input.whitelist.length > 0;

    const builder = beginCell()
        .storeRef(
            oracleConfigToCell({
                oracleAddress: input.oracleAddress ?? addressOf(9),
                oraclePublicKey: input.oraclePublicKey,
            }),
        )
        .storeRef(gameRulesToCell(input.gameRules ?? defaultGameRules))
        .storeAddress(input.jettonMasterAddress ?? addressOf(8))
        .storeCoins(input.buyIn ?? 100_000_000n)
        .storeUint(input.minParticipants ?? 2, 8)
        .storeUint(input.maxParticipants ?? 4, 8)
        .storeUint(input.registrationDeadline, 32)
        .storeUint(input.startsAt, 32)
        .storeUint(input.endsAt, 32)
        .storeUint(input.oracleDeadline ?? 3600, 32)
        .storeUint(input.quarantinePeriod ?? 0, 32)
        .storeBit(whitelistEnabled);

    if (whitelistEnabled) {
        builder.storeDict(buildWhitelist(input.whitelist!));
    } else {
        builder.storeUint(0, 1);
    }
    return builder.endCell();
}

export type ParticipantInput = {
    address: Address;
    lichessId: string;
    scorePoints?: number;
    scoreReported?: boolean;
    disqualified?: boolean;
};

export function participantsOf(entries: ParticipantInput[]): Dictionary<Address, ParticipantEntry> {
    const dict = Dictionary.empty(Dictionary.Keys.Address(), participantEntryValue);
    for (const entry of entries) {
        dict.set(entry.address, {
            lichessIdHash: lichessIdHash(entry.lichessId),
            buyInPaid: 100_000_000n,
            scorePoints: entry.scorePoints ?? 0,
            scoreReported: entry.scoreReported ?? false,
            disqualified: entry.disqualified ?? false,
            claimed: false,
        });
    }
    return dict;
}

export function poolSnapshot(input: {
    address?: Address;
    state?: number;
    /** Left at zero it reads as a quarantine already over, which is how most tests want it. */
    quarantineUntil?: number;
    /** Defaults to what the roster paid in, which is what the pot is until a payout. */
    pot?: bigint;
    config: PoolConfigInput;
    participants?: ParticipantInput[];
}): PoolSnapshot {
    const participants = participantsOf(input.participants ?? []);
    const buyIn = input.config.buyIn ?? 100_000_000n;
    return {
        address: input.address ?? addressOf(7),
        state: input.state ?? PoolState.REGISTRATION,
        participantCount: participants.size,
        pot: input.pot ?? buyIn * BigInt(participants.size),
        quarantineUntil: input.quarantineUntil ?? 0,
        // Round-tripped through the parser on purpose: every test that touches a pool also
        // checks that the layout this service reads is the one it expects.
        config: parsePoolConfig(buildPoolConfigCell(input.config)),
        participants,
    };
}

export class StubPoolReader implements PoolReader {
    private pools = new Map<string, PoolSnapshot>();

    /**
     * Every read, with or without the roster. This is the count for "was the pool visited
     * again", which is what most callers here are asking.
     */
    readonly reads: string[] = [];

    /** Only the reads that pulled the participant dictionary — the expensive half. */
    readonly rosterReads: string[] = [];

    add(snapshot: PoolSnapshot): PoolSnapshot {
        this.pools.set(snapshot.address.toRawString(), snapshot);
        return snapshot;
    }

    async read(address: Address): Promise<PoolSnapshot> {
        const snapshot = await this.summarised(address);
        this.rosterReads.push(address.toRawString());
        return snapshot;
    }

    async summary(address: Address): Promise<PoolSummary> {
        const { participants, ...summary } = await this.summarised(address);
        return summary;
    }

    private async summarised(address: Address): Promise<PoolSnapshot> {
        this.reads.push(address.toRawString());
        const snapshot = this.pools.get(address.toRawString());
        if (!snapshot) {
            throw OracleError.notFound(ErrorCode.POOL_NOT_FOUND, 'No pool contract at that address');
        }
        return snapshot;
    }
}

/** Records what the oracle would have sent, in the order a wallet would have signed it. */
export class StubPoolWriter implements PoolWriter {
    readonly chunks: { pool: string; scores: [Address, number][]; isFinal: boolean }[] = [];
    readonly disqualifications: { pool: string; player: string }[] = [];
    readonly pokes: string[] = [];
    /** Lets a test move the pool on the way a real `PokeState` would. */
    onPoke?: (pool: Address) => void;
    /** Lets a test refuse a send, which is the one thing a wallet does that nothing retries. */
    onDisqualify?: (pool: Address, player: Address) => void;

    /** Matches the oracle address `buildPoolConfigCell` writes, so pools accept these sends. */
    constructor(readonly address: Address = addressOf(9)) {}

    async submitResults(pool: Address, chunk: ScoreChunk): Promise<void> {
        this.chunks.push({ pool: pool.toRawString(), scores: chunk.scores, isFinal: chunk.isFinal });
    }

    async disqualify(pool: Address, player: Address): Promise<void> {
        this.onDisqualify?.(pool, player);
        this.disqualifications.push({ pool: pool.toRawString(), player: player.toRawString() });
    }

    async poke(pool: Address): Promise<void> {
        this.pokes.push(pool.toRawString());
        this.onPoke?.(pool);
    }

    /** Everything reported, flattened, the way the pool's registry would end up looking. */
    scoreTable(): Record<string, number> {
        return Object.fromEntries(
            this.chunks.flatMap((chunk) => chunk.scores.map(([player, points]) => [player.toString(), points])),
        );
    }
}
