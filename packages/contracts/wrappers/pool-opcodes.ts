/** Mirrors contracts/pool/messages.tolk */
export const PoolOpcodes = {
    // factory
    CREATE_POOL: 0x1a5c0101,
    SET_ORACLE: 0x1a5c0102,
    SET_POOL_CODE: 0x1a5c0103,
    SET_FACTORY_ADMIN: 0x1a5c0104,
    // pool
    INIT_POOL: 0x1a5c0001,
    POKE_STATE: 0x1a5c0002,
    CANCEL_POOL: 0x1a5c0003,
    CLAIM: 0x1a5c0004,
    SUBMIT_RESULTS: 0x1a5c0005,
    DISQUALIFY_PLAYER: 0x1a5c0006,
    // jetton transfer forward payloads
    JOIN_POOL: 0x6a6f696e,
    SPONSOR: 0x73706f6e,
} as const;

/** Mirrors contracts/pool/params.tolk */
export const PoolState = {
    UNINITIALIZED: 0,
    REGISTRATION: 1,
    RUNNING: 2,
    AWAITING_RESULTS: 3,
    QUARANTINE: 4,
    FINALIZED: 5,
    CANCELLED: 6,
} as const;

export const PerfType = {
    BULLET: 1,
    BLITZ: 2,
    RAPID: 3,
} as const;

export const PoolLimits = {
    /** participantCount is a uint8; nothing below this bound costs extra, see params.tolk */
    MAX_PARTICIPANTS_HARD_CAP: 255,
    MIN_PARTICIPANTS_ALLOWED: 2,
    MIN_ORACLE_DEADLINE: 3600,
    /** gameLimit is a uint16 and is only required to be non-zero */
    MAX_GAME_LIMIT: 65535,
} as const;

export const ScorePoints = {
    WIN: 2,
    DRAW: 1,
} as const;

/** Thrown errors. Mirrors contracts/pool/errors.tolk */
export const PoolErrors = {
    NOT_FROM_FACTORY: 1001,
    ALREADY_INITIALIZED: 1002,
    NOT_INITIALIZED: 1003,
    WRONG_STATE: 1004,
    NOT_FROM_CREATOR: 1005,
    NOT_FROM_ORACLE: 1006,
    UNKNOWN_JETTON_SENDER: 1007,
    UNKNOWN_PARTICIPANT: 1008,
    SCORE_ALREADY_SET: 1009,
    SCORE_TOO_HIGH: 1010,
    NOTHING_TO_CLAIM: 1011,
    INVALID_CONFIG: 1012,
    TOO_EARLY: 1013,
    PARTICIPANTS_PRESENT: 1014,
    NOT_FROM_JETTON_MASTER: 1015,
    WALLET_ALREADY_KNOWN: 1016,
    QUARANTINE_TOO_SHORT: 1017,
    NOT_FROM_ADMIN: 1018,
    ALREADY_DISQUALIFIED: 1019,
} as const;

/**
 * Why a deposit was sent back. These are never thrown: a jetton transfer notification
 * arrives after the tokens have already moved, so reverting would strand them.
 * Reported through an external log with topic LOG_TOPIC_DEPOSIT_REFUNDED.
 */
export const RefundReason = {
    WRONG_STATE: 1,
    REGISTRATION_CLOSED: 2,
    WRONG_AMOUNT: 3,
    POOL_FULL: 4,
    ALREADY_JOINED: 5,
    NOT_WHITELISTED: 6,
    BAD_PERMIT: 7,
    LICHESS_ID_TAKEN: 8,
    UNKNOWN_PAYLOAD: 9,
    NOT_CREATOR: 10,
} as const;

export const LogTopics = {
    DEPOSIT_REFUNDED: 0x01,
} as const;
