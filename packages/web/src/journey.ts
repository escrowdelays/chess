import type { Address } from '@ton/core';

import { PoolState } from './chain/contracts';
import { seatOf } from './chain/pool';
import type { PoolView, Seat } from './chain/pool';
import { claimableFor } from './chain/settlement';
import type { Eligibility } from './oracle/api';
import type { LiveTable } from './oracle/view';

/**
 * The path a player walks through one pool, as six lines and a set of clocks.
 *
 * Everything a participant has to do is spread across three sources that do not know about each
 * other: the wallet is in the browser, the Lichess account and the rating check are the oracle's,
 * and the seat, the score and the money are the contract's. Each of the three already has a place
 * on the pool page, which is exactly the problem this module exists to fix — a newcomer reading
 * that page can see every fact about the pool and still not know what they personally should do
 * next.
 *
 * Two rules shape it.
 *
 * The first: **this adds no requests.** Every line is derived from answers the page already has —
 * the pool it polls, the eligibility verdict the join panel asks for, and the provisional table
 * from group E. A checklist that fetched its own copy of anything would be a second opinion about
 * the same question, and two opinions next to each other are read as a bug even when they agree.
 *
 * The second: **a share shown here is the share shown in the table**, because it is the same
 * number — the row this module reads out of `LiveTable` rather than a second division of the pot.
 * The arithmetic lives in `chain/settlement.ts` and is transcribed from the contract; running it
 * twice from two callers is how two screens end up disagreeing about what somebody is owed.
 */

export type StepName = 'wallet' | 'account' | 'rating' | 'seat' | 'games' | 'payout';

export type StepStatus =
    /** Behind you. */
    | 'done'
    /** Your move, and the only line worth reading. */
    | 'now'
    /** Nothing for you to do: a clock or somebody else moves this one. */
    | 'waiting'
    /** It will not happen, and pressing nothing here changes that. */
    | 'blocked'
    /** Nobody can say — the only source for this line did not answer. */
    | 'unknown';

/**
 * Why a line reads the way it does.
 *
 * Our own codes are listed; an eligibility refusal is passed through under the oracle's own code
 * instead, so the wording stays in one place and a code this app has never heard of still arrives
 * on screen with the oracle's sentence beside it.
 */
export type StepReason =
    | 'NOT_CONNECTED'
    /** Connected, but this session was restored rather than signed, so nothing can be bound. */
    | 'NOT_SIGNED'
    /** Blocked by a line above it, which is the one carrying the explanation. */
    | 'EARLIER_STEP'
    /** The oracle refused earlier in its own order and never got as far as this question. */
    | 'NOT_CHECKED'
    /** The oracle is the only source for this line, and it is not answering. */
    | 'ORACLE_SILENT'
    /** A seat is the proof: the contract only took the buy-in with a permit the oracle signed. */
    | 'SEAT_PROVES_IT'
    | 'NOT_STARTED'
    | 'PLAYING'
    | 'COUNTING'
    | 'LOCKED'
    | 'CANCELLED'
    | 'CLAIMABLE'
    | 'CLAIMED'
    | 'DISQUALIFIED'
    /** Scored nothing while others did, so the buy-in has already been divided among them. */
    | 'NO_POINTS'
    | (string & {});

/** Whatever the line has to print. Filled in only where it is known, never guessed. */
export type StepFacts = {
    username?: string;
    rating?: number;
    /** The 90-day anchor the drop is measured from; null when the account has no history. */
    anchor?: number | null;
    /** A buy-in, or money waiting to be claimed. */
    amount?: bigint;
    countedGames?: number;
    gamesSeen?: number;
    gameLimit?: number;
    /** The oracle's own sentence, for a refusal this app has no wording of its own for. */
    message?: string;
};

export type JourneyStep = {
    name: StepName;
    status: StepStatus;
    reason: StepReason | null;
    facts: StepFacts;
};

export type JourneyInput = {
    pool: PoolView;
    /** The connected wallet, or null when there is none. */
    you: Address | null;
    /** Whether this wallet signed a `ton_proof` in this session; binding an account needs one. */
    signed: boolean;
    /** `/eligibility` for this wallet, when the page had a reason to ask for it. */
    verdict: Eligibility | null;
    /** The code of a failed eligibility request: "no" and "no answer" are different lines. */
    verdictError: string | null;
    /** The table the page is already showing, so a share here cannot differ from one there. */
    table: LiveTable;
};

