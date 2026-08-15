/**
 * Every rejection this service can produce, as a code the web app can branch on.
 *
 * The reasons are deliberately specific: "you are 40 points below the rating floor of this
 * pool" is something a player can act on, "forbidden" is not. The wording of the message is
 * for humans, the code is the contract.
 */
export const ErrorCode = {
    BAD_REQUEST: 'BAD_REQUEST',
    NOT_FOUND: 'NOT_FOUND',
    FORBIDDEN: 'FORBIDDEN',
    INTERNAL: 'INTERNAL',
    TOO_MANY_REQUESTS: 'TOO_MANY_REQUESTS',

    // OAuth flow
    UNKNOWN_STATE: 'UNKNOWN_STATE',
    OAUTH_DENIED: 'OAUTH_DENIED',
    OAUTH_FAILED: 'OAUTH_FAILED',

    // account binding
    NOT_LINKED: 'NOT_LINKED',
    /** The wallet signature does not hold up, so the address stays a claim rather than a fact. */
    TON_PROOF_INVALID: 'TON_PROOF_INVALID',
    /** These two are cured by connecting the wallet again, which costs one click. */
    TON_PROOF_EXPIRED: 'TON_PROOF_EXPIRED',
    UNKNOWN_CHALLENGE: 'UNKNOWN_CHALLENGE',

    // the account itself
    ACCOUNT_CLOSED: 'ACCOUNT_CLOSED',
    TOS_VIOLATION: 'TOS_VIOLATION',
    NO_RATING_FOR_PERF: 'NO_RATING_FOR_PERF',
    PROVISIONAL_RATING: 'PROVISIONAL_RATING',
    RATING_BELOW_MIN: 'RATING_BELOW_MIN',
    RATING_ABOVE_MAX: 'RATING_ABOVE_MAX',
    RATING_DROP_TOO_LARGE: 'RATING_DROP_TOO_LARGE',

    // the pool
    POOL_NOT_FOUND: 'POOL_NOT_FOUND',
    POOL_NOT_IN_REGISTRATION: 'POOL_NOT_IN_REGISTRATION',
    REGISTRATION_CLOSED: 'REGISTRATION_CLOSED',
    POOL_FULL: 'POOL_FULL',
    NOT_WHITELISTED: 'NOT_WHITELISTED',
    ALREADY_JOINED: 'ALREADY_JOINED',
    LICHESS_ID_TAKEN: 'LICHESS_ID_TAKEN',
    WRONG_ORACLE: 'WRONG_ORACLE',

    // reporting the score
    POOL_STILL_RUNNING: 'POOL_STILL_RUNNING',
    POOL_NOT_AWAITING_RESULTS: 'POOL_NOT_AWAITING_RESULTS',
    POOL_NOT_IN_QUARANTINE: 'POOL_NOT_IN_QUARANTINE',
    /**
     * There is no provisional table to show: the tournament has not begun, or it is over and
     * the score the client should be reading is the one in the contract. One code for both
     * because a client does the same thing either way — falls back on the chain.
     */
    NO_LIVE_STANDINGS: 'NO_LIVE_STANDINGS',

    // upstream
    LICHESS_UNAVAILABLE: 'LICHESS_UNAVAILABLE',
    LICHESS_RATE_LIMITED: 'LICHESS_RATE_LIMITED',
    CHAIN_UNAVAILABLE: 'CHAIN_UNAVAILABLE',
} as const;

export type ErrorCode = (typeof ErrorCode)[keyof typeof ErrorCode];

export class OracleError extends Error {
    constructor(
        readonly code: ErrorCode,
        readonly status: number,
        message: string,
        readonly details?: Record<string, unknown>,
    ) {
        super(message);
        this.name = 'OracleError';
    }

    static badRequest(message: string, details?: Record<string, unknown>) {
        return new OracleError(ErrorCode.BAD_REQUEST, 400, message, details);
    }

    static rejected(code: ErrorCode, message: string, details?: Record<string, unknown>) {
        return new OracleError(code, 409, message, details);
    }

    static notFound(code: ErrorCode, message: string, details?: Record<string, unknown>) {
        return new OracleError(code, 404, message, details);
    }

    static upstream(code: ErrorCode, message: string, details?: Record<string, unknown>) {
        return new OracleError(code, 502, message, details);
    }

    toJSON() {
        return { error: this.code, message: this.message, ...(this.details ? { details: this.details } : {}) };
    }
}

/**
 * What went wrong, as log fields, in enough detail to act on.
 *
 * `String(error)` keeps the class and the message and drops `details`, which is where an
 * `OracleError` carries the cause it wrapped. Without this a read that failed and a send whose
 * confirmation never arrived reach the log as the same line — and one of them means a message
 * may already be on its way, so they call for opposite responses.
 */
export function reasonOf(error: unknown): Record<string, unknown> {
    if (error instanceof OracleError) {
        return { error: error.code, message: error.message, ...error.details };
    }
    return { error: String(error) };
}
