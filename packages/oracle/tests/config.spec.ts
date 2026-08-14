import { loadConfig } from '../src/config';

const base = { ORACLE_MNEMONIC: Array(24).fill('abandon').join(' ') };

describe('the origins the web app may call from', () => {
    /**
     * A browser sends `Origin: http://localhost:5173` — scheme, host and port, never a path
     * and never a trailing slash. Configuration is written by hand and will not be that
     * careful, and a comparison that fails on a trailing slash fails with no error anywhere:
     * the service answers, the browser drops the answer, and the app reports that the oracle
     * is unreachable.
     */
    it('normalizes whatever was typed into something an Origin header can equal', () => {
        const config = loadConfig({
            ...base,
            WEB_APP_URL: 'http://localhost:5173/',
            CORS_ORIGINS: 'https://demo.example/app, https://demo.example',
        });

        expect(config.corsOrigins).toEqual(['http://localhost:5173', 'https://demo.example']);
    });

    it('allows nobody by default', () => {
        expect(loadConfig(base).corsOrigins).toEqual([]);
    });

    /**
     * `new URL('localhost:5173')` parses — as a scheme named `localhost` — and its origin is
     * the string `"null"`, which is what a sandboxed iframe sends. Accepting the typo would
     * have quietly admitted the one origin that identifies nobody.
     */
    it('refuses a host that was typed without a scheme, rather than turning it into null', () => {
        expect(() => loadConfig({ ...base, CORS_ORIGINS: 'localhost:5173' })).toThrow(/not an http\(s\) URL/);
        expect(() => loadConfig({ ...base, CORS_ORIGINS: 'file:///tmp/app' })).toThrow(/not an http\(s\) URL/);
    });
});

/**
 * The same values one layer down, and deliberately not the same strings: a wallet signs a host,
 * with no scheme, so a list of origins cannot be reused as a list of proof domains.
 */
describe('the domains a wallet may sign in from', () => {
    it('follows the app when nothing is configured, keeping the port and dropping the scheme', () => {
        const config = loadConfig({
            ...base,
            WEB_APP_URL: 'http://localhost:5173/',
            CORS_ORIGINS: 'https://demo.example',
        });

        expect(config.proof.allowedDomains).toEqual(['localhost:5173', 'demo.example']);
    });

    /**
     * An app that borrows somebody else's `tonconnect-manifest.json` gets proofs signed for
     * *that* domain, which is a page this service does not serve and must not have to allow.
     */
    it('takes an explicit list instead, even for a domain no page here is served from', () => {
        const config = loadConfig({
            ...base,
            WEB_APP_URL: 'http://localhost:5173',
            TON_PROOF_DOMAINS: 'ton-connect.github.io, localhost:5173',
        });

        expect(config.proof.allowedDomains).toEqual(['ton-connect.github.io', 'localhost:5173']);
    });

    it('refuses a domain typed as a URL, which would never equal what a wallet reports', () => {
        expect(() => loadConfig({ ...base, TON_PROOF_DOMAINS: 'https://demo.example' })).toThrow(
            /host names, not URLs/,
        );
        expect(() => loadConfig({ ...base, TON_PROOF_DOMAINS: 'demo.example/app' })).toThrow(/host names, not URLs/);
    });

    /** Nothing configured anywhere means nobody can bind an account; startup says so out loud. */
    it('allows nobody by default', () => {
        expect(loadConfig(base).proof.allowedDomains).toEqual([]);
    });
});

describe('how long a finished quarantine is left to the first claimer', () => {
    /**
     * The wait costs participants their money now and saves gas that is free in testnet, so an
     * unconfigured oracle pokes the pool the moment the quarantine is over. Turning it on is a
     * mainnet decision, taken where the price of TON is a real number.
     */
    it('waits for nobody unless somebody asked it to', () => {
        expect(loadConfig(base).watcher.finalizeGraceSeconds).toBe(0);
    });

    it('takes the wait in seconds, the units the pool states its own deadlines in', () => {
        expect(loadConfig({ ...base, FINALIZE_GRACE_SECONDS: '3600' }).watcher.finalizeGraceSeconds).toBe(3_600);
    });
});
