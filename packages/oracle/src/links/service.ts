import { Address } from '@ton/core';

import { ErrorCode, OracleError } from '../errors';
import { buildAuthorizationUrl, codeChallengeOf, createCodeVerifier, createState } from '../lichess/oauth';
import type { LichessClient } from '../lichess/types';
import type { AccountLink, LinkStore } from './store';

export type PendingLogin = {
    state: string;
    codeVerifier: string;
    tonAddress: string;
    createdAt: number;
    expiresAt: number;
};

export type LinkingConfig = {
    lichessBaseUrl: string;
    clientId: string;
    redirectUri: string;
    /** How long a started login stays redeemable. Long enough to log in, short enough to forget. */
    sessionTtlSeconds: number;
};

export type StartedLogin = {
    authorizationUrl: string;
    state: string;
    expiresAt: number;
};

/**
 * Binds a TON wallet to a Lichess account through OAuth.
 *
 * What this proves and what it does not is worth being precise about. Completing the flow
 * proves control of the *Lichess* account; it does not prove control of the TON address, which
 * is named by the client when the flow starts. The asymmetry is deliberate for the MVP: the
 * worst an attacker can do with someone else's address is bind their own Lichess account to
 * it, and the address's real owner undoes that by running the flow themselves. Nothing can be
 * spent, because a permit is only usable by a buy-in sent *from* that address. Proving the TON
 * side needs a wallet signature, which arrives with TON Connect in the web app.
 *
 * In-flight logins live in memory. Losing them on restart costs the player one click; keeping
 * them on disk would mean storing code verifiers, which are the one secret in PKCE.
 */
export class LinkingService {
    private pending = new Map<string, PendingLogin>();

    constructor(
        private readonly deps: {
            store: LinkStore;
            lichess: LichessClient;
            now: () => number;
        },
        private readonly config: LinkingConfig,
    ) {}

    start(params: { tonAddress: Address; usernameHint?: string }): StartedLogin {
        this.forgetExpired();

        const state = createState();
        const codeVerifier = createCodeVerifier();
        const now = this.deps.now();

        this.pending.set(state, {
            state,
            codeVerifier,
            tonAddress: params.tonAddress.toRawString(),
            createdAt: now,
            expiresAt: now + this.config.sessionTtlSeconds,
        });

        return {
            authorizationUrl: buildAuthorizationUrl({
                baseUrl: this.config.lichessBaseUrl,
                clientId: this.config.clientId,
                redirectUri: this.config.redirectUri,
                codeChallenge: codeChallengeOf(codeVerifier),
                state,
                usernameHint: params.usernameHint,
            }),
            state,
            expiresAt: now + this.config.sessionTtlSeconds,
        };
    }

    /**
     * Redeems the authorization code Lichess sent back and writes the binding.
     *
     * The state is consumed before anything else happens, so a code cannot be replayed and a
     * failed attempt cannot be retried against the same session — the player starts over,
     * which costs nothing.
     */
    async complete(params: { state: string; code: string }): Promise<AccountLink> {
        this.forgetExpired();

        const session = this.pending.get(params.state);
        if (!session) {
            throw new OracleError(
                ErrorCode.UNKNOWN_STATE,
                400,
                'This login is unknown or has expired; start the Lichess login again',
            );
        }
        this.pending.delete(params.state);

        const token = await this.deps.lichess.exchangeCode({
            code: params.code,
            codeVerifier: session.codeVerifier,
            redirectUri: this.config.redirectUri,
            clientId: this.config.clientId,
        });

        const account = await this.deps.lichess.getAccount(token.access_token);
        // The token was only ever needed to learn the username; holding on to it would mean
        // holding a year-long credential for someone else's account.
        await this.deps.lichess.revokeToken(token.access_token);

        if (account.disabled) {
            throw OracleError.rejected(ErrorCode.ACCOUNT_CLOSED, `Lichess account ${account.username} is closed`);
        }
        if (account.tosViolation) {
            throw OracleError.rejected(
                ErrorCode.TOS_VIOLATION,
                `Lichess marked account ${account.username} for a terms of service violation`,
            );
        }

        return this.deps.store.save({
            tonAddress: session.tonAddress,
            lichessId: account.id,
            username: account.username,
            linkedAt: this.deps.now(),
        });
    }

    async linkOf(tonAddress: Address): Promise<AccountLink | null> {
        return this.deps.store.findByAddress(tonAddress.toRawString());
    }

    /** The binding a permit is issued against, or a refusal the player can act on. */
    async requireLink(tonAddress: Address): Promise<AccountLink> {
        const link = await this.linkOf(tonAddress);
        if (!link) {
            throw OracleError.rejected(
                ErrorCode.NOT_LINKED,
                'This wallet has no Lichess account bound to it yet',
                { tonAddress: tonAddress.toString() },
            );
        }
        return link;
    }

    pendingCount(): number {
        this.forgetExpired();
        return this.pending.size;
    }

    private forgetExpired(): void {
        const now = this.deps.now();
        for (const [state, session] of this.pending) {
            if (session.expiresAt <= now) {
                this.pending.delete(state);
            }
        }
    }
}
