import { ErrorCode, OracleError } from '../errors';
import { RateLimitedFetcher } from './rate-limit';
import type { LichessClient, LichessRatingHistory, LichessTokenResponse, LichessUser } from './types';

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
            headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' },
        });

        if (response.status === 401) {
            throw new OracleError(ErrorCode.OAUTH_FAILED, 401, 'Lichess rejected the access token');
        }
        return this.readJson<LichessUser>(response, '/api/account');
    }

    async getUser(username: string): Promise<LichessUser> {
        const response = await this.fetcher.fetch(`${this.baseUrl}/api/user/${encodeURIComponent(username)}`, {
            headers: { Accept: 'application/json' },
        });

        if (response.status === 404) {
            throw OracleError.notFound(ErrorCode.NOT_FOUND, `No such Lichess account: ${username}`);
        }
        return this.readJson<LichessUser>(response, `/api/user/${username}`);
    }

    async getRatingHistory(username: string): Promise<LichessRatingHistory> {
        const response = await this.fetcher.fetch(
            `${this.baseUrl}/api/user/${encodeURIComponent(username)}/rating-history`,
            { headers: { Accept: 'application/json' } },
        );

        if (response.status === 404) {
            throw OracleError.notFound(ErrorCode.NOT_FOUND, `No such Lichess account: ${username}`);
        }
        return this.readJson<LichessRatingHistory>(response, `/api/user/${username}/rating-history`);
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
                headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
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
                headers: { Authorization: `Bearer ${accessToken}` },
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
