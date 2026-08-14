import { ErrorCode, OracleError } from '../errors';
import { readNdjson } from './ndjson';
import { RateLimitedFetcher } from './rate-limit';
import type {
    GameQuery,
    LichessClient,
    LichessGame,
    LichessRatingHistory,
    LichessTokenResponse,
    LichessUser,
} from './types';

/**
 * How far past `endsAt` the export is still asked for.
 *
 * The documentation says `since` and `until` filter on when a game was "played", without
 * saying which of its two timestamps that is. If it turns out to be the last move, a game
 * started inside the window but finished after it would be missing — and §3.1 dates a game by
 * `createdAt`, which this module checks itself anyway. Asking for a wider slice than needed
 * costs one filter pass; asking for a narrower one silently loses a game that counted.
 */
const WINDOW_MARGIN_SECONDS = 3600;

/**
 * Who the oracle says it is, on every request.
 *
 * Lichess turns the game export down for clients that do not name themselves — Node's own
 * `fetch` announces itself as `undici` — and it turns it down with `404 Not found`, which
 * reads as "no such account" and is indistinguishable from a player who deleted theirs. The
 * profile and the rating history answer anybody, so an oracle without this header links
 * accounts, issues permits, and then scores every pool at zero.
 */
export const USER_AGENT = 'chesscrow-oracle/0.1 (+https://github.com/escrowdelays/chess)';

/** Named rather than spread inline so that a new request cannot quietly go out anonymous. */
function identified(headers: Record<string, string>): Record<string, string> {
    return { 'User-Agent': USER_AGENT, ...headers };
}

/**
 * The real Lichess client. Every request goes through one rate-limited queue, and nothing in
 * this file interprets the data: filtering, scoring and rating rules live in modules that can
 * be tested against a stored response instead of the network.
 */
export class HttpLichessClient implements LichessClient {
    constructor(
        private readonly baseUrl: string,
        private readonly fetcher: RateLimitedFetcher,
    ) {}

    async getAccount(accessToken: string): Promise<LichessUser> {
        const response = await this.fetcher.fetch(`${this.baseUrl}/api/account`, {
            headers: identified({ Authorization: `Bearer ${accessToken}`, Accept: 'application/json' }),
        });

        if (response.status === 401) {
            throw new OracleError(ErrorCode.OAUTH_FAILED, 401, 'Lichess rejected the access token');
        }
        return this.readJson<LichessUser>(response, '/api/account');
    }

    async getUser(username: string): Promise<LichessUser> {
        const response = await this.fetcher.fetch(`${this.baseUrl}/api/user/${encodeURIComponent(username)}`, {
            headers: identified({ Accept: 'application/json' }),
        });

        if (response.status === 404) {
            throw OracleError.notFound(ErrorCode.NOT_FOUND, `No such Lichess account: ${username}`);
        }
        return this.readJson<LichessUser>(response, `/api/user/${username}`);
    }

    async getRatingHistory(username: string): Promise<LichessRatingHistory> {
        const response = await this.fetcher.fetch(
            `${this.baseUrl}/api/user/${encodeURIComponent(username)}/rating-history`,
            { headers: identified({ Accept: 'application/json' }) },
        );

        if (response.status === 404) {
            throw OracleError.notFound(ErrorCode.NOT_FOUND, `No such Lichess account: ${username}`);
        }
        return this.readJson<LichessRatingHistory>(response, `/api/user/${username}/rating-history`);
    }

    /**
     * The export defaults to newest first; §3.1 counts the *first* qualifying games, so the
     * order is reversed explicitly. Everything the scoring rules do not read — moves, PGN
     * tags, openings, evaluations — is turned off, which is most of the bytes.
     */
    async *streamGames(query: GameQuery): AsyncGenerator<LichessGame> {
        const params = new URLSearchParams({
            since: String(query.since * 1000),
            until: String((query.until + WINDOW_MARGIN_SECONDS) * 1000),
            sort: 'dateAsc',
            finished: 'true',
            moves: 'false',
            tags: 'false',
            opening: 'false',
            evals: 'false',
            clocks: 'false',
        });
        if (query.perfType) {
            params.set('perfType', query.perfType);
        }
        if (query.rated !== undefined) {
            params.set('rated', String(query.rated));
        }

        const what = `/api/games/user/${query.username}`;
        const response = await this.fetcher.fetch(
            `${this.baseUrl}/api/games/user/${encodeURIComponent(query.username)}?${params.toString()}`,
            { headers: identified({ Accept: 'application/x-ndjson' }) },
        );

        if (response.status === 404) {
            throw OracleError.notFound(ErrorCode.NOT_FOUND, `No such Lichess account: ${query.username}`);
        }
        if (!response.ok) {
            throw OracleError.upstream(
                ErrorCode.LICHESS_UNAVAILABLE,
                `Lichess answered ${response.status} for ${what}`,
            );
        }

        yield* readNdjson<LichessGame>(response, what);
    }

    /**
     * Not retried: an authorization code is single-use, so a repeat of a request that did go
     * through would fail anyway, and would do so in a way indistinguishable from a bad code.
     */
    async exchangeCode(params: {
        code: string;
        codeVerifier: string;
        redirectUri: string;
        clientId: string;
    }): Promise<LichessTokenResponse> {
        const body = new URLSearchParams({
            grant_type: 'authorization_code',
            code: params.code,
            code_verifier: params.codeVerifier,
            redirect_uri: params.redirectUri,
            client_id: params.clientId,
        });

        const response = await this.fetcher.fetch(
            `${this.baseUrl}/api/token`,
            {
                method: 'POST',
                headers: identified({
                    'Content-Type': 'application/x-www-form-urlencoded',
                    Accept: 'application/json',
                }),
                body: body.toString(),
            },
            { retry: false },
        );

        if (response.status === 400) {
            const detail = await response.text().catch(() => '');
            throw new OracleError(ErrorCode.OAUTH_FAILED, 400, 'Lichess refused the authorization code', {
                response: detail.slice(0, 500),
            });
        }
        return this.readJson<LichessTokenResponse>(response, '/api/token');
    }

    /** Best effort: the linking already succeeded, and a token we failed to drop still expires. */
    async revokeToken(accessToken: string): Promise<void> {
        try {
            await this.fetcher.fetch(`${this.baseUrl}/api/token`, {
                method: 'DELETE',
                headers: identified({ Authorization: `Bearer ${accessToken}` }),
            });
        } catch {
            // ignored on purpose
        }
    }

    private async readJson<T>(response: Response, what: string): Promise<T> {
        if (!response.ok) {
            throw OracleError.upstream(
                ErrorCode.LICHESS_UNAVAILABLE,
                `Lichess answered ${response.status} for ${what}`,
            );
        }
        try {
            return (await response.json()) as T;
        } catch (cause) {
            throw OracleError.upstream(ErrorCode.LICHESS_UNAVAILABLE, `Lichess sent malformed JSON for ${what}`, {
                cause: String(cause),
            });
        }
    }
}
