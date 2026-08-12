import { Address } from '@ton/core';
import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import { z } from 'zod';

import { PoolState } from '../chain/contract-wrappers';
import type { PoolSnapshot } from '../chain/pool-reader';
import { ErrorCode, OracleError } from '../errors';
import type { LinkingService } from '../links/service';
import type { PermitService } from '../permits/service';
import { OAUTH_CALLBACK_PATH } from '../config';
import { rateLimit } from './rate-limit';
import type { Logger } from '../logger';

export type AppDeps = {
    linking: LinkingService;
    permits: PermitService;
    oraclePublicKey: Buffer;
    logger: Logger;
    /** Where to bounce the browser after a login; unset means the callback answers JSON. */
    webAppUrl?: string;
    requestsPerMinute: number;
    nowMs?: () => number;
};

const startBody = z.object({
    tonAddress: z.string().min(1),
    /** Prefills the Lichess login form; purely a convenience. */
    usernameHint: z.string().min(1).max(64).optional(),
});

const permitBody = z.object({
    tonAddress: z.string().min(1),
    poolAddress: z.string().min(1),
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
        });
    });

    /**
     * Step one of linking: hand back a Lichess authorization URL for this wallet.
     *
     * The verifier stays here and the state is what ties the callback to this request, so the
     * URL is safe to hand to the browser.
     */
    app.post('/links/start', throttle, (req, res) => {
        const body = parse(startBody, req.body);
        const started = deps.linking.start({
            tonAddress: parseAddress(body.tonAddress, 'tonAddress'),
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

function poolView(pool: PoolSnapshot) {
    return {
        address: pool.address.toString(),
        state: stateNames[pool.state] ?? String(pool.state),
        participantCount: pool.participantCount,
        maxParticipants: pool.config.maxParticipants,
        minParticipants: pool.config.minParticipants,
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
