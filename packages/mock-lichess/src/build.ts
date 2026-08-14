import { HISTORY_NAMES, PerfKey } from './types';
import type { LichessGame, LichessPerf, LichessRatingHistory, LichessUser } from './types';

/**
 * Accounts and games, built from the little that a scenario has to say about them.
 *
 * Both builders default to the shape that *passes*: an established rating with a flat history,
 * and a rated standard game from the pairing queue. Every check in the oracle is then one
 * field away — a scenario says `prov: true` or `source: 'friend'` and nothing else, so what a
 * scenario is testing is visible in the scenario.
 */

export const DAY = 86_400;

export type MockAccount = {
    /** Lowercase; this is what the oracle hashes into the pool. */
    id: string;
    username: string;
    perfs: Record<string, LichessPerf>;
    history: LichessRatingHistory;
    createdAt: number;
    disabled?: boolean;
    tosViolation?: boolean;
};

export type AccountSpec = {
    username: string;
    perf?: PerfKey;
    rating?: number;
    /** Games played in the category. Zero is how an account has no rating there at all. */
    games?: number;
    /** Lichess does not trust the rating yet, and neither does the oracle. */
    prov?: boolean;
    /**
     * The strongest weekly median in the last 90 days, which is what the anchor of §3.3 is.
     * Leaving it out means a flat history: the account is at its own best form and nothing
     * can be a drop from it. Setting it above `rating` is what a sandbagger looks like.
     */
    peakRating?: number;
    disabled?: boolean;
    tosViolation?: boolean;
};

/** Weeks of history handed out, one point each. The anchor window is 13. */
const HISTORY_WEEKS = 16;

export function buildAccount(spec: AccountSpec, now: number): MockAccount {
    const perf = spec.perf ?? 'rapid';
    const rating = spec.rating ?? 1500;
    const games = spec.games ?? 200;
    const peak = spec.peakRating ?? rating;

    const perfs: Record<string, LichessPerf> = {};
    if (games > 0) {
        perfs[perf] = {
            games,
            rating,
            rd: spec.prov ? 140 : 45,
            prog: 0,
            ...(spec.prov ? { prov: true } : {}),
        };
    }

    return {
        id: spec.username.toLowerCase(),
        username: spec.username,
        perfs,
        history: games > 0 ? buildHistory(perf, rating, peak, now) : [],
        createdAt: (now - 400 * DAY) * 1000,
        ...(spec.disabled ? { disabled: true } : {}),
        ...(spec.tosViolation ? { tosViolation: true } : {}),
    };
}

/**
 * One point per week, oldest first, with the peak held until the last fortnight.
 *
 * The oracle carries the median of the last week with points forward across weeks without any,
 * so a sparse history and a flat dense one anchor to the same number — but only a dense one shows in
 * `/pools/:pool/results` as weeks with samples, which is what makes a rejected entry
 * explainable to the player it rejected.
 */
function buildHistory(perf: PerfKey, rating: number, peak: number, now: number): LichessRatingHistory {
    const points: [number, number, number, number][] = [];
    for (let week = HISTORY_WEEKS; week >= 0; week--) {
        const at = new Date((now - week * 7 * DAY) * 1000);
        points.push([
            at.getUTCFullYear(),
            at.getUTCMonth(),
            at.getUTCDate(),
            week <= 1 ? rating : peak,
        ]);
    }
    return [{ name: HISTORY_NAMES[perf], points }];
}

export function accountToUser(account: MockAccount): LichessUser {
    return {
        id: account.id,
        username: account.username,
        perfs: account.perfs,
        createdAt: account.createdAt,
        ...(account.disabled ? { disabled: true } : {}),
        ...(account.tosViolation ? { tosViolation: true } : {}),
    };
}

export type GameSpec = {
    id?: string;
    white: string;
    black: string;
    /** Unix seconds. */
    at: number;
    winner?: 'white' | 'black';
    perf?: PerfKey;
    clockInitial?: number;
    clockIncrement?: number;
    rated?: boolean;
    variant?: string;
    /** `pool` is the shared pairing queue and the only source §3.1 counts. */
    source?: string;
    status?: string;
    durationSeconds?: number;
    whiteRating?: number;
    blackRating?: number;
};

let sequence = 0;

export function buildGame(spec: GameSpec): LichessGame {
    const perf = spec.perf ?? 'rapid';
    const duration = spec.durationSeconds ?? 600;
    sequence += 1;

    return {
        id: spec.id ?? `mock${String(sequence).padStart(4, '0')}`,
        rated: spec.rated ?? true,
        variant: spec.variant ?? 'standard',
        speed: perf,
        perf,
        createdAt: spec.at * 1000,
        lastMoveAt: (spec.at + duration) * 1000,
        status: spec.status ?? (spec.winner ? 'resign' : 'draw'),
        source: spec.source ?? 'pool',
        players: {
            white: {
                user: { id: spec.white.toLowerCase(), name: spec.white },
                rating: spec.whiteRating ?? 1500,
            },
            black: {
                user: { id: spec.black.toLowerCase(), name: spec.black },
                rating: spec.blackRating ?? 1500,
            },
        },
        ...(spec.winner ? { winner: spec.winner } : {}),
        clock: {
            initial: spec.clockInitial ?? 600,
            increment: spec.clockIncrement ?? 0,
            totalTime: (spec.clockInitial ?? 600) + 40 * (spec.clockIncrement ?? 0),
        },
    };
}
