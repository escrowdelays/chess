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

/**
 * Everything a pool froze at creation, as read back from `get_pool_config`.
 *
 * `PoolTerms` is what a client sends in; this is what the contract stores, so it also carries
 * the two fields the factory fills in on the client's behalf — the oracle and the jetton.
 */
export type PoolConfigView = {
    oracleAddress: Address;
    oraclePublicKey: bigint;
    gameRules: GameRules;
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

/**
 * A parse that did not match `struct PoolConfig` in contracts/pool/storage.tolk.
 *
 * Worth a class of its own because a parser that drifts silently is worse than one that
 * fails: it would answer questions about a rating corridor using bits that mean something
 * else. Callers wrap it in whatever their own error type is.
 */
export class PoolConfigLayoutError extends Error {
    constructor(
        readonly what: string,
        readonly details?: Record<string, unknown>,
    ) {
        super(`Pool ${what} does not match the layout of contracts/pool/storage.tolk`);
        this.name = 'PoolConfigLayoutError';
    }
}

const GAME_RULES_BITS = 16 + 8 + 16 + 16 + 16 + 16 + 16; // 104
const ORACLE_CONFIG_BITS = 267 + 256; // 523

export function parseGameRules(cell: Cell): GameRules {
    const slice = cell.beginParse();
    if (slice.remainingBits !== GAME_RULES_BITS || slice.remainingRefs !== 0) {
        throw new PoolConfigLayoutError('game rules', {
            bits: slice.remainingBits,
            refs: slice.remainingRefs,
        });
    }

    const rules: GameRules = {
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
        throw new PoolConfigLayoutError('game rules', { ...rules });
    }
    if (rules.perfType < 1 || rules.perfType > 3 || rules.minRating > rules.maxRating) {
        throw new PoolConfigLayoutError('game rules', { ...rules });
    }
    return rules;
}

/**
 * Tolk writes fields in declaration order — scalars into the data bits, cell-typed fields into
 * the ref list — so the refs are `oracle`, `gameRules` and then the whitelist dictionary if
 * there is one. Every value is bounds-checked rather than trusted.
 */
export function parsePoolConfig(cell: Cell): PoolConfigView {
    const slice = cell.beginParse();

    const oracleCell = slice.loadRef();
    const gameRulesCell = slice.loadRef();

    const oracleSlice = oracleCell.beginParse();
    if (oracleSlice.remainingBits !== ORACLE_CONFIG_BITS || oracleSlice.remainingRefs !== 0) {
        throw new PoolConfigLayoutError('oracle config', { bits: oracleSlice.remainingBits });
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
        throw new PoolConfigLayoutError('schedule', { registrationDeadline, startsAt, endsAt });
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
