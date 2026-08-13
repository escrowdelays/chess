import { Router } from 'express';
import { z } from 'zod';

import { buildAccount, buildGame } from './build';
import type { AccountSpec, MockAccount } from './build';
import { DEFAULT_SCENARIO, scenarios } from './scenarios';
import type { LichessGame } from './types';
import type { World } from './world';

/**
 * The half of this server that has no counterpart upstream: how a run says what happened.
 *
 * It exists because the expensive part of testing against Lichess is not the API, it is the
 * chess — a pool needs games that were played inside its window, and playing four rapid games
 * takes an evening per attempt. Here it is one request, so the questions worth asking (what
 * if the opponent is in the pool, what if the clock is off by a second, what if Lichess
 * answers 429 in the middle of a report) each cost seconds instead of an evening.
 */

const perfKey = z.enum(['bullet', 'blitz', 'rapid']);

const accountSpec = z.object({
    username: z.string().min(1),
    perf: perfKey.optional(),
    rating: z.number().int().min(400).max(3500).optional(),
    games: z.number().int().min(0).optional(),
    prov: z.boolean().optional(),
    peakRating: z.number().int().min(400).max(3500).optional(),
    disabled: z.boolean().optional(),
    tosViolation: z.boolean().optional(),
});

/** What a game is allowed to differ in, one field per rule in §3.1. */
const gameShape = {
    perf: perfKey.optional(),
    clockInitial: z.number().int().min(0).optional(),
    clockIncrement: z.number().int().min(0).optional(),
    rated: z.boolean().optional(),
    variant: z.string().optional(),
    source: z.string().optional(),
    status: z.string().optional(),
    durationSeconds: z.number().int().min(0).optional(),
};

const gameSpec = z.object({
    id: z.string().optional(),
    white: z.string().min(1),
    black: z.string().min(1),
    winner: z.enum(['white', 'black']).optional(),
    /** Unix seconds. */
    at: z.number().int().optional(),
    /** Relative to now, negative for the past. Ignored when `at` is given. */
    inSeconds: z.number().int().optional(),
    ...gameShape,
});

const playRequest = z.object({
    player: z.string().min(1),
    results: z.array(z.enum(['win', 'draw', 'loss'])).min(1),
    /** Cycled through. Left out, every game gets an opponent of its own. */
    opponents: z.array(z.string().min(1)).optional(),
    startAt: z.number().int().optional(),
    spacingSeconds: z.number().int().min(0).optional(),
    colors: z.enum(['alternate', 'white', 'black']).optional(),
    ...gameShape,
});

const faultRequest = z.object({
    status: z.number().int().min(400).max(599),
    times: z.number().int().min(1).default(1),
    path: z.string().optional(),
    retryAfter: z.number().int().min(0).optional(),
});

