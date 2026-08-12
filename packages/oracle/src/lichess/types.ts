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
