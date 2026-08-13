import type {
    GameQuery,
    LichessClient,
    LichessGame,
    LichessRatingHistory,
    LichessTokenResponse,
    LichessUser,
} from '../../src/lichess/types';

/**
 * A Lichess that answers from memory.
 *
 * The rating rules are the part of this service that most needs to be tested and the part that
 * is least testable against the live site: a real account's rating moves, and a test that
 * depends on it fails on a Tuesday for no reason. Every response here is a literal copy of the
 * shape the API returns, so the difference between the stub and Lichess is the data, not the
 * schema.
 */
export class StubLichessClient implements LichessClient {
    users = new Map<string, LichessUser>();
    histories = new Map<string, LichessRatingHistory>();
    tokens = new Map<string, string>();
    games = new Map<string, LichessGame[]>();

    readonly calls: string[] = [];
    /** The queries `streamGames` was asked, so a test can check the window that was requested. */
    readonly gameQueries: GameQuery[] = [];
    /** Ids actually handed out, which is how "the reader stopped early" is observable. */
    readonly streamed: string[] = [];
    revoked: string[] = [];
    /** Set to make the next code exchange fail the way a spent code does. */
    exchangeFails = false;
    /** Usernames whose export blows up, for the "one broken account" cases. */
    gamesFailFor = new Set<string>();

    addUser(user: LichessUser, history: LichessRatingHistory = []): void {
        this.users.set(user.id, user);
        this.histories.set(user.id, history);
    }

    addGames(username: string, games: LichessGame[]): void {
        this.games.set(username.toLowerCase(), games);
    }

    /** Makes `code` redeemable for a token that resolves to `lichessId`. */
    addCode(code: string, lichessId: string): void {
        this.tokens.set(`token-for-${code}`, lichessId);
        this.codes.set(code, `token-for-${code}`);
    }

    private codes = new Map<string, string>();

    async getAccount(accessToken: string): Promise<LichessUser> {
        this.calls.push(`getAccount:${accessToken}`);
        const id = this.tokens.get(accessToken);
        const user = id ? this.users.get(id) : undefined;
        if (!user) {
            throw new Error(`stub: no account behind token ${accessToken}`);
        }
        return user;
    }

    async getUser(username: string): Promise<LichessUser> {
        this.calls.push(`getUser:${username}`);
        const user = this.users.get(username.toLowerCase());
        if (!user) {
            throw new Error(`stub: no such user ${username}`);
        }
        return user;
    }

    async getRatingHistory(username: string): Promise<LichessRatingHistory> {
        this.calls.push(`getRatingHistory:${username}`);
        return this.histories.get(username.toLowerCase()) ?? [];
    }

    /**
     * Hands over the fixture oldest first, and applies none of the query's filters.
     *
     * That is on purpose: this stub is a source of games, not a second implementation of the
     * API. Filtering here would mean every §3.1 test proved that the stub drops the game
     * rather than that the rules do. Only the ordering is honoured, because the ordering is a
     * promise the scoring rules rely on.
     */
    async *streamGames(query: GameQuery): AsyncGenerator<LichessGame> {
        this.calls.push(`streamGames:${query.username}`);
        this.gameQueries.push(query);
        if (this.gamesFailFor.has(query.username.toLowerCase())) {
            throw new Error(`stub: the export of ${query.username} is unavailable`);
        }

        const games = [...(this.games.get(query.username.toLowerCase()) ?? [])].sort(
            (left, right) => left.createdAt - right.createdAt,
        );
        for (const game of games) {
            this.streamed.push(game.id);
            yield game;
        }
    }

    async exchangeCode(params: { code: string; codeVerifier: string }): Promise<LichessTokenResponse> {
        this.calls.push(`exchangeCode:${params.code}:${params.codeVerifier}`);
        const token = this.codes.get(params.code);
        if (this.exchangeFails || !token) {
            throw new Error('stub: authorization code refused');
        }
        return { token_type: 'Bearer', access_token: token, expires_in: 31_536_000 };
    }

    async revokeToken(accessToken: string): Promise<void> {
        this.calls.push(`revokeToken:${accessToken}`);
        this.revoked.push(accessToken);
        this.tokens.delete(accessToken);
    }
}

export const DAY = 86_400;

/** `[year, monthIndex, day, rating]` tuples built from unix seconds, as the API returns them. */
export function historyEntry(name: string, points: [number, number][]) {
    return {
        name,
        points: points.map(([at, rating]) => {
            const date = new Date(at * 1000);
            return [date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate(), rating] as [
                number,
                number,
                number,
                number,
            ];
        }),
    };
}

export function blitzUser(overrides: Partial<LichessUser> & { id: string; rating?: number }): LichessUser {
    const { rating = 1500, ...rest } = overrides;
    return {
        username: overrides.id,
        perfs: { blitz: { games: 500, rating, rd: 45, prog: 3 } },
        ...rest,
    };
}
