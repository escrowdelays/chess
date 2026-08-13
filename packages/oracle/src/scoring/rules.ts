import { ScorePoints } from '../chain/contract-wrappers';
import type { LichessGame } from '../lichess/types';
import { lichessIdHash } from '../permits/lichess-id';

/**
 * §3.1 of the specification, as code.
 *
 * This module is deliberately pure and knows nothing about Lichess, the chain or the clock:
 * it takes games and a set of rules and answers with a score. That is what makes the rules
 * testable against a stored response, and the rules are the part of the oracle where a
 * mistake is a wrong payout rather than an error message.
 */

/** §3.1: farming one weak opponent is the cheapest way to inflate a score. */
export const MAX_GAMES_PER_OPPONENT = 2;

/**
 * Statuses that mean the pairing produced no game. Ratedness is decided when a game is
 * created, so an aborted game still says `rated: true` — without this it would be scored as
 * a loss, or as a draw, depending on nothing but which side ran out of patience first.
 */
const UNPLAYED_STATUSES = new Set(['created', 'started', 'aborted', 'noStart']);

export type GameFilter = {
    /** A `perfs` key, e.g. `blitz`. */
    perfKey: string;
    clockInitial: number;
    clockIncrement: number;
    /** Unix seconds, inclusive. */
    startsAt: number;
    /** Unix seconds, exclusive. */
    endsAt: number;
    gameLimit: number;
    /** Lowercase Lichess ids of the whole roster; games between two of them do not count. */
    poolLichessIds: ReadonlySet<string>;
    /**
     * Account hashes of roster members the oracle could not put a name to.
     *
     * They are in the pool — the contract has their hash — so §3.1 has to exclude games
     * against them too, and a name is not needed to recognise one: the opponent's id hashes
     * to the same thing. Empty in the ordinary case, and only consulted when it is not, so
     * the usual pool pays nothing for it.
     */
    poolLichessIdHashes?: ReadonlySet<bigint>;
};

export const RejectionReason = {
    NOT_RATED: 'not_rated',
    WRONG_VARIANT: 'wrong_variant',
    WRONG_PERF: 'wrong_perf',
    WRONG_CLOCK: 'wrong_clock',
    NOT_FROM_POOL: 'not_from_pool',
    NEVER_PLAYED: 'never_played',
    OUTSIDE_WINDOW: 'outside_window',
    NOT_A_PLAYER: 'not_a_player',
    ANONYMOUS_OPPONENT: 'anonymous_opponent',
    OPPONENT_IN_POOL: 'opponent_in_pool',
    OPPONENT_CAP: 'opponent_cap',
    OVER_GAME_LIMIT: 'over_game_limit',
} as const;

export type RejectionReason = (typeof RejectionReason)[keyof typeof RejectionReason];

export type GameResult = 'win' | 'draw' | 'loss';

export type CountedGame = {
    id: string;
    /** Unix seconds, converted from the export's milliseconds. */
    createdAt: number;
    opponentId: string;
    result: GameResult;
    points: number;
};

export type ScoreCard = {
    lichessId: string;
    points: number;
    counted: CountedGame[];
    /** Everything the export returned for this player, before any rule was applied. */
    seen: number;
    /** Counts per reason, for the log line that explains a score somebody disputes. */
    rejected: Partial<Record<RejectionReason, number>>;
};

/**
 * Walks one player's games in chronological order and keeps the ones that count.
 *
 * Stateful because two of the rules are: the cap of two games per opponent and the cut-off at
 * `gameLimit` both depend on what came before. Input **must** be oldest first — "the first
 * `gameLimit` qualifying games" is only well defined in one order, and handing this the
 * export's default newest-first order would score a different set of games.
 */
export class ScoreCollector {
    private readonly counted: CountedGame[] = [];
    private readonly rejected = new Map<RejectionReason, number>();
    private readonly playedAgainst = new Map<string, number>();
    private readonly lichessId: string;
    private seen = 0;

    constructor(
        lichessId: string,
        private readonly filter: GameFilter,
    ) {
        this.lichessId = lichessId.toLowerCase();
    }

    /** True once `gameLimit` games have been counted: nothing later can change the score. */
    get full(): boolean {
        return this.counted.length >= this.filter.gameLimit;
    }

    get points(): number {
        return this.counted.reduce((total, game) => total + game.points, 0);
    }

