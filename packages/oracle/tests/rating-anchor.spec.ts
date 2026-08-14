import { computeReferenceRating, DAY_SECONDS, extractRatingPoints, WEEK_SECONDS } from '../src/rating/anchor';
import { historyEntry } from './helpers/lichess';

/** A fixed instant, so "90 days ago" means the same thing on every run. */
const NOW = Math.floor(Date.UTC(2026, 4, 20) / 1000);
const daysAgo = (days: number) => NOW - days * DAY_SECONDS;

const blitzHistory = (points: [number, number][]) => [historyEntry('Blitz', points)];
const referenceOf = (points: [number, number][], now = NOW) =>
    computeReferenceRating(extractRatingPoints(blitzHistory(points), 'Blitz'), now).referenceRating;

describe('extracting rating points', () => {
    it('reads the requested category and nothing else', () => {
        const history = [
            historyEntry('Bullet', [[daysAgo(3), 2000]]),
            historyEntry('Blitz', [[daysAgo(3), 1500]]),
        ];

        expect(extractRatingPoints(history, 'Blitz')).toEqual([
            { at: Math.floor(Date.UTC(2026, 4, 17) / 1000), rating: 1500 },
        ]);
    });

    it('treats the month in the API tuple as zero-based', () => {
        // [2012, 0, 9, 1264] is 9 January 2012, not 9 February.
        const history = [{ name: 'Blitz', points: [[2012, 0, 9, 1264] as [number, number, number, number]] }];

        expect(extractRatingPoints(history, 'Blitz')[0].at).toBe(Math.floor(Date.UTC(2012, 0, 9) / 1000));
    });

    it('returns nothing for a category the account has never played', () => {
        expect(extractRatingPoints([historyEntry('Bullet', [[daysAgo(3), 2000]])], 'Blitz')).toEqual([]);
    });

    it('sorts oldest first even if the API does not', () => {
        const points = extractRatingPoints(
            blitzHistory([
                [daysAgo(3), 1500],
                [daysAgo(40), 1400],
            ]),
            'Blitz',
        );

        expect(points.map((point) => point.rating)).toEqual([1400, 1500]);
    });
});

describe('the 90-day reference rating', () => {
    it('is the rating itself when it never moved', () => {
        expect(referenceOf([[daysAgo(80), 1600]])).toBe(1600);
    });

    it('has nothing to anchor to when the account has no history', () => {
        expect(referenceOf([])).toBeNull();
    });

    it('ignores a single bad day inside a week, because it takes the median', () => {
        // Four days at 1600 and one disastrous evening at 1200: the week is a 1600 week.
        const week: [number, number][] = [
            [daysAgo(20), 1600],
            [daysAgo(19), 1600],
            [daysAgo(18), 1200],
            [daysAgo(17), 1600],
            [daysAgo(16), 1600],
        ];

        expect(referenceOf(week)).toBe(1600);
    });

    it('remembers the best week rather than the latest one', () => {
        expect(
            referenceOf([
                [daysAgo(80), 1500],
                [daysAgo(45), 1800],
                [daysAgo(2), 1500],
            ]),
        ).toBe(1800);
    });

    it('catches the sandbagger: a rating dumped last week does not erase the weeks before it', () => {
        const points: [number, number][] = [];
        for (let day = 89; day >= 8; day--) {
            points.push([daysAgo(day), 1800]);
        }
        points.push([daysAgo(2), 1400]);

        expect(referenceOf(points)).toBe(1800);
    });

    it('carries the median of the last week played, not the last point of it', () => {
        // 1195 and 1357 in one week, then silence. The median of that week is 1276, and the
        // anchor is a maximum over the weeks, so carrying the raw 1357 into every quiet week
        // afterwards would make 1357 the anchor — the one-day spike the median exists to absorb,
        // let through because it happened to be the last game before a break.
        expect(
            referenceOf([
                [daysAgo(60), 1195],
                [daysAgo(59), 1357],
            ]),
        ).toBe(1276);
    });

    it('takes that median from before the window when the window opens on empty weeks', () => {
        // Same spike, but the week holding it is outside the 90 days: there is no week inside
        // the window to carry from, so the grid continues backwards to find one. The whole
        // window then carries this single number, which makes it the case that matters most.
        expect(
            referenceOf([
                [daysAgo(118), 1195],
                [daysAgo(117), 1357],
            ]),
        ).toBe(1276);
    });

    it('carries the last known rating into weeks with no games, which is what sitting still looks like', () => {
        // Tanked six months ago, quiet ever since: the window holds no points at all, but the
        // player was rated 1500 for every week of it.
        expect(referenceOf([[daysAgo(200), 1500]])).toBe(1500);
    });

    it('averages the two middle values down on an even week, so the anchor stays an integer', () => {
        const { weeks } = computeReferenceRating(
            extractRatingPoints(
                blitzHistory([
                    [daysAgo(20), 1500],
                    [daysAgo(19), 1503],
                ]),
                'Blitz',
            ),
            NOW,
        );

        const twoSampleWeek = weeks.find((week) => week.samples === 2);
        expect(twoSampleWeek?.median).toBe(1501);
    });

    it('looks exactly thirteen weeks back and no further', () => {
        const inside = referenceOf([
            [daysAgo(90), 2000],
            [daysAgo(3), 1500],
        ]);
        const outside = referenceOf([
            [daysAgo(200), 900],
            [daysAgo(3), 1500],
        ]);

        // 90 days ago falls inside the thirteenth week, 200 days ago does not — but it is
        // still carried forward, which is why the outside case reports the carried 900 rather
        // than ignoring the point altogether.
        expect(inside).toBe(2000);
        expect(outside).toBe(1500);
    });

    it('reports one median per week, oldest first', () => {
        const { weeks } = computeReferenceRating(
            extractRatingPoints(
                blitzHistory([
                    [daysAgo(100), 1600],
                    [daysAgo(10), 1700],
                ]),
                'Blitz',
            ),
            NOW,
        );

        expect(weeks).toHaveLength(13);
        expect(weeks[0].to - weeks[0].from).toBe(WEEK_SECONDS);
        expect(weeks[12].to).toBe(NOW);
        // One week saw an actual game; the other twelve are the carried-forward rating.
        expect(weeks.filter((week) => week.samples > 0)).toHaveLength(1);
    });

    it('reports no weeks at all when there is nothing to carry', () => {
        expect(computeReferenceRating([], NOW)).toEqual({ referenceRating: null, weeks: [] });
    });
});
