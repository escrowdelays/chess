import { MAX_GAMES_PER_OPPONENT, RejectionReason, scoreGames, type GameFilter } from '../src/scoring/rules';
import { poolGame } from './helpers/games';

/**
 * §3.1 and §3.2 against stored games.
 *
 * Every rule here is the answer to an attack in §7, so a rule that quietly stops working is a
 * pool that quietly pays a cheater. The fixtures are literal API shapes and the clock never
 * moves, which is what keeps a test about the collusion filter from failing because Lichess
 * had a slow morning.
 */

const START = 1_800_000_000;
const HOUR = 3_600;

/** Blitz 5+3, a fortnight long, twenty games, two other people in the pool. */
const filter = (overrides: Partial<GameFilter> = {}): GameFilter => ({
    perfKey: 'blitz',
    clockInitial: 300,
    clockIncrement: 3,
    startsAt: START,
    endsAt: START + 14 * 24 * HOUR,
    gameLimit: 20,
    poolLichessIds: new Set(['alice', 'bob', 'carol']),
    ...overrides,
});

const score = (games: ReturnType<typeof poolGame>[], overrides: Partial<GameFilter> = {}) =>
    scoreGames({ lichessId: 'alice', games, filter: filter(overrides) });

describe('which games count', () => {
    it('counts a rated pool game at the pool\'s own time control', () => {
        const card = score([poolGame({ white: 'alice', black: 'dave', at: START + HOUR, winner: 'white' })]);

        expect(card.points).toBe(2);
        expect(card.counted).toHaveLength(1);
        expect(card.counted[0]).toMatchObject({ opponentId: 'dave', result: 'win' });
    });

    it('ignores a game arranged by link rather than found in the queue', () => {
        const card = score([
            poolGame({ white: 'alice', black: 'dave', at: START + HOUR, winner: 'white' }, { source: 'friend' }),
        ]);

        expect(card.points).toBe(0);
        expect(card.rejected).toEqual({ [RejectionReason.NOT_FROM_POOL]: 1 });
    });

    it('ignores a casual game', () => {
        const card = score([
            poolGame({ white: 'alice', black: 'dave', at: START + HOUR, winner: 'white' }, { rated: false }),
        ]);

        expect(card.points).toBe(0);
        expect(card.rejected).toEqual({ [RejectionReason.NOT_RATED]: 1 });
    });

    it('ignores another time control, even in the right category', () => {
        const card = score([
            poolGame(
                { white: 'alice', black: 'dave', at: START + HOUR, winner: 'white' },
                { clock: { initial: 180, increment: 2 } },
            ),
        ]);

        expect(card.points).toBe(0);
        expect(card.rejected).toEqual({ [RejectionReason.WRONG_CLOCK]: 1 });
    });

    it('ignores another category and another variant', () => {
        const card = score([
            poolGame({ white: 'alice', black: 'dave', at: START + HOUR, winner: 'white' }, { perf: 'rapid' }),
            poolGame(
                { id: 'g2', white: 'alice', black: 'erin', at: START + 2 * HOUR, winner: 'white' },
                { variant: 'chess960' },
            ),
        ]);

        expect(card.points).toBe(0);
        expect(card.rejected).toEqual({ [RejectionReason.WRONG_PERF]: 1, [RejectionReason.WRONG_VARIANT]: 1 });
    });

    it('ignores a game played outside the tournament window', () => {
        const card = score([
            poolGame({ id: 'early', white: 'alice', black: 'dave', at: START - 1, winner: 'white' }),
            poolGame({
                id: 'late',
                white: 'alice',
                black: 'erin',
                at: START + 14 * 24 * HOUR,
                winner: 'white',
            }),
        ]);

        expect(card.points).toBe(0);
        expect(card.rejected).toEqual({ [RejectionReason.OUTSIDE_WINDOW]: 2 });
    });

    it('takes a game created in the last second of the window', () => {
        const endsAt = START + 14 * 24 * HOUR;
        const card = score([poolGame({ white: 'alice', black: 'dave', at: endsAt - 1, winner: 'white' })]);

        expect(card.points).toBe(2);
    });

    it('ignores a game against another member of the same pool', () => {
        const card = score([poolGame({ white: 'alice', black: 'bob', at: START + HOUR, winner: 'white' })]);

        expect(card.points).toBe(0);
        expect(card.rejected).toEqual({ [RejectionReason.OPPONENT_IN_POOL]: 1 });
    });

    it('stops at two games against the same opponent', () => {
        const games = [1, 2, 3, 4].map((n) =>
            poolGame({ id: `g${n}`, white: 'alice', black: 'dave', at: START + n * HOUR, winner: 'white' }),
        );

        const card = score(games);

        expect(card.counted.map((game) => game.id)).toEqual(['g1', 'g2']);
        expect(card.points).toBe(2 * MAX_GAMES_PER_OPPONENT);
        expect(card.rejected).toEqual({ [RejectionReason.OPPONENT_CAP]: 2 });
    });

    it('ignores a pairing that never became a game', () => {
        const card = score([
            poolGame({ white: 'alice', black: 'dave', at: START + HOUR }, { status: 'aborted' }),
        ]);

        expect(card.points).toBe(0);
        expect(card.rejected).toEqual({ [RejectionReason.NEVER_PLAYED]: 1 });
    });

    it('ignores a game the player is not in', () => {
        const card = score([poolGame({ white: 'dave', black: 'erin', at: START + HOUR, winner: 'white' })]);

        expect(card.rejected).toEqual({ [RejectionReason.NOT_A_PLAYER]: 1 });
    });

    it('ignores a game against an account Lichess does not name', () => {
        const card = score([
            poolGame(
                { white: 'alice', black: 'dave', at: START + HOUR, winner: 'white' },
                { players: { white: { user: { id: 'alice' } }, black: { aiLevel: 5 } } },
            ),
        ]);

        expect(card.rejected).toEqual({ [RejectionReason.ANONYMOUS_OPPONENT]: 1 });
    });
});

