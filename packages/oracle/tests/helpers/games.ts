import type { LichessGame } from '../../src/lichess/types';

/**
 * A rated blitz 5+3 game from the shared pairing queue: the one shape that counts under §3.1.
 *
 * Every test about a game that must *not* count overrides exactly the field that disqualifies
 * it, so the diff from this object is what the test is about. The field names and the units
 * are the API's, milliseconds and all, because a fixture is only worth anything if it is
 * indistinguishable from a real response.
 */
export function poolGame(
    input: {
        id?: string;
        white: string;
        black: string;
        /** Unix seconds; the fixture converts it the way the export reports it. */
        at: number;
        winner?: 'white' | 'black';
    },
    overrides: Partial<Omit<LichessGame, 'createdAt'>> = {},
): LichessGame {
    return {
        id: input.id ?? `game-${input.at}`,
        rated: true,
        variant: 'standard',
        speed: 'blitz',
        perf: 'blitz',
        createdAt: input.at * 1000,
        lastMoveAt: (input.at + 240) * 1000,
        status: input.winner ? 'resign' : 'draw',
        source: 'pool',
        players: {
            white: { user: { id: input.white, name: input.white }, rating: 1500 },
            black: { user: { id: input.black, name: input.black }, rating: 1520 },
        },
        ...(input.winner ? { winner: input.winner } : {}),
        clock: { initial: 300, increment: 3, totalTime: 480 },
        ...overrides,
    };
}

/** The body Lichess sends for a game export: one JSON object per line. */
export function ndjsonOf(games: LichessGame[]): string {
    return games.map((game) => JSON.stringify(game)).join('\n');
}
