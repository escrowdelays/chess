import { Address, beginCell, Cell, Dictionary, DictionaryValue, Slice } from '@ton/core';
import { sign } from '@ton/crypto';

/**
 * Serialization of every struct shared between contracts/pool/*.tolk and TypeScript.
 *
 * These layouts are load-bearing beyond the usual: a pool's address is the hash of its
 * initial storage, so a single misplaced bit in `buildInitialPoolStorage` sends the deploy
 * to a different contract. The ChallengePool test suite pins this down by comparing the
 * address computed here against the factory's own getter.
 */

export type OracleConfig = {
    oracleAddress: Address;
    oraclePublicKey: bigint;
};

export type GameRules = {
    gameLimit: number;
    perfType: number;
    clockInitial: number;
    clockIncrement: number;
    minRating: number;
    maxRating: number;
    maxRatingDrop: number;
};

export type PoolTerms = {
    buyIn: bigint;
    minParticipants: number;
    maxParticipants: number;
    registrationDeadline: number;
    startsAt: number;
    endsAt: number;
    oracleDeadline: number;
    quarantinePeriod: number;
    whitelist?: Address[] | null;
    gameRules: GameRules;
};

export type ParticipantEntry = {
    lichessIdHash: bigint;
    buyInPaid: bigint;
    scorePoints: number;
    scoreReported: boolean;
    disqualified: boolean;
    claimed: boolean;
};

export type JoinPermit = {
    poolAddress: Address;
    playerAddress: Address;
    lichessIdHash: bigint;
    validUntil: number;
};

export function oracleConfigToCell(oracle: OracleConfig): Cell {
    return beginCell().storeAddress(oracle.oracleAddress).storeUint(oracle.oraclePublicKey, 256).endCell();
}

export function gameRulesToCell(rules: GameRules): Cell {
    return beginCell()
        .storeUint(rules.gameLimit, 16)
        .storeUint(rules.perfType, 8)
        .storeUint(rules.clockInitial, 16)
        .storeUint(rules.clockIncrement, 16)
        .storeUint(rules.minRating, 16)
        .storeUint(rules.maxRating, 16)
        .storeUint(rules.maxRatingDrop, 16)
        .endCell();
}

/** `map<address, bool>` — an address key occupies the full 267-bit MsgAddressInt. */
export function buildWhitelist(addresses: Address[]): Dictionary<Address, boolean> {
    const dict = Dictionary.empty(Dictionary.Keys.Address(), Dictionary.Values.Bool());
    for (const address of addresses) {
        dict.set(address, true);
    }
    return dict;
}

export function poolTermsToCell(terms: PoolTerms): Cell {
    const whitelistEnabled = !!terms.whitelist && terms.whitelist.length > 0;

    const body = beginCell()
        .storeCoins(terms.buyIn)
        .storeUint(terms.minParticipants, 8)
        .storeUint(terms.maxParticipants, 8)
        .storeUint(terms.registrationDeadline, 32)
        .storeUint(terms.startsAt, 32)
        .storeUint(terms.endsAt, 32)
        .storeUint(terms.oracleDeadline, 32)
        .storeUint(terms.quarantinePeriod, 32)
        .storeBit(whitelistEnabled);

    if (whitelistEnabled) {
        body.storeDict(buildWhitelist(terms.whitelist!));
    } else {
        body.storeUint(0, 1);
    }

    return body.storeRef(gameRulesToCell(terms.gameRules)).endCell();
}

export const participantEntryValue: DictionaryValue<ParticipantEntry> = {
    serialize(src, builder) {
        builder
            .storeUint(src.lichessIdHash, 256)
            .storeCoins(src.buyInPaid)
            .storeUint(src.scorePoints, 32)
            .storeBit(src.scoreReported)
            .storeBit(src.disqualified)
            .storeBit(src.claimed);
    },
    parse(src: Slice): ParticipantEntry {
        return {
            lichessIdHash: src.loadUintBig(256),
            buyInPaid: src.loadCoins(),
            scorePoints: src.loadUint(32),
            scoreReported: src.loadBit(),
            disqualified: src.loadBit(),
            claimed: src.loadBit(),
        };
    },
};

export function parseParticipants(dict: Cell | null): Dictionary<Address, ParticipantEntry> {
    return Dictionary.loadDirect(Dictionary.Keys.Address(), participantEntryValue, dict);
}

/**
 * `map<address, uint32>` — the score table the oracle submits, one chunk at a time.
 * Same 267-bit address key as the participant registry.
 */
export function buildScoresDict(scores: [Address, number][]): Dictionary<Address, number> {
    const dict = Dictionary.empty(Dictionary.Keys.Address(), Dictionary.Values.Uint(32));
    for (const [player, points] of scores) {
        dict.set(player, points);
    }
    return dict;
}

export function joinPermitToCell(permit: JoinPermit): Cell {
    return beginCell()
        .storeAddress(permit.poolAddress)
        .storeAddress(permit.playerAddress)
        .storeUint(permit.lichessIdHash, 256)
        .storeUint(permit.validUntil, 32)
        .endCell();
}

/**
 * Builds the forward payload for a buy-in: a 32-bit opcode plus one ref holding the
 * oracle's signature over the permit cell.
 */
export function buildJoinPayload(permit: JoinPermit, oracleSecretKey: Buffer): Cell {
    const permitCell = joinPermitToCell(permit);
    const signature = sign(permitCell.hash(), oracleSecretKey);

    const signedPermit = beginCell().storeBuffer(signature, 64).storeRef(permitCell).endCell();

    return beginCell().storeUint(0x6a6f696e, 32).storeRef(signedPermit).endCell();
}

/** Same shape as a valid payload, but signed by whoever you like — used to test rejection. */
export function buildJoinPayloadWithRawSignature(permit: JoinPermit, signature: Buffer): Cell {
    const signedPermit = beginCell().storeBuffer(signature, 64).storeRef(joinPermitToCell(permit)).endCell();
    return beginCell().storeUint(0x6a6f696e, 32).storeRef(signedPermit).endCell();
}

export function buildSponsorPayload(): Cell {
    return beginCell().storeUint(0x73706f6e, 32).endCell();
}
