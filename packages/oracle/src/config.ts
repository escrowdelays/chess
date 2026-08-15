import { Address, toNano } from '@ton/core';
import { z } from 'zod';

/**
 * Configuration is read once, validated once, and never read from `process.env` again.
 *
 * Everything with a sane default has one; the two things that cannot have one are the oracle's
 * signing mnemonic and the URL it is reachable at. The mnemonic is the key the pools check
 * permits against, and `PUBLIC_URL` has to match the redirect URI registered with the OAuth
 * flow byte for byte, or Lichess refuses the token exchange with an error that says nothing
 * about the cause.
 */

const schema = z.object({
    PORT: z.coerce.number().int().min(1).max(65535).default(8787),
    /** Where this service is reachable from a browser; the OAuth redirect is derived from it. */
    PUBLIC_URL: z.string().url().default('http://localhost:8787'),
    /** Where the player is sent back to after linking. Unset means the callback answers JSON. */
    WEB_APP_URL: z.string().url().optional(),
    /**
     * Extra browser origins allowed to call this service, comma separated. `WEB_APP_URL` is
     * always allowed; this is for the second copy of the app — a preview build, a laptop on
     * the local network during a demo — without editing where players are redirected to.
     */
    CORS_ORIGINS: z.string().default(''),

    LICHESS_BASE_URL: z.string().url().default('https://lichess.org'),
    /** Any unique string; Lichess has no client registration for public clients. */
    LICHESS_CLIENT_ID: z.string().min(1).default('chesscrow-oracle'),
    LICHESS_MIN_INTERVAL_MS: z.coerce.number().int().min(0).default(1_000),
    LICHESS_MAX_RETRIES: z.coerce.number().int().min(0).default(3),
    LICHESS_COOLDOWN_MS: z.coerce.number().int().min(0).default(60_000),

    /** 24 words. Derives the ed25519 key pool permits are signed with. */
    ORACLE_MNEMONIC: z.string().min(1),

    TON_ENDPOINT: z.string().url().default('https://testnet.toncenter.com/api/v2/jsonRPC'),
    TON_API_KEY: z.string().optional(),

    LINK_STORE_PATH: z.string().min(1).default('./data/links.json'),
    SEAT_LEDGER_PATH: z.string().min(1).default('./data/seats.json'),
    OAUTH_SESSION_TTL_SECONDS: z.coerce.number().int().min(60).default(600),
    PERMIT_TTL_SECONDS: z.coerce.number().int().min(60).default(900),

    /**
     * Domains a wallet may sign a `ton_proof` for — host and port, as the wallet reports them,
     * not origins. Left empty it follows the app: whatever `WEB_APP_URL` and `CORS_ORIGINS`
     * already allow, since those are the pages that can call this service at all.
     */
    TON_PROOF_DOMAINS: z.string().default(''),
    /** How long a wallet signature stays good for, and therefore how long a challenge lives. */
    TON_PROOF_TTL_SECONDS: z.coerce.number().int().min(60).default(900),
    /** Tolerance for a wallet whose clock runs ahead of ours. */
    TON_PROOF_CLOCK_SKEW_SECONDS: z.coerce.number().int().min(0).default(60),

    /**
     * Participants per `SubmitResults`. The contract iterates the dictionary it is handed, so
     * this bounds the gas of one message; the whole point of chunking is that the oracle,
     * not the size of the pool, picks that bound.
     */
    RESULTS_CHUNK_SIZE: z.coerce.number().int().min(1).max(255).default(25),
    /**
     * How long a provisional table is served from cache.
     *
     * The only thing standing between one open browser tab and the Lichess quota this service
     * cannot replace: computing a table is a stream of games per participant, and the page
     * showing it refreshes on a timer. Zero recomputes on every request, which is for the
     * stand-in in `packages/mock-lichess` and nowhere else.
     */
    STANDINGS_TTL_SECONDS: z.coerce.number().int().min(0).default(300),
    /** How long a poke is given to be delivered before the pass gives up and retries later. */
    POKE_SETTLE_ATTEMPTS: z.coerce.number().int().min(0).default(10),
    POKE_SETTLE_INTERVAL_MS: z.coerce.number().int().min(100).default(1_500),
    /** TON attached to the oracle's own messages. Anything left over stays with the pool. */
    SUBMIT_RESULTS_VALUE: z.string().default('0.1'),
    DISQUALIFY_VALUE: z.string().default('0.05'),
    POKE_VALUE: z.string().default('0.05'),
    CHAIN_CONFIRM_ATTEMPTS: z.coerce.number().int().min(1).default(20),
    CHAIN_CONFIRM_INTERVAL_MS: z.coerce.number().int().min(100).default(1_500),

    /**
     * How long the public list of pools is served from cache.
     *
     * A refresh is a chain read per known pool, so this is what keeps the list from costing one
     * per reader. Matched to the watcher's minute on purpose: the list cannot be fresher than
     * the oracle's own view of the world, and one read per pool per minute is a budget already
     * spent. Seats and the pot on a single pool's page come from the chain, not from here.
     */
    POOL_LIST_TTL_SECONDS: z.coerce.number().int().min(0).default(60),

    /** Set to 0 to never report on a timer and drive the oracle over HTTP instead. */
    WATCH_INTERVAL_MS: z.coerce.number().int().min(0).default(60_000),
    /** Comma-separated pools to watch beyond the ones this oracle issued permits for. */
    WATCH_POOLS: z.string().default(''),
    /**
     * How long a finished quarantine is left to the first participant who wants paying before
     * the oracle pokes the pool itself. The default sends it straight away: a delay is a
     * delay in people getting their money, and what it buys — gas the oracle does not spend —
     * is worth nothing while testnet TON is free.
     */
    FINALIZE_GRACE_SECONDS: z.coerce.number().int().min(0).default(0),
    /** Guards the endpoints that spend the oracle's TON. Unset disables them entirely. */
    ADMIN_TOKEN: z.string().min(16).optional(),

    RATING_WINDOW_DAYS: z.coerce.number().int().min(7).default(90),
    RATING_WEEK_DAYS: z.coerce.number().int().min(1).default(7),

    /** Requests per minute per IP on the endpoints that talk to Lichess. */
    REQUESTS_PER_MINUTE: z.coerce.number().int().min(1).default(30),
});

