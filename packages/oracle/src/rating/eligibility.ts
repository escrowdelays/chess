import { ErrorCode } from '../errors';
import { perfDescriptorOf } from '../lichess/perf-type';
import type { LichessRatingHistory, LichessUser } from '../lichess/types';
import { AnchorOptions, computeReferenceRating, defaultAnchorOptions, extractRatingPoints, WeeklyMedian } from './anchor';

/** The rating half of a pool's GameRules, as read from the pool contract. */
export type RatingRules = {
    perfType: number;
    minRating: number;
    maxRating: number;
    maxRatingDrop: number;
};

export type RatingSnapshot = {
    lichessId: string;
    username: string;
    perf: string;
    currentRating: number;
    gamesPlayed: number;
    /** null when the account has no rating history in the category yet. */
    referenceRating: number | null;
    weeks: WeeklyMedian[];
};

export type EligibilityVerdict =
    | { eligible: true; snapshot: RatingSnapshot }
    | { eligible: false; code: ErrorCode; message: string; snapshot: RatingSnapshot | null };

/**
 * The whole rating gate of the protocol, in one pure function.
 *
 * It is pure on purpose: this is the only check standing between a sandbagger and a pool of
 * weaker players — the contract verifies the oracle's signature, not the rating behind it — so
 * it has to be testable against stored API responses rather than against the live site.
 *
 * Order of the checks is the order of severity, so the reason a player is told is the most
 * fundamental one: a closed account is not "below the rating floor", it is closed.
 */
export function checkEligibility(input: {
    user: LichessUser;
    history: LichessRatingHistory;
    rules: RatingRules;
    now: number;
    anchorOptions?: AnchorOptions;
}): EligibilityVerdict {
    const { user, history, rules, now } = input;
    const descriptor = perfDescriptorOf(rules.perfType);

    if (user.disabled) {
        return {
            eligible: false,
            code: ErrorCode.ACCOUNT_CLOSED,
            message: `Lichess account ${user.username} is closed`,
            snapshot: null,
        };
    }
    // Already flagged before the pool even starts. The pool would only disqualify this player
    // in quarantine anyway, so there is no reason to take their buy-in first.
    if (user.tosViolation) {
        return {
            eligible: false,
            code: ErrorCode.TOS_VIOLATION,
            message: `Lichess marked account ${user.username} for a terms of service violation`,
            snapshot: null,
        };
    }

    const perf = user.perfs?.[descriptor.apiKey];
    if (!perf || perf.games === 0) {
        return {
            eligible: false,
            code: ErrorCode.NO_RATING_FOR_PERF,
            message: `Account ${user.username} has no ${descriptor.apiKey} rating`,
            snapshot: null,
        };
    }

    const anchor = computeReferenceRating(
        extractRatingPoints(history, descriptor.historyName),
        now,
        input.anchorOptions ?? defaultAnchorOptions,
    );

    const snapshot: RatingSnapshot = {
        lichessId: user.id,
        username: user.username,
        perf: descriptor.apiKey,
        currentRating: perf.rating,
        gamesPlayed: perf.games,
        referenceRating: anchor.referenceRating,
        weeks: anchor.weeks,
    };

    // A provisional rating is a number Lichess itself does not trust yet, and it is the
    // cheapest way to arrive at an arbitrary rating: open an account, lose four games, pick
    // your bracket.
    if (perf.prov) {
        return {
            eligible: false,
            code: ErrorCode.PROVISIONAL_RATING,
            message: `The ${descriptor.apiKey} rating of ${user.username} is still provisional`,
            snapshot,
        };
    }
    if (perf.rating < rules.minRating) {
        return {
            eligible: false,
            code: ErrorCode.RATING_BELOW_MIN,
            message: `Rating ${perf.rating} is below the pool's floor of ${rules.minRating}`,
            snapshot,
        };
    }
    if (perf.rating > rules.maxRating) {
        return {
            eligible: false,
            code: ErrorCode.RATING_ABOVE_MAX,
            message: `Rating ${perf.rating} is above the pool's ceiling of ${rules.maxRating}`,
            snapshot,
        };
    }

    // No history means nothing to anchor to. That is not a pass granted to a suspicious
    // account: the corridor and the provisional check above already ran, and an account with
    // an established rating always has history.
    if (anchor.referenceRating !== null && perf.rating < anchor.referenceRating - rules.maxRatingDrop) {
        return {
            eligible: false,
            code: ErrorCode.RATING_DROP_TOO_LARGE,
            message:
                `Rating ${perf.rating} is more than ${rules.maxRatingDrop} below the 90-day ` +
                `reference rating of ${anchor.referenceRating}`,
            snapshot,
        };
    }

    return { eligible: true, snapshot };
}
