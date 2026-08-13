/**
 * The shapes this server answers with are the oracle's own view of Lichess.
 *
 * Imported rather than restated on purpose: a mock is worth something only for as long as it
 * is indistinguishable from the real response, and the cheapest way for it to stop being
 * indistinguishable is for a field to be added on one side of the project and not the other.
 * These are types only — nothing of the oracle runs here, and this package is never imported
 * back the other way.
 */
export type {
    LichessGame,
    LichessPerf,
    LichessRatingHistory,
    LichessRatingHistoryEntry,
    LichessUser,
} from '../../oracle/src/lichess/types';

/**
 * The three categories a pool can be played in, in both spellings Lichess uses: lowercase in
 * `user.perfs` and in a game's `perf`, capitalised in rating history. The authoritative
 * mapping, including the on-chain code of each, is `oracle/src/lichess/perf-type.ts`; this is
 * the half of it that does not need the chain.
 */
export const HISTORY_NAMES = {
    bullet: 'Bullet',
    blitz: 'Blitz',
    rapid: 'Rapid',
} as const;

export type PerfKey = keyof typeof HISTORY_NAMES;

export const PERF_KEYS = Object.keys(HISTORY_NAMES) as PerfKey[];