export type OracleConfig = {
    port: number;
    publicUrl: string;
    webAppUrl?: string;
    corsOrigins: string[];
    lichess: {
        baseUrl: string;
        clientId: string;
        redirectUri: string;
        minIntervalMs: number;
        maxRetries: number;
        cooldownMs: number;
    };
    ton: { endpoint: string; apiKey?: string };
    oracleMnemonic: string[];
    linkStorePath: string;
    seatLedgerPath: string;
    oauthSessionTtlSeconds: number;
    permitTtlSeconds: number;
    proof: { allowedDomains: string[]; maxAgeSeconds: number; clockSkewSeconds: number };
    anchor: { windowDays: number; weekDays: number };
    requestsPerMinute: number;
    scoring: {
        chunkSize: number;
        settleAttempts: number;
        settleIntervalMs: number;
        standingsTtlSeconds: number;
    };
    writer: {
        submitResultsValue: bigint;
        disqualifyValue: bigint;
        pokeValue: bigint;
        confirmAttempts: number;
        confirmIntervalMs: number;
    };
    watcher: { intervalMs: number; pools: Address[]; finalizeGraceSeconds: number };
    poolList: { ttlSeconds: number };
    adminToken?: string;
};

export const OAUTH_CALLBACK_PATH = '/auth/lichess/callback';

