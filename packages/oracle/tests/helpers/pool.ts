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
import type { PoolReader, PoolSnapshot } from '../../src/chain/pool-reader';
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

export function participantsOf(entries: { address: Address; lichessId: string }[]): Dictionary<Address, ParticipantEntry> {
    const dict = Dictionary.empty(Dictionary.Keys.Address(), participantEntryValue);
    for (const entry of entries) {
        dict.set(entry.address, {
            lichessIdHash: lichessIdHash(entry.lichessId),
            buyInPaid: 100_000_000n,
            scorePoints: 0,
            scoreReported: false,
            disqualified: false,
            claimed: false,
        });
    }
    return dict;
}

export function poolSnapshot(input: {
    address?: Address;
    state?: number;
    config: PoolConfigInput;
    participants?: { address: Address; lichessId: string }[];
}): PoolSnapshot {
    const participants = participantsOf(input.participants ?? []);
    return {
        address: input.address ?? addressOf(7),
        state: input.state ?? PoolState.REGISTRATION,
        participantCount: participants.size,
        // Round-tripped through the parser on purpose: every test that touches a pool also
        // checks that the layout this service reads is the one it expects.
        config: parsePoolConfig(buildPoolConfigCell(input.config)),
        participants,
    };
}

export class StubPoolReader implements PoolReader {
    private pools = new Map<string, PoolSnapshot>();

    add(snapshot: PoolSnapshot): PoolSnapshot {
        this.pools.set(snapshot.address.toRawString(), snapshot);
        return snapshot;
    }

    async read(address: Address): Promise<PoolSnapshot> {
        const snapshot = this.pools.get(address.toRawString());
        if (!snapshot) {
            throw OracleError.notFound(ErrorCode.POOL_NOT_FOUND, 'No pool contract at that address');
        }
        return snapshot;
    }
}
