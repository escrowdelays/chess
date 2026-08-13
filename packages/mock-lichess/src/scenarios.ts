import type { AccountSpec } from './build';

/**
 * Starting rosters. A scenario says who exists, not what they played: games are added while a
 * run is happening, because a game only counts inside the window of a pool that does not exist
 * yet when this server starts.
 *
 * The names are deliberately not chess-famous — a demo where the winner is called `magnus`
 * invites the one question the demo is not about.
 */
export const scenarios: Record<string, AccountSpec[]> = {
    /** Two players who pass every check, and strangers for them to be paired against. */
    demo: [
        { username: 'whitepawn', rating: 1450 },
        { username: 'blackrook', rating: 1380 },
        { username: 'outsider1', rating: 1420 },
        { username: 'outsider2', rating: 1470 },
        { username: 'outsider3', rating: 1360 },
        { username: 'outsider4', rating: 1510 },
    ],

    /** The demo roster plus one account per way of being refused entry. */
    gauntlet: [
        { username: 'whitepawn', rating: 1450 },
        { username: 'blackrook', rating: 1380 },
        { username: 'outsider1', rating: 1420 },
        { username: 'outsider2', rating: 1470 },
        { username: 'outsider3', rating: 1360 },
        { username: 'outsider4', rating: 1510 },
        // Rating Lichess does not trust yet: four games and any bracket you like.
        { username: 'freshface', rating: 1400, games: 6, prov: true },
        // Held 1600 within the window and enters at 1150: the case the anchor exists for.
        { username: 'sandbagger', rating: 1150, peakRating: 1600 },
        // No games in the category at all, which is not the same as a low rating.
        { username: 'newcomer', games: 0 },
        { username: 'closedaccount', rating: 1400, disabled: true },
        { username: 'flagged', rating: 1400, tosViolation: true },
        // Outside any sane corridor, from both ends.
        { username: 'grandmasterish', rating: 2400 },
        { username: 'beginner', rating: 800 },
    ],

    /** Nobody at all: for a run that builds its own world over the control API. */
    empty: [],
};

export const DEFAULT_SCENARIO = 'gauntlet';