export function loadConfig(env: NodeJS.ProcessEnv = process.env): OracleConfig {
    const parsed = schema.safeParse(env);
    if (!parsed.success) {
        const problems = parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('\n  ');
        throw new Error(`Invalid oracle configuration:\n  ${problems}`);
    }
    const raw = parsed.data;

    const words = raw.ORACLE_MNEMONIC.trim().split(/\s+/);
    if (words.length !== 24) {
        throw new Error(`ORACLE_MNEMONIC must be 24 words, got ${words.length}`);
    }

    const corsOrigins = parseOrigins(raw.CORS_ORIGINS, raw.WEB_APP_URL);

    return {
        port: raw.PORT,
        publicUrl: raw.PUBLIC_URL,
        webAppUrl: raw.WEB_APP_URL,
        corsOrigins,
        lichess: {
            baseUrl: raw.LICHESS_BASE_URL,
            clientId: raw.LICHESS_CLIENT_ID,
            redirectUri: new URL(OAUTH_CALLBACK_PATH, raw.PUBLIC_URL).toString(),
            minIntervalMs: raw.LICHESS_MIN_INTERVAL_MS,
            maxRetries: raw.LICHESS_MAX_RETRIES,
            cooldownMs: raw.LICHESS_COOLDOWN_MS,
        },
        ton: { endpoint: raw.TON_ENDPOINT, apiKey: raw.TON_API_KEY },
        oracleMnemonic: words,
        linkStorePath: raw.LINK_STORE_PATH,
        seatLedgerPath: raw.SEAT_LEDGER_PATH,
        oauthSessionTtlSeconds: raw.OAUTH_SESSION_TTL_SECONDS,
        permitTtlSeconds: raw.PERMIT_TTL_SECONDS,
        proof: {
            allowedDomains: parseProofDomains(raw.TON_PROOF_DOMAINS, corsOrigins),
            maxAgeSeconds: raw.TON_PROOF_TTL_SECONDS,
            clockSkewSeconds: raw.TON_PROOF_CLOCK_SKEW_SECONDS,
        },
        anchor: { windowDays: raw.RATING_WINDOW_DAYS, weekDays: raw.RATING_WEEK_DAYS },
        requestsPerMinute: raw.REQUESTS_PER_MINUTE,
        scoring: {
            chunkSize: raw.RESULTS_CHUNK_SIZE,
            settleAttempts: raw.POKE_SETTLE_ATTEMPTS,
            settleIntervalMs: raw.POKE_SETTLE_INTERVAL_MS,
            standingsTtlSeconds: raw.STANDINGS_TTL_SECONDS,
        },
        writer: {
            submitResultsValue: parseTon(raw.SUBMIT_RESULTS_VALUE, 'SUBMIT_RESULTS_VALUE'),
            disqualifyValue: parseTon(raw.DISQUALIFY_VALUE, 'DISQUALIFY_VALUE'),
            pokeValue: parseTon(raw.POKE_VALUE, 'POKE_VALUE'),
            confirmAttempts: raw.CHAIN_CONFIRM_ATTEMPTS,
            confirmIntervalMs: raw.CHAIN_CONFIRM_INTERVAL_MS,
        },
        watcher: {
            intervalMs: raw.WATCH_INTERVAL_MS,
            pools: parsePools(raw.WATCH_POOLS),
            finalizeGraceSeconds: raw.FINALIZE_GRACE_SECONDS,
        },
        poolList: { ttlSeconds: raw.POOL_LIST_TTL_SECONDS },
        adminToken: raw.ADMIN_TOKEN,
    };
}

function parseTon(value: string, field: string): bigint {
    try {
        return toNano(value);
    } catch {
        throw new Error(`${field} must be an amount in TON, got "${value}"`);
    }
}

/**
 * Origins are compared as the browser sends them: scheme, host and port, no path and no
 * trailing slash. `new URL(...).origin` is what normalizes `http://localhost:5173/` into
 * something an `Origin:` header can ever equal.
 *
 * Anything that is not http or https is refused rather than normalized. `new URL` is lenient
 * enough to read `localhost:5173` as a scheme called `localhost`, whose origin is the string
 * `"null"` — and `"null"` is exactly what a sandboxed iframe sends, so a typo would have
 * turned into a rule that admits the one origin nobody can vouch for.
 */
function parseOrigins(value: string, webAppUrl?: string): string[] {
    const listed = [...(webAppUrl ? [webAppUrl] : []), ...value.split(',')]
        .map((entry) => entry.trim())
        .filter((entry) => entry.length > 0)
        .map((entry) => {
            let origin: string;
            try {
                const url = new URL(entry);
                origin = url.protocol === 'http:' || url.protocol === 'https:' ? url.origin : 'null';
            } catch {
                origin = 'null';
            }
            if (origin === 'null') {
                throw new Error(`CORS_ORIGINS contains something that is not an http(s) URL: "${entry}"`);
            }
            return origin;
        });
    return [...new Set(listed)];
}

/**
 * Domains for `ton_proof`, which are *hosts* and not origins: a wallet signs `localhost:5173`,
 * with no scheme and no slash, so the two lists cannot be the same strings.
 *
 * Defaulting to the hosts of the allowed origins keeps one thing configured instead of two — an
 * app that may call this service is an app whose wallets may sign in to it. An explicit list
 * overrides that, which is what a borrowed `tonconnect-manifest.json` needs: the domain a wallet
 * reports comes from the manifest it fetched, so it need not be a page this service ever serves.
 */
function parseProofDomains(value: string, corsOrigins: string[]): string[] {
    const listed = value
        .split(',')
        .map((entry) => entry.trim())
        .filter((entry) => entry.length > 0);

    if (listed.length > 0) {
        for (const domain of listed) {
            if (/^[a-z]+:\/\//i.test(domain) || domain.includes('/')) {
                throw new Error(
                    `TON_PROOF_DOMAINS takes host names, not URLs: "${domain}" should be its host and port only`,
                );
            }
        }
        return [...new Set(listed)];
    }

    return [...new Set(corsOrigins.map((origin) => new URL(origin).host))];
}

function parsePools(value: string): Address[] {
    return value
        .split(',')
        .map((entry) => entry.trim())
        .filter((entry) => entry.length > 0)
        .map((entry) => {
            try {
                return Address.parse(entry);
            } catch {
                throw new Error(`WATCH_POOLS contains something that is not a TON address: "${entry}"`);
            }
        });
}
