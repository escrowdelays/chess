/**
 * The parts of the Lichess API this service depends on, and nothing more.
 *
 * Field names follow the API verbatim so that a fixture can be a copy of a real response.
 * Everything optional here is genuinely optional upstream: `tosViolation` and `disabled`
 * only appear when they are true, and `prov` only when the rating is still provisional.
 */

export type LichessPerf = {
    games: number;
    rating: number;
    rd: number;
    prog: number;
    /** Provisional: too few games for the rating to mean anything yet. */
    prov?: boolean;
};

export type LichessUser = {
    /** Lowercase form of the username; this is what the account binding hashes. */
    id: string;
    username: string;
    perfs?: Record<string, LichessPerf | undefined>;
    title?: string;
    createdAt?: number;
    /** Present only when the account is closed. */
    disabled?: boolean;
    /** Present only when Lichess marked the account for a terms of service violation. */
    tosViolation?: boolean;
};

/** One entry per performance category, `points` sorted oldest first. */
export type LichessRatingHistoryEntry = {
    /** Display name of the category: "Blitz", "Rapid", "Bullet", ... */
    name: string;
    /** `[year, monthIndex (0-based!), day, rating]`, one point per day the rating moved. */
    points: [number, number, number, number][];
};

export type LichessRatingHistory = LichessRatingHistoryEntry[];

export type LichessTokenResponse = {
    token_type: string;
    access_token: string;
    expires_in: number;
};

/** Seconds, not the centiseconds the per-move `clocks` array uses. */
export type LichessClock = {
    initial: number;
    increment: number;
    totalTime?: number;
};

export type LichessGamePlayer = {
    /** Absent for an engine or an anonymous opponent. */
    user?: { id: string; name?: string };
    rating?: number;
    ratingDiff?: number;
    aiLevel?: number;
};

/**
 * One line of `GET /api/games/user/{username}` in ndjson form.
 *
 * Two field names are easy to get wrong. The category is `perf`, spelled the same way as the
 * keys of `user.perfs` — `perfType` is only the name of the *query* parameter. And `createdAt`
 * is unix milliseconds here, while everything the contract stores is seconds.
 */
export type LichessGame = {
    id: string;
    rated: boolean;
    /** `standard`, `chess960`, `atomic`, ... */
    variant: string;
    speed?: string;
    perf?: string;
    /** Unix milliseconds. */
    createdAt: number;
    /** Unix milliseconds. */
    lastMoveAt?: number;
    /** `mate`, `resign`, `draw`, `outoftime`, `aborted`, ... */
    status: string;
    /** How the pairing happened. `pool` is the shared quick-pairing queue. */
    source?: string;
    players: { white?: LichessGamePlayer; black?: LichessGamePlayer };
    /** Absent on a draw, and on a game that never started. */
    winner?: 'white' | 'black';
    clock?: LichessClock;
};

export type GameQuery = {
    username: string;
    /** Unix seconds, inclusive. */
    since: number;
    /** Unix seconds, exclusive. */
    until: number;
    /** A `perfs` key such as `blitz`; narrows the export server-side. */
    perfType?: string;
    rated?: boolean;
};

/** A dated rating value, flattened out of the API's positional tuples. */
export type RatingPoint = {
    /** Unix seconds, midnight UTC of the day the rating was recorded. */
    at: number;
    rating: number;
};

export interface LichessClient {
    /** `GET /api/account` — the authenticated user behind an OAuth access token. */
    getAccount(accessToken: string): Promise<LichessUser>;

    /** `GET /api/user/{username}` — public profile, no token needed. */
    getUser(username: string): Promise<LichessUser>;

    /** `GET /api/user/{username}/rating-history` — per-category daily rating points. */
    getRatingHistory(username: string): Promise<LichessRatingHistory>;

    /**
     * `GET /api/games/user/{username}` — the player's games, oldest first.
     *
     * An async iterable rather than an array because the caller stops at the pool's game
     * limit, and a heavy player's fortnight is thousands of games the oracle has no reason
     * to download.
     */
    streamGames(query: GameQuery): AsyncIterable<LichessGame>;

    /** `POST /api/token` — exchange an authorization code for an access token. */
    exchangeCode(params: {
        code: string;
        codeVerifier: string;
        redirectUri: string;
        clientId: string;
    }): Promise<LichessTokenResponse>;

    /** `DELETE /api/token` — hand the token back; the oracle only needed the username. */
    revokeToken(accessToken: string): Promise<void>;
}
