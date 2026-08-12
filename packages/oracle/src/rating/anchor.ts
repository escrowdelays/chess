import type { LichessRatingHistory, RatingPoint } from '../lichess/types';

/**
 * The rating anchor from §3.3 of the spec: the highest weekly median rating of the last
 * 90 days.
 *
 * The attack it exists for is sandbagging — lose 300 points on purpose, enter a pool for weak
 * players, then collect easy wins at your real strength. A plain "rating 90 days ago" check
 * would be trivially dodged by picking the right day to tank, and a plain maximum would fire
 * on a single unlucky evening. A median per week ignores one-day excursions; a maximum over
 * the weeks remembers the strongest form the player has actually held.
 */

export const DAY_SECONDS = 86_400;
export const WEEK_SECONDS = 7 * DAY_SECONDS;

export type AnchorOptions = {
    /**
     * Rounded up to whole weeks, so the 90-day window of the spec is measured as 13 weeks.
     * Truncating the oldest week instead would make the anchor depend on which weekday the
     * check happens to run on.
     */
    windowDays: number;
    weekDays: number;
};

export const defaultAnchorOptions: AnchorOptions = { windowDays: 90, weekDays: 7 };

export type WeeklyMedian = {
    /** Unix seconds, inclusive. */
    from: number;
    /** Unix seconds, exclusive. */
    to: number;
    median: number;
    /** How many rating points fell inside the week; 0 means the value was carried forward. */
    samples: number;
};

export type AnchorResult = {
    /** null when the account has no rating history at all — nothing to anchor against. */
    referenceRating: number | null;
    /** Oldest week first. Empty when there is no history. */
    weeks: WeeklyMedian[];
};

/** Flattens `[year, monthIndex, day, rating]` tuples, oldest first. Month is 0-based upstream. */
export function extractRatingPoints(history: LichessRatingHistory, historyName: string): RatingPoint[] {
    const entry = history.find((candidate) => candidate.name === historyName);
    if (!entry) {
        return [];
    }

    return entry.points
        .map(([year, monthIndex, day, rating]) => ({
            at: Math.floor(Date.UTC(year, monthIndex, day) / 1000),
            rating,
        }))
        .sort((left, right) => left.at - right.at);
}

function medianOf(values: number[]): number {
    const sorted = [...values].sort((left, right) => left - right);
    const middle = Math.floor(sorted.length / 2);
    if (sorted.length % 2 === 1) {
        return sorted[middle];
    }
    // Ratings are integers and so is the anchor; averaging down keeps the check reproducible
    // instead of depending on how the caller rounds.
    return Math.floor((sorted[middle - 1] + sorted[middle]) / 2);
}

/**
 * Rating history only contains days on which the rating moved, so a week without points is
 * not a week without a rating: it is a week the player held the last known value. Those weeks
 * are filled by carrying that value forward, which is exactly the case sandbagging produces —
 * tank early, then sit still until the pool opens.
 */
export function computeReferenceRating(
    points: RatingPoint[],
    now: number,
    options: AnchorOptions = defaultAnchorOptions,
): AnchorResult {
    if (points.length === 0) {
        return { referenceRating: null, weeks: [] };
    }

    const weekSeconds = options.weekDays * DAY_SECONDS;
    const weekCount = Math.ceil(options.windowDays / options.weekDays);
    const weeks: WeeklyMedian[] = [];

    for (let index = weekCount - 1; index >= 0; index--) {
        const to = now - index * weekSeconds;
        const from = to - weekSeconds;

        const inWeek = points.filter((point) => point.at >= from && point.at < to).map((point) => point.rating);
        if (inWeek.length > 0) {
            weeks.push({ from, to, median: medianOf(inWeek), samples: inWeek.length });
            continue;
        }

        const carried = lastRatingBefore(points, from);
        if (carried !== null) {
            weeks.push({ from, to, median: carried, samples: 0 });
        }
    }

    if (weeks.length === 0) {
        return { referenceRating: null, weeks };
    }
    return { referenceRating: Math.max(...weeks.map((week) => week.median)), weeks };
}

function lastRatingBefore(points: RatingPoint[], at: number): number | null {
    let rating: number | null = null;
    for (const point of points) {
        if (point.at >= at) {
            break;
        }
        rating = point.rating;
    }
    return rating;
}
