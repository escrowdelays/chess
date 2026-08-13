import type { Address } from '@ton/core';

import { PoolState } from './contracts';
import type { PoolView, Seat } from './pool';
import { isCreator, seatOf } from './pool';

/**
 * What the pool would pay, worked out the same way the pool works it out.
 *
 * This is a transcription of the `Claim` branch of contracts/pool/ChallengePool.tolk, and it is
 * deliberately a transcription rather than an approximation: the number under a player's name
 * is a promise, and a screen that rounds differently from the contract turns a correct payout
 * into a support question. The tests pin it to the same scenarios the contract suite runs.
 *
 * Everything here is integer arithmetic on bigints for the same reason the contract uses
 * `mulDivFloor`: a jetton amount that went through a float is a different amount.
 */

/** `⌊pot × points / totalPoints⌋`, the whole of §4 of the spec. */
export function proportionalShare(pot: bigint, points: number, totalPoints: number): bigint {
    if (totalPoints <= 0 || points <= 0) return 0n;
    return (pot * BigInt(points)) / BigInt(totalPoints);
}

/**
 * The share a seat is on course for, whether or not it has been claimed.
 *
 * In quarantine the pot is not frozen yet, but `finalPot` is set to `pot` at finalization and
 * nothing moves in between, so the current pot is the honest preview. That preview is the point
 * of quarantine on screen: disqualifying a cheater visibly raises everyone else's number.
 */
export function projectedShare(pool: PoolView, seat: Seat): bigint {
    if (pool.state === PoolState.CANCELLED) return seat.buyInPaid;
    if (seat.disqualified) return 0n;

    const pot = pool.state === PoolState.FINALIZED ? pool.finalPot : pool.pot;
    if (pool.totalScorePoints === 0) return seat.buyInPaid;
    return proportionalShare(pot, seat.scorePoints, pool.totalScorePoints);
}

export type ClaimBreakdown = {
    /** What `claim()` would send this address right now. Zero means the pool would refuse. */
    amount: bigint;
    buyInRefund: bigint;
    share: bigint;
    sponsorRefund: bigint;
    /** The rounding remainder, which only the creator can take and only once nobody is owed. */
    sweep: bigint;
};

const nothing: ClaimBreakdown = { amount: 0n, buyInRefund: 0n, share: 0n, sponsorRefund: 0n, sweep: 0n };

export function claimableFor(pool: PoolView, claimant: Address | null | undefined): ClaimBreakdown {
    if (!claimant) return nothing;
    if (pool.state !== PoolState.CANCELLED && pool.state !== PoolState.FINALIZED) return nothing;

    const seat = seatOf(pool, claimant);
    const creator = isCreator(pool, claimant);

    if (pool.state === PoolState.CANCELLED) {
        // The creator may also be a participant, so the two refunds are summed rather than
        // treated as alternatives.
        const sponsorRefund = creator && !pool.sponsorClaimed ? pool.sponsorDeposited : 0n;
        const buyInRefund = seat && !seat.claimed ? seat.buyInPaid : 0n;
        return { ...nothing, sponsorRefund, buyInRefund, amount: sponsorRefund + buyInRefund };
    }

    let buyInRefund = 0n;
    let share = 0n;
    // The contract decrements this in the same message it pays a share out, and the creator's
    // sweep is tested against the decremented value — so a creator taking the last outstanding
    // share sweeps the remainder in the same transaction.
    let unclaimedShares = pool.unclaimedShares;

    if (seat && !seat.claimed && !seat.disqualified) {
        if (pool.totalScorePoints === 0) {
            buyInRefund = seat.buyInPaid;
            unclaimedShares -= 1;
        } else if (seat.scorePoints > 0) {
            share = proportionalShare(pool.finalPot, seat.scorePoints, pool.totalScorePoints);
            unclaimedShares -= 1;
        }
        // A participant who scored nothing while others did is owed nothing: the buy-in
        // stayed in the pot and has already been divided among those who played.
    }

    if (!creator) {
        return { ...nothing, buyInRefund, share, amount: buyInRefund + share };
    }

    const sponsorRefund =
        !pool.sponsorClaimed && pool.totalScorePoints === 0
            ? pool.sponsorDeposited + pool.config.buyIn * BigInt(pool.disqualifiedCount)
            : 0n;

    if (unclaimedShares === 0) {
        // Not an addition but a replacement, exactly as in the contract: with nobody owed
        // anything, what is left in the pot is the creator's, including everything counted
        // above. Sweeping earlier would take money that still belongs to someone.
        return { amount: pool.pot, buyInRefund, share, sponsorRefund, sweep: pool.pot };
    }

    return {
        ...nothing,
        buyInRefund,
        share,
        sponsorRefund,
        amount: buyInRefund + share + sponsorRefund,
    };
}
