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
    OAUTH_SESSION_TTL_SECONDS: z.coerce.number().int().min(60).default(600),
    PERMIT_TTL_SECONDS: z.coerce.number().int().min(60).default(900),

    RATING_WINDOW_DAYS: z.coerce.number().int().min(7).default(90),
    RATING_WEEK_DAYS: z.coerce.number().int().min(1).default(7),

    /** Requests per minute per IP on the endpoints that talk to Lichess. */
    REQUESTS_PER_MINUTE: z.coerce.number().int().min(1).default(30),
});

export type OracleConfig = {
    port: number;
    publicUrl: string;
    webAppUrl?: string;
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
    oauthSessionTtlSeconds: number;
    permitTtlSeconds: number;
    anchor: { windowDays: number; weekDays: number };
    requestsPerMinute: number;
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

    return {
        port: raw.PORT,
        publicUrl: raw.PUBLIC_URL,
        webAppUrl: raw.WEB_APP_URL,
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
        oauthSessionTtlSeconds: raw.OAUTH_SESSION_TTL_SECONDS,
        permitTtlSeconds: raw.PERMIT_TTL_SECONDS,
        anchor: { windowDays: raw.RATING_WINDOW_DAYS, weekDays: raw.RATING_WEEK_DAYS },
        requestsPerMinute: raw.REQUESTS_PER_MINUTE,
    };
}
