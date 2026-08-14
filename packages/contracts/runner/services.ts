import type { Address } from '@ton/core';

import { log } from './log';

/**
 * The two HTTP services a run talks to: the oracle, and the stand that plays Lichess.
 *
 * Neither is mocked here. The oracle is the same process a player's browser would be talking
 * to, reached over the same endpoints in the same order — the only thing the runner replaces is
 * the browser, which for an OAuth flow is two redirects and no judgement.
 */

export class ServiceRefusal extends Error {
    constructor(
        readonly code: string,
        message: string,
        readonly status: number,
    ) {
        super(message);
        this.name = 'ServiceRefusal';
    }
}

/**
 * The one refusal that is not a verdict.
 *
 * Every other code the oracle answers with is a decision it made and stands by — the `refusals`
 * scenario exists to get seven of them and believe each one — so repeating the request would be
 * asking a question that has already been answered. `CHAIN_UNAVAILABLE` says the opposite: the
 * oracle never got as far as deciding, because Toncenter dropped its read of the pool. Nothing
 * was judged and nothing moved, so it is a failed read wearing an HTTP status, and failed reads
 * are repeated here.
 */
export const oracleNeverGotToDecide = (error: unknown): boolean =>
    error instanceof ServiceRefusal && error.code === 'CHAIN_UNAVAILABLE';

export type IssuedPermit = {
    payload: string;
    validUntil: number;
    poolAddress: string;
    playerAddress: string;
    lichessId: string;
    username: string;
    currentRating: number;
    referenceRating: number | null;
    buyIn: string;
    jettonMasterAddress: string;
};

export type ScoreLine = {
    address: string;
    username: string;
    points: number;
    countedGames: number;
    gamesSeen: number;
    rejected: Record<string, number>;
    alreadyReported: boolean;
    failure?: string;
};

/**
 * Whoever can prove an address is theirs — an `Actor` in a run, a Tonkeeper in real life.
 *
 * Taken as an interface so this module needs nothing from `actor.ts`, and so a scenario that
 * wants to present a *wrong* signature can pass anything that signs.
 */
export type ProofSigner = {
    address: Address;
    tonProof(payload: string, domain: string): TonProof;
};

type TonProof = {
    timestamp: number;
    domain: { lengthBytes: number; value: string };
    signature: string;
    payload: string;
    stateInit: string;
    publicKey?: string;
};

export class Oracle {
    /** Asked once: it is configuration, and every login the run starts signs for it. */
    private domain?: Promise<string>;

    constructor(
        private readonly baseUrl: string,
        private readonly adminToken?: string,
    ) {}

    async health(): Promise<{ oraclePublicKey: string; oracleAddress: string; tonProofDomains?: string[] }> {
        return this.json('GET', '/health');
    }

    /**
     * Which Lichess this oracle actually talks to, which nothing reports directly.
     *
     * An authorization URL is built from `LICHESS_BASE_URL`, so asking for one answers the
     * question. The login started here is never completed and is forgotten when it expires;
     * it does not touch an existing binding, because a binding is only written on the callback.
     */
    async lichessOrigin(asking: ProofSigner): Promise<string> {
        const started = await this.startLink(asking);
        return new URL(started.authorizationUrl).origin;
    }

