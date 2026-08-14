import { Address } from '@ton/core';

import { ErrorCode, OracleError } from '../errors';
import { buildAuthorizationUrl, codeChallengeOf, createCodeVerifier, createState } from '../lichess/oauth';
import type { LichessClient } from '../lichess/types';
import type { AccountLink, LinkStore } from './store';
import { verifyTonProof, type ProofRules, type TonProof } from './ton-proof';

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
    proof: ProofRules;
};

export type StartedLogin = {
    authorizationUrl: string;
    state: string;
    expiresAt: number;
};

export type IssuedChallenge = {
    /** What the wallet is asked to sign. Single use. */
    payload: string;
    expiresAt: number;
};

/**
 * Binds a TON wallet to a Lichess account, proving both halves.
 *
 * OAuth proves control of the *Lichess* account. `ton_proof` proves control of the *TON address*:
 * the wallet signs a challenge issued here, and until it does, the address is only something the
 * client typed. Both are needed, because either one alone binds a pair where one side is
 * borrowed — and the borrowed side used to be the wallet, which let anyone park their own account
 * on somebody else's address until the owner ran the flow themselves.
 *
 * Challenges and in-flight logins both live in memory. Losing them on restart costs the player
 * one click; keeping them on disk would mean storing code verifiers, which are the one secret in
 * PKCE, and nonces, whose entire value is that they are short-lived.
 */
export class LinkingService {
    private pending = new Map<string, PendingLogin>();
    private challenges = new Map<string, number>();

    constructor(
        private readonly deps: {
            store: LinkStore;
            lichess: LichessClient;
            now: () => number;
        },
        private readonly config: LinkingConfig,
    ) {}

    /**
     * A nonce for the wallet to sign, so that a captured proof cannot be replayed later.
     *
     * The wallet signs it at connect time, which is why this is a separate step: TON Connect
     * takes the payload before the connection exists, not when the binding is asked for.
     */
    challenge(): IssuedChallenge {
        this.forgetExpired();

        const payload = createState();
        const expiresAt = this.deps.now() + this.config.proof.maxAgeSeconds;
        this.challenges.set(payload, expiresAt);
        return { payload, expiresAt };
    }

    start(params: { tonAddress: Address; proof: TonProof; usernameHint?: string }): StartedLogin {
        this.forgetExpired();
        this.consumeChallenge(params.proof.payload);
        verifyTonProof({
            proof: params.proof,
            address: params.tonAddress,
            rules: this.config.proof,
            now: this.deps.now(),
        });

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

    challengeCount(): number {
        this.forgetExpired();
        return this.challenges.size;
    }

    /**
     * Spends the nonce before the signature is looked at, on purpose.
     *
     * Same reasoning as the OAuth state: a challenge that survives a failed attempt is a
     * challenge somebody can keep guessing signatures against. Starting over costs one click, and
     * the wallet has to sign again anyway.
     */
    private consumeChallenge(payload: string): void {
        if (!this.challenges.delete(payload)) {
            throw new OracleError(
                ErrorCode.UNKNOWN_CHALLENGE,
                400,
                'This wallet signed a challenge this oracle does not know or has already spent; ' +
                    'connect the wallet again',
            );
        }
    }

    private forgetExpired(): void {
        const now = this.deps.now();
        for (const [state, session] of this.pending) {
            if (session.expiresAt <= now) {
                this.pending.delete(state);
            }
        }
        for (const [payload, expiresAt] of this.challenges) {
            if (expiresAt <= now) {
                this.challenges.delete(payload);
            }
        }
    }
}