export type Journey = {
    /** The path in order, or empty when this wallet has no path through this pool. */
    steps: JourneyStep[];
    /** The line to lead with: the first one that is not behind you. */
    next: JourneyStep | null;
};

/**
 * The oracle checks in a fixed order and stops at the first refusal, which is what makes its
 * answer readable as a checklist at all: the code it returns says how far it got.
 *
 * These are the checks it makes before it has looked up the account — so a pool that is full says
 * nothing whatsoever about anybody's rating, and a checklist that greyed the rating line out on a
 * full pool would be inventing a second refusal the oracle never made.
 */
export const POOL_REFUSALS = new Set([
    'POOL_NOT_IN_REGISTRATION',
    'REGISTRATION_CLOSED',
    'POOL_FULL',
    'NOT_WHITELISTED',
    'ALREADY_JOINED',
]);

/** Refusals about the account itself rather than about the number attached to it. */
const ACCOUNT_REFUSALS = new Set(['LICHESS_ID_TAKEN', 'ACCOUNT_CLOSED', 'TOS_VIOLATION']);

const RATING_REFUSALS = new Set([
    'NO_RATING_FOR_PERF',
    'PROVISIONAL_RATING',
    'RATING_BELOW_MIN',
    'RATING_ABOVE_MAX',
    'RATING_DROP_TOO_LARGE',
]);

/**
 * The path, or nothing at all.
 *
 * Nothing at all is the honest answer for an onlooker — a wallet with no seat in a pool that has
 * stopped taking them, which includes every visitor who opens a link to a tournament already under
 * way. There is no next step for them to take, and a checklist of six things they cannot do reads
 * as a list of six things that went wrong.
 */
export function journey(input: JourneyInput): Journey {
    const seat = seatOf(input.pool, input.you);
    if (!seat && input.pool.state !== PoolState.REGISTRATION) return { steps: [], next: null };

    const steps = [
        walletStep(input),
        accountStep(input, seat),
        ratingStep(input, seat),
        seatStep(input, seat),
        gamesStep(input, seat),
        payoutStep(input, seat),
    ];

    return { steps, next: steps.find((step) => step.status !== 'done') ?? null };
}

function step(name: StepName, status: StepStatus, reason: StepReason | null, facts: StepFacts = {}): JourneyStep {
    return { name, status, reason, facts };
}

function walletStep({ you }: JourneyInput): JourneyStep {
    return you ? step('wallet', 'done', null) : step('wallet', 'now', 'NOT_CONNECTED');
}

/**
 * Which Lichess account this wallet plays as.
 *
 * A seat settles it without asking anybody: the contract accepted the buy-in only because it
 * carried a permit naming an account, so a player who is in the pool is bound to one whether or
 * not the oracle is answering right now. The login itself is a nicety on top, and it comes from
 * the table when the oracle is up.
 */
function accountStep(input: JourneyInput, seat: Seat | null): JourneyStep {
    const { you, signed, verdict, verdictError, table } = input;
    if (!you) return step('account', 'waiting', 'EARLIER_STEP');
    if (seat) return step('account', 'done', 'SEAT_PROVES_IT', named(usernameOf(table, seat)));
    if (!verdict) return step('account', 'unknown', verdictError ?? 'ORACLE_SILENT');

    const username = verdict.lichess?.username;
    if (verdict.allowed) return step('account', 'done', null, named(username));

    const reason = verdict.reason ?? 'ORACLE_ERROR';
    if (reason === 'NOT_LINKED') {
        // A restored session never signed anything, and a wallet cannot be asked for a signature
        // after the fact — so the binding is not the next step, the reconnect is.
        return signed
            ? step('account', 'now', 'NOT_LINKED')
            : step('account', 'blocked', 'NOT_SIGNED');
    }
    if (ACCOUNT_REFUSALS.has(reason)) {
        return step('account', 'blocked', reason, { ...named(username), message: verdict.message });
    }
    if (POOL_REFUSALS.has(reason)) return step('account', 'unknown', 'NOT_CHECKED');

    // Whatever is left is a refusal about the rating, which the oracle only reaches once it has
    // the account in hand: the account is bound, and the line below carries the problem.
    return step('account', 'done', null, named(username));
}

