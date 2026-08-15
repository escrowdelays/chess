import { timingSafeEqual } from 'node:crypto';

import { Address } from '@ton/core';
import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import { z } from 'zod';

import { PoolState } from '../chain/contract-wrappers';
import type { PoolSummary } from '../chain/pool-reader';
import { ErrorCode, OracleError } from '../errors';
import type { LinkingService } from '../links/service';
import type { PermitService } from '../permits/service';
import type { PoolDirectory, PoolListing } from '../pools/directory';
import type { ScoringReport, ScoringService, Standings } from '../scoring/service';
import { OAUTH_CALLBACK_PATH } from '../config';
import { rateLimit } from './rate-limit';
import type { Logger } from '../logger';

export type AppDeps = {
    linking: LinkingService;
    permits: PermitService;
    scoring: ScoringService;
    pools: PoolDirectory;
    oraclePublicKey: Buffer;
    /** The address pools must name as their oracle for anything this service sends to land. */
    oracleWalletAddress: Address;
    /** Domains a wallet may sign a `ton_proof` for; reported by `/health`. */
    tonProofDomains: string[];
    logger: Logger;
    /** Where to bounce the browser after a login; unset means the callback answers JSON. */
    webAppUrl?: string;
    /** Browser origins allowed to call this service. Empty means none, not all. */
    corsOrigins?: string[];
    requestsPerMinute: number;
    /** Shared secret for the scoring endpoints. Unset leaves them switched off. */
    adminToken?: string;
    nowMs?: () => number;
};

/**
 * A `TonProofItemReply` plus the two fields that arrive with the address item next to it.
 *
 * Bounded field by field even though the body as a whole is already capped: these are strings
 * that get parsed as a cell, a key and a signature, and a size that cannot be exceeded is one
 * fewer thing for those parsers to be careful about.
 */
const proofBody = z.object({
    timestamp: z.coerce.number().int().min(0),
    domain: z.object({
        lengthBytes: z.coerce.number().int().min(0).max(4096),
        value: z.string().min(1).max(253),
    }),
    signature: z.string().min(1).max(256),
    payload: z.string().min(1).max(256),
    stateInit: z.string().min(1).max(4096),
    publicKey: z.string().min(1).max(128).optional(),
});

const startBody = z.object({
    tonAddress: z.string().min(1),
    /** What the wallet signed to show the address above is really its own. */
    proof: proofBody,
    /** Prefills the Lichess login form; purely a convenience. */
    usernameHint: z.string().min(1).max(64).optional(),
});

const permitBody = z.object({
    tonAddress: z.string().min(1),
    poolAddress: z.string().min(1),
});

/**
 * Spelled out rather than coerced with `Boolean`: `?open=maybe` is a caller who believes they
 * are filtering, and answering the unfiltered list to that is worse than refusing it.
 */
const poolsQuery = z.object({
    open: z.enum(['0', '1', 'true', 'false']).optional(),
});

const callbackQuery = z.object({
    code: z.string().min(1).optional(),
    state: z.string().min(1).optional(),
    error: z.string().min(1).optional(),
    error_description: z.string().optional(),
});

/**
 * The oracle's HTTP surface.
 *
 * Two things happen here and nothing else: a player proves they own a Lichess account, and a
 * player asks whether they may enter a specific pool. Both answers are stateless as far as the
 * chain is concerned — the service never sends a transaction on a player's behalf, it signs a
 * permit and hands it back, so a compromised endpoint cannot move anybody's money.
 */
