import { createHash } from 'node:crypto';

import { buildAuthorizationUrl, codeChallengeOf, createCodeVerifier, createState } from '../src/lichess/oauth';

describe('PKCE', () => {
    it('derives the challenge as base64url(sha256(verifier))', () => {
        // The vector from RFC 7636 appendix B: if this ever drifts, Lichess rejects every
        // token exchange with a message that does not say why.
        const verifier = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';
        const expected = 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM';

        expect(codeChallengeOf(verifier)).toBe(expected);
        expect(codeChallengeOf(verifier)).toBe(createHash('sha256').update(verifier).digest('base64url'));
    });

    it('generates verifiers within the length and charset RFC 7636 allows', () => {
        for (let i = 0; i < 20; i++) {
            const verifier = createCodeVerifier();
            expect(verifier.length).toBeGreaterThanOrEqual(43);
            expect(verifier.length).toBeLessThanOrEqual(128);
            expect(verifier).toMatch(/^[A-Za-z0-9\-._~]+$/);
        }
    });

    it('never repeats a verifier or a state', () => {
        const values = new Set([...Array(100)].flatMap(() => [createCodeVerifier(), createState()]));
        expect(values.size).toBe(200);
    });
});

describe('authorization URL', () => {
    const url = () =>
        new URL(
            buildAuthorizationUrl({
                baseUrl: 'https://lichess.org',
                clientId: 'chesscrow-oracle',
                redirectUri: 'http://localhost:8787/auth/lichess/callback',
                codeChallenge: 'challenge-value',
                state: 'state-value',
                usernameHint: 'alice',
            }),
        );

    it('sends the player to the Lichess authorization endpoint', () => {
        expect(url().origin + url().pathname).toBe('https://lichess.org/oauth');
    });

    it('asks for a code with the only challenge method Lichess accepts', () => {
        expect(url().searchParams.get('response_type')).toBe('code');
        expect(url().searchParams.get('code_challenge_method')).toBe('S256');
        expect(url().searchParams.get('code_challenge')).toBe('challenge-value');
        expect(url().searchParams.get('state')).toBe('state-value');
        expect(url().searchParams.get('redirect_uri')).toBe('http://localhost:8787/auth/lichess/callback');
        expect(url().searchParams.get('client_id')).toBe('chesscrow-oracle');
        expect(url().searchParams.get('username')).toBe('alice');
    });

    it('asks for no scopes: reading a public profile needs a token, not a permission', () => {
        expect(url().searchParams.has('scope')).toBe(false);
    });

    it('never carries the verifier, which is the one secret in the flow', () => {
        const verifier = createCodeVerifier();
        const authorizationUrl = buildAuthorizationUrl({
            baseUrl: 'https://lichess.org',
            clientId: 'chesscrow-oracle',
            redirectUri: 'http://localhost:8787/auth/lichess/callback',
            codeChallenge: codeChallengeOf(verifier),
            state: 'state-value',
        });

        expect(authorizationUrl).not.toContain(verifier);
    });
});