    /**
     * Everything a player's browser does between "Link Lichess" and coming back linked.
     *
     * The oracle hands out an authorization URL, the stand answers it with a redirect instead
     * of a consent screen because the URL already names the account, and the code in that
     * redirect goes back to the oracle's callback. Two fetches with redirects left unfollowed,
     * and the PKCE verifier never leaves the oracle — which is the property being relied on,
     * not worked around.
     */
    async linkAccount(player: ProofSigner, username: string): Promise<void> {
        const started = await this.startLink(player, username);

        const consent = await fetch(started.authorizationUrl, { redirect: 'manual' });
        const callbackUrl = consent.headers.get('location');
        if (!callbackUrl) {
            throw new ServiceRefusal(
                'STAND_REFUSED_CONSENT',
                `The stand did not send ${username} back with an authorization code (HTTP ${consent.status}); ` +
                    'the account probably does not exist in the current scenario',
                consent.status,
            );
        }

        const callback = await fetch(callbackUrl, { redirect: 'manual' });
        const landing = callback.headers.get('location');
        if (!landing) {
            // No web app configured on the oracle: the callback answers JSON instead.
            const body = (await callback.json().catch(() => ({}))) as Record<string, unknown>;
            if (callback.ok) return;
            throw new ServiceRefusal(String(body.error ?? 'OAUTH_FAILED'), String(body.message ?? ''), callback.status);
        }

        const returned = new URL(landing).searchParams;
        if (returned.has('linkError')) {
            throw new ServiceRefusal(
                returned.get('linkError')!,
                returned.get('linkErrorMessage') ?? 'The oracle refused the login',
                callback.status,
            );
        }
        if (returned.get('linked') !== username) {
            throw new ServiceRefusal(
                'LINKED_SOMEONE_ELSE',
                `Asked to link ${username}, came back as ${returned.get('linked')}`,
                callback.status,
            );
        }
    }

    /**
     * The two calls a browser makes to begin a login: a challenge, then the login itself.
     *
     * Signing here is the runner standing in for a wallet, and it is the one part of the flow
     * that has no browser in it — the oracle refuses a start without a signature, so a run that
     * skipped this would fail at the door rather than test anything.
     */
    private async startLink(player: ProofSigner, usernameHint?: string): Promise<{ authorizationUrl: string }> {
        const challenge = await this.json<{ payload: string }>('POST', '/links/challenge');
        return this.json('POST', '/links/start', {
            tonAddress: player.address.toString(),
            proof: player.tonProof(challenge.payload, await this.proofDomain()),
            ...(usernameHint ? { usernameHint } : {}),
        });
    }

    private async proofDomain(): Promise<string> {
        this.domain ??= this.askForDomain();
        try {
            return await this.domain;
        } catch (cause) {
            // A dropped `/health` must not poison every later login with a cached rejection.
            this.domain = undefined;
            throw cause;
        }
    }

    private async askForDomain(): Promise<string> {
        const domain = (await this.health()).tonProofDomains?.[0];
        if (!domain) {
            throw new Error(
                `The oracle at ${this.baseUrl} accepts no ton_proof domains, so no account can be bound. ` +
                    'Set WEB_APP_URL, CORS_ORIGINS or TON_PROOF_DOMAINS and restart it.',
            );
        }
        return domain;
    }

    async permit(pool: Address, player: Address): Promise<IssuedPermit> {
        return this.json('POST', '/permits', {
            tonAddress: player.toString(),
            poolAddress: pool.toString(),
        });
    }

    async eligibility(pool: Address, player: Address): Promise<{ allowed: boolean; reason?: string; message?: string }> {
        return this.json('GET', `/pools/${pool.toString()}/eligibility/${player.toString()}`);
    }

    /**
     * The score as the oracle would compute it right now, without sending anything.
     *
     * Read-only and used only to explain a number that is already on the chain: a run that
     * published from here instead of letting the watcher do it would be testing the endpoint.
     */
    async results(pool: Address): Promise<{ totalPoints: number; scores: ScoreLine[]; unresolved: string[] }> {
        if (!this.adminToken) {
            throw new Error('ORACLE_ADMIN_TOKEN is not set, so the score cannot be read back');
        }
        return this.json('GET', `/pools/${pool.toString()}/results`);
    }

