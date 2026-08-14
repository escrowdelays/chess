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
 * Rating history only contains days on which the rating moved, so a week without points is not
 * a week without a rating: it is a week the player held what they already had. Those weeks are
 * filled from the last week that did have points, which is exactly the case sandbagging
 * produces — tank early, then sit still until the pool opens.
 *
 * What gets carried is that week's **median**, not its last point. The raw point would hand the
 * anchor a number the median exists to absorb: a spike that happens to be the last game before a
 * break walks straight into a maximum over the weeks, and 1195 followed by 1357 in one week
 * would anchor at 1357 instead of at 1276.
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

    // Empty weeks at the start of the window have no week inside the window to carry from, so
    // the same grid is continued backwards past its edge: `points` is the whole history, not the
    // window, and a spike in the last week before the window is the very same problem.
    let carried = medianOfLastWeekBefore(points, now - weekCount * weekSeconds, now, weekSeconds);

    for (let index = weekCount - 1; index >= 0; index--) {
        const to = now - index * weekSeconds;
        const from = to - weekSeconds;

        const inWeek = points.filter((point) => point.at >= from && point.at < to).map((point) => point.rating);
        if (inWeek.length > 0) {
            carried = medianOf(inWeek);
            weeks.push({ from, to, median: carried, samples: inWeek.length });
            continue;
        }

        if (carried !== null) {
            weeks.push({ from, to, median: carried, samples: 0 });
        }
    }

    if (weeks.length === 0) {
        return { referenceRating: null, weeks };
    }
    return { referenceRating: Math.max(...weeks.map((week) => week.median)), weeks };
}

/**
 * The median of the last week holding points before `boundary`, on the weekly grid that ends at
 * `gridEnd` — the same grid the window is cut into, continued backwards. Null when the history
 * begins after the boundary, which is the only case with nothing to seed the window with.
 */
function medianOfLastWeekBefore(
    points: RatingPoint[],
    boundary: number,
    gridEnd: number,
    weekSeconds: number,
): number | null {
    let last: RatingPoint | null = null;
    for (const point of points) {
        if (point.at >= boundary) {
            break;
        }
        last = point;
    }
    if (last === null) {
        return null;
    }

    // Weeks are half-open `[from, to)`, so a point sitting exactly on a boundary belongs to the
    // week that starts there — hence `ceil` and not `floor`.
    const to = gridEnd - (Math.ceil((gridEnd - last.at) / weekSeconds) - 1) * weekSeconds;
    const from = to - weekSeconds;
    return medianOf(points.filter((point) => point.at >= from && point.at < to).map((point) => point.rating));
}
