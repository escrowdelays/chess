import { createHash, randomBytes } from 'node:crypto';

import type { MockAccount } from './build';
import type { LichessGame } from './types';

/**
 * Everything this server knows, in memory and nowhere else.
 *
 * Nothing is persisted on purpose. A scenario is set up by the run that needs it, and a
 * restart is the fastest possible reset — the moment a mock starts keeping state between runs
 * it acquires the one property that made the real Lichess awkward to test against.
 */

export type AuthCode = {
    accountId: string;
    redirectUri: string;
    codeChallenge?: string;
    codeChallengeMethod?: string;
    expiresAt: number;
};

/** A response the next matching request gets instead of the real one. */
export type Fault = {
    status: number;
    /** Substring of the path, e.g. `/api/games`. Absent means any Lichess route. */
    path?: string;
    /** How many requests it still applies to. */
    times: number;
    /** Seconds put in `Retry-After`; the oracle's rate limiter reads it. */
    retryAfter?: number;
};

export type GameQuery = {
    username: string;
    /** Unix milliseconds, as the API takes them. */
    since?: number;
    until?: number;
    perfType?: string;
    rated?: boolean;
    ascending: boolean;
};

export class World {
    private readonly accounts = new Map<string, MockAccount>();
    private games: LichessGame[] = [];
    private readonly tokens = new Map<string, string>();
    private readonly codes = new Map<string, AuthCode>();
    private faults: Fault[] = [];

    constructor(private readonly clock: () => number = () => Math.floor(Date.now() / 1000)) {}

    now(): number {
        return this.clock();
    }

    reset(accounts: MockAccount[] = []): void {
        this.accounts.clear();
        this.tokens.clear();
        this.codes.clear();
        this.games = [];
        this.faults = [];
        for (const account of accounts) {
            this.accounts.set(account.id, account);
        }
    }

    upsert(account: MockAccount): void {
        this.accounts.set(account.id, account);
    }

    find(username: string): MockAccount | undefined {
        return this.accounts.get(username.toLowerCase());
    }

    list(): MockAccount[] {
        return [...this.accounts.values()];
    }

    addGames(games: LichessGame[]): void {
        this.games.push(...games);
    }

    gameCount(): number {
        return this.games.length;
    }

    /**
     * The export as the oracle asks for it: filtered by window, category and ratedness, and
     * ordered by `createdAt`. The order is not a detail — §3.1 counts the *first* qualifying
     * games, so a mock that answered in insertion order would score a different set than the
     * real API for the same games.
     */
    gamesOf(query: GameQuery): LichessGame[] {
        const id = query.username.toLowerCase();
        const matching = this.games.filter((game) => {
            const white = game.players.white?.user?.id?.toLowerCase();
            const black = game.players.black?.user?.id?.toLowerCase();
            if (white !== id && black !== id) {
                return false;
            }
            if (query.since !== undefined && game.createdAt < query.since) {
                return false;
            }
            if (query.until !== undefined && game.createdAt >= query.until) {
                return false;
            }
            if (query.perfType !== undefined && game.perf !== query.perfType) {
                return false;
            }
            if (query.rated !== undefined && game.rated !== query.rated) {
                return false;
            }
            return true;
        });

        matching.sort((left, right) =>
            query.ascending ? left.createdAt - right.createdAt : right.createdAt - left.createdAt,
        );
        return matching;
    }

    authorize(params: {
        accountId: string;
        redirectUri: string;
        codeChallenge?: string;
        codeChallengeMethod?: string;
        ttlSeconds?: number;
    }): string {
        const code = randomBytes(16).toString('hex');
        this.codes.set(code, {
            accountId: params.accountId,
            redirectUri: params.redirectUri,
            codeChallenge: params.codeChallenge,
            codeChallengeMethod: params.codeChallengeMethod,
            expiresAt: this.now() + (params.ttlSeconds ?? 300),
        });
        return code;
    }

    /**
     * Single use, PKCE checked, redirect URI compared byte for byte — all three the way the
     * real endpoint does it, because all three are how a client that looks fine in the browser
     * fails at the last step, and a mock that waves them through would hide exactly that.
     */
    exchange(params: {
        code: string;
        codeVerifier?: string;
        redirectUri?: string;
    }): { accessToken: string } | { error: string; description: string } {
        const entry = this.codes.get(params.code);
        if (!entry) {
            return { error: 'invalid_grant', description: 'Unknown or already used authorization code' };
        }
        this.codes.delete(params.code);

        if (entry.expiresAt < this.now()) {
            return { error: 'invalid_grant', description: 'The authorization code has expired' };
        }
        if (params.redirectUri !== undefined && params.redirectUri !== entry.redirectUri) {
            return { error: 'invalid_grant', description: 'redirect_uri does not match the one authorized' };
        }
        if (entry.codeChallenge) {
            const verifier = params.codeVerifier ?? '';
            const derived =
                entry.codeChallengeMethod === 'plain'
                    ? verifier
                    : createHash('sha256').update(verifier).digest('base64url');
            if (derived !== entry.codeChallenge) {
                return { error: 'invalid_grant', description: 'code_verifier does not match code_challenge' };
            }
        }

        const token = randomBytes(24).toString('hex');
        this.tokens.set(token, entry.accountId);
        return { accessToken: token };
    }

    accountByToken(token: string): MockAccount | undefined {
        const id = this.tokens.get(token);
        return id ? this.accounts.get(id) : undefined;
    }

    revoke(token: string): void {
        this.tokens.delete(token);
    }

    addFault(fault: Fault): void {
        this.faults.push(fault);
    }

    listFaults(): Fault[] {
        return this.faults.map((fault) => ({ ...fault }));
    }

    /** Consumes one use of the first fault that matches, if any. */
    takeFault(path: string): Fault | undefined {
        const index = this.faults.findIndex((fault) => fault.times > 0 && (!fault.path || path.includes(fault.path)));
        if (index === -1) {
            return undefined;
        }
        const fault = this.faults[index];
        fault.times -= 1;
        const taken = { ...fault };
        if (fault.times <= 0) {
            this.faults.splice(index, 1);
        }
        return taken;
    }
}