    offer(game: LichessGame): CountedGame | RejectionReason {
        this.seen += 1;

        const outcome = this.judge(game);
        if (typeof outcome === 'string') {
            this.rejected.set(outcome, (this.rejected.get(outcome) ?? 0) + 1);
            return outcome;
        }

        this.counted.push(outcome);
        this.playedAgainst.set(outcome.opponentId, (this.playedAgainst.get(outcome.opponentId) ?? 0) + 1);
        return outcome;
    }

    card(): ScoreCard {
        return {
            lichessId: this.lichessId,
            points: this.points,
            counted: [...this.counted],
            seen: this.seen,
            rejected: Object.fromEntries(this.rejected) as Partial<Record<RejectionReason, number>>,
        };
    }

    private judge(game: LichessGame): CountedGame | RejectionReason {
        // Checked first so that a full card is inert: once the limit is reached the remaining
        // games are not examined at all, which is also what lets the caller stop reading.
        if (this.full) {
            return RejectionReason.OVER_GAME_LIMIT;
        }

        if (!game.rated) {
            return RejectionReason.NOT_RATED;
        }
        if (game.variant !== 'standard') {
            return RejectionReason.WRONG_VARIANT;
        }
        if (game.perf !== this.filter.perfKey) {
            return RejectionReason.WRONG_PERF;
        }
        if (
            game.clock?.initial !== this.filter.clockInitial ||
            game.clock?.increment !== this.filter.clockIncrement
        ) {
            return RejectionReason.WRONG_CLOCK;
        }
        // The rule the whole anti-collusion story rests on: `pool` is the shared quick-pairing
        // queue, so the opponent was assigned rather than chosen. A challenge by link is
        // `friend`, and a game a friend agrees to lose is the cheapest score there is.
        if (game.source !== 'pool') {
            return RejectionReason.NOT_FROM_POOL;
        }
        if (UNPLAYED_STATUSES.has(game.status)) {
            return RejectionReason.NEVER_PLAYED;
        }

        const createdAt = Math.floor(game.createdAt / 1000);
        if (createdAt < this.filter.startsAt || createdAt >= this.filter.endsAt) {
            return RejectionReason.OUTSIDE_WINDOW;
        }

        const white = game.players.white?.user?.id?.toLowerCase();
        const black = game.players.black?.user?.id?.toLowerCase();
        const color = white === this.lichessId ? 'white' : black === this.lichessId ? 'black' : null;
        if (!color) {
            return RejectionReason.NOT_A_PLAYER;
        }

        const opponentId = color === 'white' ? black : white;
        // No account on the other side means an engine or an anonymous player, and neither
        // can be checked against the roster or counted towards the per-opponent cap.
        if (!opponentId) {
            return RejectionReason.ANONYMOUS_OPPONENT;
        }
        if (this.filter.poolLichessIds.has(opponentId)) {
            return RejectionReason.OPPONENT_IN_POOL;
        }
        const unnamed = this.filter.poolLichessIdHashes;
        if (unnamed && unnamed.size > 0 && unnamed.has(lichessIdHash(opponentId))) {
            return RejectionReason.OPPONENT_IN_POOL;
        }
        if ((this.playedAgainst.get(opponentId) ?? 0) >= MAX_GAMES_PER_OPPONENT) {
            return RejectionReason.OPPONENT_CAP;
        }

        const result: GameResult = !game.winner ? 'draw' : game.winner === color ? 'win' : 'loss';
        return {
            id: game.id,
            createdAt,
            opponentId,
            result,
            points: pointsFor(result),
        };
    }
}

/** §3.2: the doubled scale, so that a draw is an integer the contract can add up. */
export function pointsFor(result: GameResult): number {
    if (result === 'win') {
        return ScorePoints.WIN;
    }
    return result === 'draw' ? ScorePoints.DRAW : 0;
}

/**
 * The same rules over a list already in hand. Sorts before counting, so a caller holding an
 * unordered batch gets the same answer as the streaming path.
 */
export function scoreGames(input: {
    lichessId: string;
    games: readonly LichessGame[];
    filter: GameFilter;
}): ScoreCard {
    const collector = new ScoreCollector(input.lichessId, input.filter);
    for (const game of [...input.games].sort((left, right) => left.createdAt - right.createdAt)) {
        collector.offer(game);
    }
    return collector.card();
}