export function buildApp(deps: AppDeps): Express {
    const app = express();
    app.use(allowOrigins(deps.corsOrigins ?? []));
    app.use(express.json({ limit: '16kb' }));
    // Behind a reverse proxy the client address arrives in a header; without this every caller
    // would share one rate-limit bucket.
    app.set('trust proxy', true);

    const throttle = rateLimit({ perMinute: deps.requestsPerMinute, nowMs: deps.nowMs ?? Date.now });

    app.get('/health', (_req, res) => {
        res.json({
            status: 'ok',
            /** Pools must be created with this key, otherwise permits from here are refused. */
            oraclePublicKey: deps.oraclePublicKey.toString('hex'),
            /** And with this address, or the score this service publishes will not be accepted. */
            oracleAddress: deps.oracleWalletAddress.toString(),
            /**
             * Which domains a wallet may sign in from. Published because it is configuration
             * rather than a secret, and because a client that signed for the wrong one has no
             * other way to find out — the runner, which has no browser, picks its domain here.
             */
            tonProofDomains: deps.tonProofDomains,
        });
    });

    /**
     * Every pool this oracle knows about: the ones it signed a permit for, plus `WATCH_POOLS`.
     *
     * Public, and nothing here is a disclosure — a pool's address, phase and pot are on the
     * chain, and the list only saves a reader from having to be told each address. Served from
     * a cache the service refreshes on a clock, because a chain read per reader is what this
     * endpoint would otherwise cost.
     */
    app.get('/pools', throttle, async (req, res) => {
        const query = parse(poolsQuery, req.query);
        const listing = await deps.pools.list({ openOnly: query.open === '1' || query.open === 'true' });
        res.json(listingView(listing));
    });

    /**
     * Step zero of linking: a nonce for the wallet to sign.
     *
     * Separate from `/links/start` because of when TON Connect needs it — the payload goes into
     * the connection request, before a connection exists, while the binding is asked for after.
     */
    app.post('/links/challenge', throttle, (_req, res) => {
        res.json(deps.linking.challenge());
    });

    /**
     * Step one of linking: hand back a Lichess authorization URL for this wallet.
     *
     * The wallet must have signed the challenge above for the address it names, or this is a
     * request to bind somebody else's wallet. The verifier stays here and the state is what ties
     * the callback to this request, so the URL is safe to hand to the browser.
     */
    app.post('/links/start', throttle, (req, res) => {
        const body = parse(startBody, req.body);
        const started = deps.linking.start({
            tonAddress: parseAddress(body.tonAddress, 'tonAddress'),
            proof: body.proof,
            usernameHint: body.usernameHint,
        });
        res.json(started);
    });

    /** Step two: Lichess sends the player back here with an authorization code. */
    app.get(OAUTH_CALLBACK_PATH, async (req, res) => {
        const query = parse(callbackQuery, req.query);

        if (query.error) {
            const failure = new OracleError(
                query.error === 'access_denied' ? ErrorCode.OAUTH_DENIED : ErrorCode.OAUTH_FAILED,
                400,
                query.error_description ?? `Lichess returned "${query.error}"`,
            );
            respondToCallback(res, deps, { failure });
            return;
        }
        if (!query.code || !query.state) {
            throw OracleError.badRequest('The Lichess callback needs both a code and a state');
        }

        try {
            const link = await deps.linking.complete({ state: query.state, code: query.code });
            deps.logger.info('linked account', { tonAddress: link.tonAddress, lichessId: link.lichessId });
            respondToCallback(res, deps, { link });
        } catch (error) {
            if (!(error instanceof OracleError)) {
                throw error;
            }
            respondToCallback(res, deps, { failure: error });
        }
    });

    app.get('/links/:tonAddress', async (req, res) => {
        const address = parseAddress(String(req.params.tonAddress), 'tonAddress');
        const link = await deps.linking.linkOf(address);
        if (!link) {
            throw OracleError.notFound(ErrorCode.NOT_LINKED, 'This wallet has no Lichess account bound to it yet');
        }
        res.json({ ...link, tonAddress: address.toString() });
    });

    /**
     * The same decision a permit request makes, without the signature — so a client can show
     * "you are 40 points below this pool's floor" before asking anyone to sign a transfer.
     */
    app.get('/pools/:poolAddress/eligibility/:tonAddress', throttle, async (req, res) => {
        const decision = await deps.permits.decide({
            poolAddress: parseAddress(String(req.params.poolAddress), 'poolAddress'),
            tonAddress: parseAddress(String(req.params.tonAddress), 'tonAddress'),
        });

        res.json({
            allowed: decision.allowed,
            ...(decision.allowed ? {} : { reason: decision.code, message: decision.message }),
            pool: poolView(decision.pool),
            lichess: decision.link
                ? { id: decision.link.lichessId, username: decision.link.username }
                : null,
            rating: decision.rating
                ? {
                      perf: decision.rating.perf,
                      current: decision.rating.currentRating,
                      reference: decision.rating.referenceRating,
                      gamesPlayed: decision.rating.gamesPlayed,
                  }
                : null,
        });
    });

    /**
     * The provisional table, while the tournament is on and the money is still locked.
     *
     * Public, because the score is public by design and a pool nobody can watch is a pool
     * nobody believes. Throttled like everything else that reaches Lichess, and cached inside
     * the service — the pass behind one answer costs a stream of games per participant, so it
     * is the cache and not this route that makes the endpoint affordable.
     */
    app.get('/pools/:poolAddress/standings', throttle, async (req, res) => {
        const standings = await deps.scoring.standings(
            parseAddress(String(req.params.poolAddress), 'poolAddress'),
        );
        res.json(standingsView(standings));
    });

    /** The one endpoint that signs anything. */
    app.post('/permits', throttle, async (req, res) => {
        const body = parse(permitBody, req.body);
        const permit = await deps.permits.issue({
            tonAddress: parseAddress(body.tonAddress, 'tonAddress'),
            poolAddress: parseAddress(body.poolAddress, 'poolAddress'),
        });
        deps.logger.info('issued permit', {
            pool: permit.poolAddress,
            player: permit.playerAddress,
            lichessId: permit.lichessId,
            validUntil: permit.validUntil,
        });
        res.json(permit);
    });

    /**
     * The scoring side of the oracle, behind a shared secret.
     *
     * These three do what the watcher does on a timer, and they exist for the demo and for
     * operations rather than for players. They are guarded because a score costs a Lichess
     * stream per participant and the two that write cost the oracle's TON — an open endpoint
     * would let anyone drain its gas or burn its API quota. With no token configured they are
     * not routed at all, which is the safer thing to forget to set.
     */
    const admin = adminOnly(deps.adminToken);

    app.get('/pools/:poolAddress/results', admin, async (req, res) => {
        const report = await deps.scoring.score(parseAddress(String(req.params.poolAddress), 'poolAddress'));
        res.json(reportView(report));
    });

    app.post('/pools/:poolAddress/results', admin, async (req, res) => {
        const outcome = await deps.scoring.publish(parseAddress(String(req.params.poolAddress), 'poolAddress'));
        res.json({
            published: true,
            poked: outcome.poked,
            chunks: outcome.chunks,
            submitted: outcome.submitted.map((entry) => ({
                address: entry.address.toString(),
                points: entry.points,
            })),
            ...reportView(outcome.report),
        });
    });

    app.post('/pools/:poolAddress/disqualifications', admin, async (req, res) => {
        const outcome = await deps.scoring.sweepQuarantine(
            parseAddress(String(req.params.poolAddress), 'poolAddress'),
        );
        res.json({
            checked: outcome.checked,
            disqualified: outcome.disqualified.map((entry) => ({
                address: entry.address.toString(),
                username: entry.username,
            })),
        });
    });

    app.use((_req, res) => {
        res.status(404).json({ error: ErrorCode.NOT_FOUND, message: 'No such endpoint' });
    });

    app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
        if (error instanceof OracleError) {
            res.status(error.status).json(error.toJSON());
            return;
        }
        deps.logger.error('unhandled error', { error: String(error) });
        res.status(500).json({ error: ErrorCode.INTERNAL, message: 'Internal error' });
    });

    return app;
}