describe('the doubled scale', () => {
    it('pays two for a win, one for a draw and nothing for a loss, from either colour', () => {
        const card = score([
            poolGame({ id: 'win-white', white: 'alice', black: 'dave', at: START + 1 * HOUR, winner: 'white' }),
            poolGame({ id: 'win-black', white: 'erin', black: 'alice', at: START + 2 * HOUR, winner: 'black' }),
            poolGame({ id: 'draw', white: 'alice', black: 'frank', at: START + 3 * HOUR }),
            poolGame({ id: 'loss', white: 'alice', black: 'grace', at: START + 4 * HOUR, winner: 'black' }),
        ]);

        expect(card.counted.map((game) => game.result)).toEqual(['win', 'win', 'draw', 'loss']);
        expect(card.points).toBe(2 + 2 + 1 + 0);
    });
});

describe('the game limit', () => {
    it('takes the first fifty qualifying games out of two hundred played', () => {
        // Alternating opponents so the two-per-opponent cap never bites, and one loss in every
        // third game so that a wrong cut-off shows up as a wrong score and not just a count.
        const games = Array.from({ length: 200 }, (_, index) =>
            poolGame({
                id: `g${String(index).padStart(3, '0')}`,
                white: 'alice',
                black: `rival${Math.floor(index / 2)}`,
                at: START + (index + 1) * 60,
                winner: index % 3 === 0 ? 'black' : 'white',
            }),
        );

        const card = score(games, { gameLimit: 50 });

        expect(card.counted).toHaveLength(50);
        expect(card.counted[0].id).toBe('g000');
        expect(card.counted[49].id).toBe('g049');
        expect(card.rejected).toEqual({ [RejectionReason.OVER_GAME_LIMIT]: 150 });
        // 50 games, every third one lost: 17 losses, 33 wins.
        expect(card.points).toBe(33 * 2);
    });

    it('counts what there is when the player played less than the limit', () => {
        const card = score(
            [poolGame({ white: 'alice', black: 'dave', at: START + HOUR, winner: 'white' })],
            { gameLimit: 50 },
        );

        expect(card.counted).toHaveLength(1);
        expect(card.points).toBe(2);
    });

    it('scores nothing for a player who never showed up', () => {
        const card = score([]);

        expect(card).toMatchObject({ points: 0, seen: 0, counted: [] });
    });

    it('picks the earliest games regardless of the order they arrive in', () => {
        const games = [3, 1, 2].map((n) =>
            poolGame({ id: `g${n}`, white: 'alice', black: `rival${n}`, at: START + n * HOUR, winner: 'white' }),
        );

        const card = score(games, { gameLimit: 2 });

        expect(card.counted.map((game) => game.id)).toEqual(['g1', 'g2']);
    });
});