    private async json<T>(method: string, path: string, body?: unknown): Promise<T> {
        let response: Response;
        try {
            response = await fetch(`${this.baseUrl}${path}`, {
                method,
                headers: {
                    ...(body ? { 'content-type': 'application/json' } : {}),
                    ...(this.adminToken ? { authorization: `Bearer ${this.adminToken}` } : {}),
                },
                ...(body ? { body: JSON.stringify(body) } : {}),
            });
        } catch (cause) {
            throw new Error(`The oracle at ${this.baseUrl} is not answering — is it running? (${String(cause)})`);
        }

        const payload = (await response.json().catch(() => ({}))) as Record<string, unknown>;
        if (!response.ok) {
            throw new ServiceRefusal(
                String(payload.error ?? `HTTP_${response.status}`),
                String(payload.message ?? response.statusText),
                response.status,
            );
        }
        return payload as T;
    }
}

export type AccountSpec = {
    username: string;
    perf?: 'bullet' | 'blitz' | 'rapid';
    rating?: number;
    games?: number;
    prov?: boolean;
    peakRating?: number;
    disabled?: boolean;
    tosViolation?: boolean;
};

export type PlayRequest = {
    player: string;
    results: ('win' | 'draw' | 'loss')[];
    opponents?: string[];
    startAt?: number;
    spacingSeconds?: number;
    perf?: 'bullet' | 'blitz' | 'rapid';
    clockInitial?: number;
    clockIncrement?: number;
    source?: string;
    rated?: boolean;
};

export class Stand {
    constructor(private readonly baseUrl: string) {}

    async scenario(): Promise<{ scenario: string; accounts: number; games: number }> {
        return this.json('GET', '/health');
    }

    /**
     * Adds or replaces accounts. Replacing is how a player becomes a cheat halfway through a
     * quarantine: `tosViolation` is a field on the account, and Lichess raising it hours after
     * the games were played is the whole reason the quarantine exists.
     */
    async accounts(specs: AccountSpec[]): Promise<void> {
        await this.json('POST', '/_control/accounts', specs);
    }

    async play(request: PlayRequest): Promise<{ games: { id: string; at: number; winner: string }[] }> {
        return this.json('POST', '/_control/play', request);
    }

    private async json<T>(method: string, path: string, body?: unknown): Promise<T> {
        let response: Response;
        try {
            response = await fetch(`${this.baseUrl}${path}`, {
                method,
                headers: body ? { 'content-type': 'application/json' } : {},
                ...(body ? { body: JSON.stringify(body) } : {}),
            });
        } catch (cause) {
            throw new Error(
                `The stand at ${this.baseUrl} is not answering — start it with \`npm run mock\` (${String(cause)})`,
            );
        }
        if (!response.ok) {
            const text = await response.text().catch(() => '');
            throw new Error(`The stand refused ${method} ${path}: HTTP ${response.status} ${text.slice(0, 200)}`);
        }
        return (await response.json()) as T;
    }
}

/**
 * Refuses to run unless the oracle is reading the same stand the runner is writing to.
 *
 * Which Lichess the oracle uses is the oracle's setting, and the two disagreeing is a silent
 * failure of the worst kind: the run would create a pool, pay into it, add games to a server
 * nobody is reading and score everyone zero — indistinguishable from a scoring bug. There is no
 * endpoint that reports the setting, but every authorization URL is built from it, and starting
 * a login that is never completed costs nothing: it expires on its own.
 */
export async function assertOracleUsesStand(
    oracle: Oracle,
    stand: Stand,
    standUrl: string,
    asking: ProofSigner,
): Promise<string> {
    const [health, scenario] = await Promise.all([oracle.health(), stand.scenario()]);
    const wants = await oracle.lichessOrigin(asking);

    if (wants !== new URL(standUrl).origin) {
        throw new Error(
            `The oracle sends players to ${wants}, but the runner is writing games to ${standUrl}. ` +
                'Point LICHESS_BASE_URL at the stand and restart the oracle, or the run scores everybody zero.',
        );
    }

    log.detail(`oracle ${health.oracleAddress}, reading Lichess at ${wants}`);
    log.detail(`stand playing scenario "${scenario.scenario}" with ${scenario.accounts} accounts`);
    return scenario.scenario;
}