export function controlApi(world: World): Router {
    const router = Router();

    const ensure = (username: string, spec: Partial<AccountSpec> = {}): MockAccount => {
        const existing = world.find(username);
        if (existing) {
            return existing;
        }
        const account = buildAccount({ username, ...spec }, world.now());
        world.upsert(account);
        return account;
    };

    router.get('/state', (_req, res) => {
        res.json(stateOf(world));
    });

    router.post('/reset', (req, res) => {
        const name = (req.body?.scenario as string | undefined) ?? DEFAULT_SCENARIO;
        const roster = scenarios[name];
        if (!roster) {
            res.status(400).json({ error: `Unknown scenario: ${name}`, known: Object.keys(scenarios) });
            return;
        }
        const now = world.now();
        world.reset(roster.map((spec) => buildAccount(spec, now)));
        res.json({ scenario: name, ...stateOf(world) });
    });

    router.post('/accounts', (req, res) => {
        const body = req.body as unknown;
        const list = Array.isArray(body) ? body : ((body as { accounts?: unknown[] })?.accounts ?? [body]);
        const parsed = z.array(accountSpec).safeParse(list);
        if (!parsed.success) {
            res.status(400).json({ error: 'Invalid account', issues: issuesOf(parsed.error) });
            return;
        }

        const now = world.now();
        const accounts = parsed.data.map((spec) => {
            const account = buildAccount(spec, now);
            world.upsert(account);
            return account.username;
        });
        res.json({ accounts });
    });

    router.post('/games', (req, res) => {
        const body = req.body as unknown;
        const list = Array.isArray(body) ? body : ((body as { games?: unknown[] })?.games ?? [body]);
        const parsed = z.array(gameSpec).safeParse(list);
        if (!parsed.success) {
            res.status(400).json({ error: 'Invalid game', issues: issuesOf(parsed.error) });
            return;
        }

        const now = world.now();
        const games = parsed.data.map((spec) => {
            const white = ensure(spec.white);
            const black = ensure(spec.black);
            return buildGame({
                ...spec,
                at: spec.at ?? now + (spec.inSeconds ?? 0),
                whiteRating: ratingOf(white, spec.perf),
                blackRating: ratingOf(black, spec.perf),
            });
        });
        world.addGames(games);
        res.json({ games: games.map(summarize) });
    });

    /**
     * A whole session in one request: results in order, one opponent per game unless told
     * otherwise, colours alternating the way a pairing queue hands them out.
     */
    router.post('/play', (req, res) => {
        const parsed = playRequest.safeParse(req.body);
        if (!parsed.success) {
            res.status(400).json({ error: 'Invalid play request', issues: issuesOf(parsed.error) });
            return;
        }
        const request = parsed.data;

        const player = ensure(request.player);
        const startAt = request.startAt ?? world.now();
        const spacing = request.spacingSeconds ?? 300;

        const games = request.results.map((result, index) => {
            const opponentName = request.opponents
                ? request.opponents[index % request.opponents.length]
                : `stranger${world.gameCount() + index + 1}`;
            const opponent = ensure(opponentName, { rating: ratingOf(player, request.perf) });

            const playerIsWhite =
                request.colors === 'white'
                    ? true
                    : request.colors === 'black'
                      ? false
                      : index % 2 === 0;
            const winner: 'white' | 'black' | undefined =
                result === 'draw' ? undefined : (result === 'win') === playerIsWhite ? 'white' : 'black';

            return buildGame({
                white: playerIsWhite ? player.username : opponent.username,
                black: playerIsWhite ? opponent.username : player.username,
                winner,
                at: startAt + index * spacing,
                perf: request.perf,
                clockInitial: request.clockInitial,
                clockIncrement: request.clockIncrement,
                rated: request.rated,
                variant: request.variant,
                source: request.source,
                status: request.status,
                durationSeconds: request.durationSeconds,
                whiteRating: ratingOf(playerIsWhite ? player : opponent, request.perf),
                blackRating: ratingOf(playerIsWhite ? opponent : player, request.perf),
            });
        });

        world.addGames(games);
        res.json({ games: games.map(summarize) });
    });

    /** Makes the next requests fail, which is the only way to rehearse the oracle's retries. */
    router.post('/fault', (req, res) => {
        const parsed = faultRequest.safeParse(req.body);
        if (!parsed.success) {
            res.status(400).json({ error: 'Invalid fault', issues: issuesOf(parsed.error) });
            return;
        }
        world.addFault(parsed.data);
        res.json({ faults: world.listFaults() });
    });

    return router;
}

const ratingOf = (account: MockAccount, perf?: string): number => {
    const chosen = perf ? account.perfs[perf] : Object.values(account.perfs)[0];
    return chosen?.rating ?? 1500;
};

const summarize = (game: LichessGame) => ({
    id: game.id,
    at: Math.floor(game.createdAt / 1000),
    white: game.players.white?.user?.id,
    black: game.players.black?.user?.id,
    winner: game.winner ?? 'draw',
    perf: game.perf,
    clock: game.clock,
    rated: game.rated,
    source: game.source,
});

const issuesOf = (error: z.ZodError): string[] =>
    error.issues.map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`);

function stateOf(world: World) {
    return {
        accounts: world.list().map((account) => ({
            username: account.username,
            perfs: Object.fromEntries(
                Object.entries(account.perfs).map(([key, perf]) => [
                    key,
                    { rating: perf.rating, games: perf.games, ...(perf.prov ? { prov: true } : {}) },
                ]),
            ),
            ...(account.disabled ? { disabled: true } : {}),
            ...(account.tosViolation ? { tosViolation: true } : {}),
        })),
        games: world.gameCount(),
        faults: world.listFaults(),
    };
}
