import { createHash, randomBytes } from 'node:crypto';

/**
 * Authorization Code Flow with PKCE, the only flow Lichess offers to public clients.
 *
 * There is no client secret to protect, which is the point: the oracle is not trying to prove
 * who *it* is, it is trying to prove that the person who asked to bind a Lichess account can
 * actually log into it. PKCE is what stops an intercepted authorization code from being
 * redeemed by anyone but the party that started the flow — the code is worthless without the
 * verifier, and the verifier never leaves this process.
 */

const base64url = (input: Buffer): string => input.toString('base64url');

/** 43–128 characters of unreserved charset, per RFC 7636. 32 random bytes give 43. */
export function createCodeVerifier(): string {
    return base64url(randomBytes(48));
}

export function codeChallengeOf(codeVerifier: string): string {
    return base64url(createHash('sha256').update(codeVerifier).digest());
}

/** Opaque handle for one login attempt; also the CSRF guard on the callback. */
export function createState(): string {
    return base64url(randomBytes(24));
}

export type AuthorizationUrlParams = {
    baseUrl: string;
    clientId: string;
    redirectUri: string;
    codeChallenge: string;
    state: string;
    /** Empty for this service: reading a public profile needs a token, but no scope. */
    scopes?: string[];
    /** Prefills the login form when the player already told us their username. */
    usernameHint?: string;
};

export function buildAuthorizationUrl(params: AuthorizationUrlParams): string {
    const url = new URL('/oauth', params.baseUrl);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('client_id', params.clientId);
    url.searchParams.set('redirect_uri', params.redirectUri);
    url.searchParams.set('code_challenge_method', 'S256');
    url.searchParams.set('code_challenge', params.codeChallenge);
    url.searchParams.set('state', params.state);
    if (params.scopes && params.scopes.length > 0) {
        url.searchParams.set('scope', params.scopes.join(' '));
    }
    if (params.usernameHint) {
        url.searchParams.set('username', params.usernameHint);
    }
    return url.toString();
}