function ratingStep(input: JourneyInput, seat: Seat | null): JourneyStep {
    const { you, verdict, verdictError } = input;
    if (!you) return step('rating', 'waiting', 'EARLIER_STEP');
    if (seat) return step('rating', 'done', 'SEAT_PROVES_IT');
    if (!verdict) return step('rating', 'unknown', verdictError ?? 'ORACLE_SILENT');

    // The category is not carried: the oracle checked the perf type this pool names, so the pool's
    // own rules already say which rating this is — and say it in the reader's language.
    const facts: StepFacts = verdict.rating
        ? { rating: verdict.rating.current, anchor: verdict.rating.reference }
        : {};

    if (verdict.allowed) return step('rating', 'done', null, facts);

    const reason = verdict.reason ?? 'ORACLE_ERROR';
    if (POOL_REFUSALS.has(reason)) return step('rating', 'unknown', 'NOT_CHECKED', facts);
    if (RATING_REFUSALS.has(reason)) {
        return step('rating', 'blocked', reason, { ...facts, message: verdict.message });
    }
    return step('rating', 'waiting', 'EARLIER_STEP', facts);
}

/**
 * The buy-in, which is the only line that moves money in.
 *
 * A silent oracle blocks it rather than leaving it unknown, and that is not pessimism: entering
 * requires a permit signed by the oracle the pool names, so with the oracle down nobody can enter
 * this pool from any browser. Saying "unknown" would send a player off to reconnect a wallet that
 * is already fine.
 */
function seatStep(input: JourneyInput, seat: Seat | null): JourneyStep {
    const { pool, you, verdict, verdictError } = input;
    if (seat) return step('seat', 'done', null, { amount: seat.buyInPaid });
    if (!you) return step('seat', 'waiting', 'EARLIER_STEP', { amount: pool.config.buyIn });
    if (!verdict) return step('seat', 'blocked', verdictError ?? 'ORACLE_SILENT', { amount: pool.config.buyIn });

    if (verdict.allowed) return step('seat', 'now', null, { amount: pool.config.buyIn });

    const reason = verdict.reason ?? 'ORACLE_ERROR';
    // The oracle read a pool this page has not caught up with yet: the buy-in has landed, and the
    // roster it is missing from is six seconds old, not wrong.
    if (reason === 'ALREADY_JOINED') return step('seat', 'done', 'ALREADY_JOINED', { amount: pool.config.buyIn });
    if (POOL_REFUSALS.has(reason)) {
        return step('seat', 'blocked', reason, { amount: pool.config.buyIn, message: verdict.message });
    }
    return step('seat', 'waiting', 'EARLIER_STEP', { amount: pool.config.buyIn });
}

/**
 * Games counted out of the games that can count.
 *
 * The count is the oracle's alone — the contract stores points, never the games behind them — so
 * this line goes unknown when the oracle does, and says so in a way that cannot be read as "your
 * games stopped counting": they are found afterwards, from the player's public history, and the
 * oracle being down while somebody plays costs nothing at all.
 */
function gamesStep(input: JourneyInput, seat: Seat | null): JourneyStep {
    const { pool, table } = input;
    const gameLimit = pool.config.gameRules.gameLimit;
    if (!seat) return step('games', 'waiting', 'EARLIER_STEP', { gameLimit });

    const row = rowOf(table, seat);
    const counted: StepFacts = { gameLimit };
    if (row && row.countedGames !== null) {
        counted.countedGames = row.countedGames;
        counted.gamesSeen = row.gamesSeen ?? undefined;
    }
    const known = counted.countedGames !== undefined;

    switch (pool.state) {
        case PoolState.REGISTRATION:
            return step('games', 'waiting', 'NOT_STARTED', counted);
        case PoolState.RUNNING:
            return step('games', 'now', known ? 'PLAYING' : 'ORACLE_SILENT', counted);
        case PoolState.AWAITING_RESULTS:
            return step('games', 'waiting', 'COUNTING', counted);
        case PoolState.CANCELLED:
            return step('games', 'blocked', 'CANCELLED', counted);
        default:
            return step('games', 'done', known ? null : 'ORACLE_SILENT', counted);
    }
}

