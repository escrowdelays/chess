import { ErrorCode } from '../src/errors';
import { checkEligibility, RatingRules } from '../src/rating/eligibility';
import { DAY_SECONDS } from '../src/rating/anchor';
import type { LichessRatingHistory, LichessUser } from '../src/lichess/types';
import { blitzUser, historyEntry } from './helpers/lichess';

const NOW = Math.floor(Date.UTC(2026, 4, 20) / 1000);
const daysAgo = (days: number) => NOW - days * DAY_SECONDS;

const blitzRules: RatingRules = { perfType: 2, minRating: 1200, maxRating: 1800, maxRatingDrop: 100 };

const verdictFor = (user: LichessUser, history: LichessRatingHistory = [], rules: RatingRules = blitzRules) =>
    checkEligibility({ user, history, rules, now: NOW });

const steadyAt = (rating: number) => [historyEntry('Blitz', [[daysAgo(80), rating]])];

describe('who may enter a pool', () => {
    it('admits a rated player inside the corridor whose rating has not collapsed', () => {
        const verdict = verdictFor(blitzUser({ id: 'alice', rating: 1500 }), steadyAt(1520));

        expect(verdict.eligible).toBe(true);
        expect(verdict.snapshot).toMatchObject({
            lichessId: 'alice',
            perf: 'blitz',
            currentRating: 1500,
            referenceRating: 1520,
        });
    });

    it('turns away a closed account', () => {
        const verdict = verdictFor(blitzUser({ id: 'alice', disabled: true }));

        expect(verdict).toMatchObject({ eligible: false, code: ErrorCode.ACCOUNT_CLOSED });
    });

    it('turns away an account Lichess has already flagged, before it pays anything in', () => {
        // The pool would only disqualify this player during quarantine, and their buy-in would
        // then stay in the pot. Refusing at the door is the same outcome without the theatre.
        const verdict = verdictFor(blitzUser({ id: 'cheater', tosViolation: true }));

        expect(verdict).toMatchObject({ eligible: false, code: ErrorCode.TOS_VIOLATION });
    });

    it('turns away an account with no rating in the pool category', () => {
        const rapidOnly: LichessUser = {
            id: 'alice',
            username: 'alice',
            perfs: { rapid: { games: 300, rating: 1500, rd: 45, prog: 0 } },
        };

        expect(verdictFor(rapidOnly)).toMatchObject({ eligible: false, code: ErrorCode.NO_RATING_FOR_PERF });
    });

    it('turns away a provisional rating: four losses is not a rating, it is a choice of bracket', () => {
        const fresh: LichessUser = {
            id: 'fresh',
            username: 'fresh',
            perfs: { blitz: { games: 4, rating: 1350, rd: 250, prog: 0, prov: true } },
        };

        expect(verdictFor(fresh)).toMatchObject({ eligible: false, code: ErrorCode.PROVISIONAL_RATING });
    });

    it('enforces both ends of the corridor', () => {
        expect(verdictFor(blitzUser({ id: 'weak', rating: 1100 }), steadyAt(1100))).toMatchObject({
            eligible: false,
            code: ErrorCode.RATING_BELOW_MIN,
        });
        expect(verdictFor(blitzUser({ id: 'strong', rating: 1900 }), steadyAt(1900))).toMatchObject({
            eligible: false,
            code: ErrorCode.RATING_ABOVE_MAX,
        });
    });

    it('turns away the sandbagger: inside the corridor now, 300 points above it all quarter', () => {
        const history = [
            historyEntry('Blitz', [
                [daysAgo(80), 1780],
                [daysAgo(30), 1780],
                [daysAgo(2), 1450],
            ]),
        ];

        const verdict = verdictFor(blitzUser({ id: 'sandbagger', rating: 1450 }), history);

        expect(verdict).toMatchObject({ eligible: false, code: ErrorCode.RATING_DROP_TOO_LARGE });
        expect(verdict.snapshot).toMatchObject({ currentRating: 1450, referenceRating: 1780 });
    });

    it('allows a drop of exactly maxRatingDrop, and refuses one point more', () => {
        expect(verdictFor(blitzUser({ id: 'alice', rating: 1500 }), steadyAt(1600)).eligible).toBe(true);
        expect(verdictFor(blitzUser({ id: 'alice', rating: 1499 }), steadyAt(1600)).eligible).toBe(false);
    });

    it('lets an account with no history through: the corridor and the provisional check already ran', () => {
        expect(verdictFor(blitzUser({ id: 'alice', rating: 1500 }), []).eligible).toBe(true);
    });

    it('reads the category the pool asks for, not the one the player is best at', () => {
        const user: LichessUser = {
            id: 'alice',
            username: 'alice',
            perfs: {
                blitz: { games: 500, rating: 1500, rd: 45, prog: 0 },
                rapid: { games: 500, rating: 1900, rd: 45, prog: 0 },
            },
        };
        const history = [historyEntry('Blitz', [[daysAgo(30), 1500]]), historyEntry('Rapid', [[daysAgo(30), 1900]])];

        const asRapid = checkEligibility({ user, history, rules: { ...blitzRules, perfType: 3 }, now: NOW });

        expect(verdictFor(user, history).eligible).toBe(true);
        expect(asRapid).toMatchObject({ eligible: false, code: ErrorCode.RATING_ABOVE_MAX });
    });
});