/**
 * Lets the web app call this service from a browser.
 *
 * Without it the app cannot do anything at all: a page served from one origin may not read a
 * response from another unless the response says so. The list is explicit rather than `*`
 * because the admin endpoints live on the same service, and an origin that is not on the list
 * gets no header — which is a refusal the browser enforces, not one this code has to.
 *
 * No credentials are involved either way: the app sends no cookies and the admin token is
 * typed in by an operator, never by a page.
 */
function allowOrigins(origins: string[]) {
    return (req: Request, res: Response, next: NextFunction): void => {
        const origin = req.header('origin');
        if (origin && origins.includes(origin)) {
            res.setHeader('access-control-allow-origin', origin);
            // The allowed origin varies by request, so a shared cache must key on it.
            res.setHeader('vary', 'Origin');
            res.setHeader('access-control-allow-methods', 'GET, POST, OPTIONS');
            res.setHeader('access-control-allow-headers', 'content-type, authorization');
            res.setHeader('access-control-max-age', '600');
        }

        if (req.method === 'OPTIONS') {
            // Answered here rather than by a route: a preflight is about the headers, and
            // routing it would mean declaring OPTIONS on every endpoint.
            res.status(origin && origins.includes(origin) ? 204 : 403).end();
            return;
        }
        next();
    };
}

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
    const result = schema.safeParse(value);
    if (!result.success) {
        throw OracleError.badRequest('Malformed request', {
            issues: result.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`),
        });
    }
    return result.data;
}

/** All spellings of a TON address are accepted; everything downstream uses the raw form. */
function parseAddress(value: string, field: string): Address {
    try {
        return Address.parse(value);
    } catch {
        throw OracleError.badRequest(`${field} is not a TON address`, { value });
    }
}

const stateNames = Object.fromEntries(Object.entries(PoolState).map(([name, code]) => [code, name.toLowerCase()]));

function poolView(pool: PoolSummary) {
    return {
        address: pool.address.toString(),
        state: stateNames[pool.state] ?? String(pool.state),
        participantCount: pool.participantCount,
        maxParticipants: pool.config.maxParticipants,
        minParticipants: pool.config.minParticipants,
        // Jetton units, as a string: a pot does not fit in a JSON number.
        pot: pool.pot.toString(),
        buyIn: pool.config.buyIn.toString(),
        jettonMasterAddress: pool.config.jettonMasterAddress.toString(),
        registrationDeadline: pool.config.registrationDeadline,
        startsAt: pool.config.startsAt,
        endsAt: pool.config.endsAt,
        gameRules: pool.config.gameRules,
        whitelistEnabled: pool.config.whitelistEnabled,
    };
}

/**
 * Compared with `timingSafeEqual` because the comparison is against a secret; the length is
 * checked first because that function throws on a mismatch instead of returning false.
 */
function adminOnly(token: string | undefined) {
    return (req: Request, _res: Response, next: NextFunction): void => {
        if (!token) {
            throw OracleError.notFound(ErrorCode.NOT_FOUND, 'No such endpoint');
        }
        const offered = String(req.header('authorization') ?? '').replace(/^Bearer\s+/i, '');
        const matches =
            offered.length === token.length && timingSafeEqual(Buffer.from(offered), Buffer.from(token));
        if (!matches) {
            throw new OracleError(ErrorCode.FORBIDDEN, 403, 'This endpoint needs the oracle admin token');
        }
        next();
    };
}

/**
 * The list, with the two derived flags next to each pool.
 *
 * `settled` travels with the row rather than removing it: a finished tournament is a community's
 * history, and a list that hides it shows pools that vanish the moment they end. `open` is the
 * same question `?open=1` filters on, answered for every row so that a client can show both
 * lists without asking twice.
 */
function listingView(listing: PoolListing) {
    return {
        computedAt: listing.computedAt,
        pools: listing.pools.map((entry) => ({
            ...poolView(entry.pool),
            settled: entry.settled,
            open: entry.open,
        })),
        unreachable: listing.unreachable.map((address) => address.toString()),
    };
}

/**
 * The public shape of a live table.
 *
 * Deliberately narrower than `reportView`: per-game rejection reasons stay on the admin
 * endpoint. They are a description of somebody's games — which of them were rated, against
 * whom, inside the window — and a table anybody may read is not the place for it. What is left
 * is what a player needs in order to check the number next to their own name: how many games
 * were counted out of how many were looked at.
 */
function standingsView(standings: Standings) {
    const { report } = standings;
    return {
        pool: poolView(report.pool),
        /**
         * Never anything but true, and sent anyway. This endpoint only answers for a pool that
         * has not been scored on the chain yet, so a client that forgets to check the phase
         * still cannot mistake this for a final table — and the day a final one is served from
         * here, the field is already in the shape the client reads.
         */
        provisional: true,
        computedAt: standings.computedAt,
        totalPoints: report.totalPoints,
        standings: [
            ...report.scores.map((score) => ({
                address: score.seat.address.toString(),
                username: score.seat.username,
                points: score.card.points,
                countedGames: score.card.counted.length,
                gamesSeen: score.card.seen,
            })),
            // Seats whose account the oracle cannot name are rows too. They are in the pool,
            // they will be reported with a zero, and leaving them out would show a table with
            // fewer players than the pool says it has.
            ...report.unresolved.map((seat) => ({
                address: seat.address.toString(),
                username: null,
                points: 0,
                countedGames: 0,
                gamesSeen: 0,
            })),
        ].sort((left, right) => right.points - left.points || left.address.localeCompare(right.address)),
    };
}

function reportView(report: ScoringReport) {
    return {
        pool: poolView(report.pool),
        totalPoints: report.totalPoints,
        scores: report.scores.map((score) => ({
            address: score.seat.address.toString(),
            username: score.seat.username,
            points: score.card.points,
            countedGames: score.card.counted.length,
            gamesSeen: score.card.seen,
            rejected: score.card.rejected,
            alreadyReported: score.seat.scoreReported,
            ...(score.failure ? { failure: score.failure } : {}),
        })),
        unresolved: report.unresolved.map((seat) => seat.address.toString()),
    };
}

/**
 * With a web app configured the browser is sent back to it, because the player is looking at a
 * page and not at a JSON response. Only the configured origin is ever used as a redirect
 * target: taking one from the request would turn the callback into an open redirect.
 */
function respondToCallback(
    res: Response,
    deps: AppDeps,
    outcome: { link?: { tonAddress: string; username: string }; failure?: OracleError },
): void {
    if (!deps.webAppUrl) {
        if (outcome.failure) {
            res.status(outcome.failure.status).json(outcome.failure.toJSON());
            return;
        }
        res.json({ linked: outcome.link });
        return;
    }

    const target = new URL(deps.webAppUrl);
    if (outcome.failure) {
        target.searchParams.set('linkError', outcome.failure.code);
        target.searchParams.set('linkErrorMessage', outcome.failure.message);
    } else if (outcome.link) {
        target.searchParams.set('linked', outcome.link.username);
        target.searchParams.set('address', Address.parseRaw(outcome.link.tonAddress).toString());
    }
    res.redirect(302, target.toString());
}