/**
 * The money, and the one line a player came back for.
 *
 * In a terminal state the number is `claimableFor`, the same transcription of the contract's
 * `Claim` branch that the claim card next to it uses. Before that it is the row's own share from
 * the table above — which is null until somebody has scored, so a running tournament in which
 * nobody has finished a game promises nothing rather than promising everybody their buy-in back.
 */
function payoutStep(input: JourneyInput, seat: Seat | null): JourneyStep {
    const { pool, you, table } = input;
    if (!seat) return step('payout', 'waiting', 'EARLIER_STEP');

    const share = rowOf(table, seat)?.share ?? null;
    const projected: StepFacts = share === null ? {} : { amount: share };

    if (pool.state === PoolState.FINALIZED || pool.state === PoolState.CANCELLED) {
        const mine = claimableFor(pool, you);
        if (mine.amount > 0n) return step('payout', 'now', 'CLAIMABLE', { amount: mine.amount });
        if (seat.claimed) return step('payout', 'done', 'CLAIMED', projected);
        if (seat.disqualified) return step('payout', 'blocked', 'DISQUALIFIED');
        return step('payout', 'blocked', 'NO_POINTS');
    }

    switch (pool.state) {
        case PoolState.REGISTRATION:
            return step('payout', 'waiting', 'NOT_STARTED');
        case PoolState.RUNNING:
            return step('payout', 'waiting', 'PLAYING', projected);
        case PoolState.AWAITING_RESULTS:
            return step('payout', 'waiting', 'COUNTING', projected);
        default:
            return step('payout', 'waiting', 'LOCKED', projected);
    }
}

function named(username: string | null | undefined): StepFacts {
    return username ? { username } : {};
}

function rowOf(table: LiveTable, seat: Seat) {
    return table.rows.find((row) => row.seat.address.equals(seat.address)) ?? null;
}

function usernameOf(table: LiveTable, seat: Seat): string | null {
    return rowOf(table, seat)?.username ?? null;
}

export type MomentName = 'registration' | 'start' | 'end' | 'oracle' | 'payouts';

export type Moment = {
    name: MomentName;
    at: number;
    /** Already elapsed. A pool nobody has nudged sits past its own deadlines, so this is common. */
    passed: boolean;
    /** The one the pool is counting down to now. */
    next: boolean;
};

/**
 * Every moment still ahead of this pool, and the ones behind it, in order.
 *
 * All of them at once rather than the single `nextDeadline` the figures show, because the whole
 * point for a participant is knowing what they are committing to: when the games can start, how
 * long the window is, when the money unlocks. Four dates in a rules table are reference; four
 * countdowns are a plan.
 *
 * Two of them are mutually exclusive, and that is what keeps the row honest. Up to and including
 * `AWAITING_RESULTS` the deadline that matters is the oracle's — miss it and the pool cancels
 * itself and everybody is refunded. In quarantine that deadline is history, and a countdown to it
 * would only raise the question of whether it was met; what the quarantine has instead is an end
 * that is finally a timestamp rather than a duration nobody can place on a clock.
 */
export function timeline(pool: PoolView, now: number): Moment[] {
    if (pool.state === PoolState.FINALIZED || pool.state === PoolState.CANCELLED) return [];

    const moments: { name: MomentName; at: number }[] = [];
    // Usually the same instant as the start, and a countdown to the same moment under two names is
    // how a reader learns to stop reading the row.
    if (pool.config.registrationDeadline !== pool.config.startsAt) {
        moments.push({ name: 'registration', at: pool.config.registrationDeadline });
    }
    moments.push({ name: 'start', at: pool.config.startsAt });
    moments.push({ name: 'end', at: pool.config.endsAt });

    // The phase, not `resultsPublishedAt`. The contract sets both in the same message, so the two
    // agree — but the row sits next to the phase badge, and a row keyed on a second field is a row
    // that can one day contradict the badge beside it.
    if (pool.state === PoolState.QUARANTINE) {
        if (pool.quarantineUntil > 0) moments.push({ name: 'payouts', at: pool.quarantineUntil });
    } else {
        moments.push({ name: 'oracle', at: pool.config.endsAt + pool.config.oracleDeadline });
    }

    const upcoming = moments.find((moment) => moment.at > now);
    return moments.map((moment) => ({ ...moment, passed: moment.at <= now, next: moment === upcoming }));
}
