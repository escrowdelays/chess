import { PoolState } from '../src/chain/contracts';
import { claimableFor, projectedShare, proportionalShare } from '../src/chain/settlement';
import { ALICE, BOB, BUY_IN, CAROL, CREATOR, UNIT, addressOf, poolView, seat } from './helpers/pool';

/**
 * The number on screen has to be the number the contract will send.
 *
 * These are the same scenarios the ChallengePool suite runs against the compiled contract —
 * the same score sets, the same deposits, the same edge cases — checked here against the
 * arithmetic the app uses to fill in the standings table. A page that rounds differently from
 * the contract turns a correct payout into a support question.
 */
describe('what the pool will pay', () => {
    describe('proportional division', () => {
        const scoreSets: [number[], bigint][] = [
            [[7, 11, 13], 250n * UNIT],
            [[1, 1, 1], 0n],
            [[40, 0, 3], 333n * UNIT],
        ];

        it.each(scoreSets)('divides the pot in proportion to %s over a deposit of %s', (scores, deposit) => {
            const players = [ALICE, BOB, CAROL];
            const pool = poolView({
                sponsorDeposited: deposit,
                seats: players.map((address, i) =>
                    seat(address, { scorePoints: scores[i], scoreReported: true }),
                ),
            });

            const pot = deposit + BigInt(players.length) * BUY_IN;
            const totalSp = BigInt(scores.reduce((sum, points) => sum + points, 0));
            expect(pool.finalPot).toBe(pot);

            let paidOut = 0n;
            for (const [i, player] of players.entries()) {
                const expected = (pot * BigInt(scores[i])) / totalSp;
                expect(claimableFor(pool, player).amount).toBe(expected);
                paidOut += expected;
            }

            // Invariant 1 of the spec: what the table promises never exceeds what is there.
            expect(paidOut).toBeLessThanOrEqual(pot);
            // And the creator's sweep is exactly the difference, once nobody else is owed.
            const swept = poolView({ ...pool, unclaimedShares: 0, pot: pot - paidOut });
            expect(claimableFor(swept, CREATOR).amount).toBe(pot - paidOut);
        });

        it('gives nothing to a player who scored nothing while others did', () => {
            const pool = poolView({
                seats: [
                    seat(ALICE, { scorePoints: 6, scoreReported: true }),
                    seat(BOB, { scorePoints: 0, scoreReported: true }),
                ],
            });

            expect(claimableFor(pool, BOB).amount).toBe(0n);
            expect(claimableFor(pool, ALICE).amount).toBe(2n * BUY_IN);
        });

        it('pays a share once', () => {
            const pool = poolView({
                seats: [
                    seat(ALICE, { scorePoints: 6, scoreReported: true, claimed: true }),
                    seat(BOB, { scorePoints: 4, scoreReported: true }),
                ],
                unclaimedShares: 1,
            });

            expect(claimableFor(pool, ALICE).amount).toBe(0n);
        });
    });

    describe('the creator', () => {
        it('takes the rounding remainder, but only once nobody is owed a share', () => {
            // One extra unit on top of three equal buy-ins: three equal scores cannot divide it.
            const seats = [ALICE, BOB, CAROL].map((address) =>
                seat(address, { scorePoints: 1, scoreReported: true }),
            );
            const pool = poolView({ sponsorDeposited: 1n, seats });

            expect(claimableFor(pool, CREATOR).amount).toBe(0n);

            const share = claimableFor(pool, ALICE).amount;
            const afterEveryone = poolView({
                ...pool,
                seats: seats.map((entry) => ({ ...entry, claimed: true })),
                unclaimedShares: 0,
                pot: pool.pot - 3n * share,
            });

            expect(claimableFor(afterEveryone, CREATOR).amount).toBe(pool.pot - 3n * share);
            expect(pool.pot - 3n * share).toBe(1n);
        });

        it('sweeps the remainder in the same claim that takes its own last share', () => {
            // The contract decrements the outstanding-share counter before testing it, so a
            // creator who is also the last unpaid player leaves with everything at once.
            const seats = [
                seat(ALICE, { scorePoints: 1, scoreReported: true, claimed: true }),
                seat(CREATOR, { scorePoints: 1, scoreReported: true }),
            ];
            const pool = poolView({ sponsorDeposited: 1n, seats, unclaimedShares: 1 });
            const alreadyPaid = (pool.finalPot * 1n) / 2n;

            const breakdown = claimableFor(poolView({ ...pool, pot: pool.pot - alreadyPaid }), CREATOR);
            expect(breakdown.amount).toBe(pool.pot - alreadyPaid);
            expect(breakdown.sweep).toBe(breakdown.amount);
        });

        it('takes the deposit and the disqualified buy-ins when nobody scored', () => {
            const pool = poolView({
                sponsorDeposited: 300n * UNIT,
                seats: [
                    seat(ALICE, { scorePoints: 0, scoreReported: true }),
                    seat(BOB, { disqualified: true, scoreReported: true }),
                ],
            });

            expect(pool.totalScorePoints).toBe(0);
            // Not a scan of the roster: every buy-in is the same by construction, so the
            // contract computes this in closed form and so does the app.
            expect(claimableFor(pool, CREATOR).sponsorRefund).toBe(300n * UNIT + BUY_IN);
            // Alice is owed her buy-in back, so the sweep must wait.
            expect(claimableFor(pool, ALICE).amount).toBe(BUY_IN);
        });

        it('is owed nothing extra when the pool paid out normally', () => {
            const pool = poolView({
                sponsorDeposited: 50n * UNIT,
                seats: [
                    seat(ALICE, { scorePoints: 6, scoreReported: true }),
                    seat(BOB, { scorePoints: 4, scoreReported: true }),
                ],
            });

            expect(claimableFor(pool, CREATOR).sponsorRefund).toBe(0n);
            expect(claimableFor(pool, CREATOR).amount).toBe(0n);
        });
    });

    describe('disqualification', () => {
        it('hands the cheater\u2019s share to the rest, in proportion to their own points', () => {
            const honest = [
                seat(ALICE, { scorePoints: 6, scoreReported: true }),
                seat(BOB, { scorePoints: 6, scoreReported: true }),
            ];
            const before = poolView({
                state: PoolState.QUARANTINE,
                seats: [...honest, seat(CAROL, { scorePoints: 8, scoreReported: true })],
            });
            const after = poolView({
                state: PoolState.QUARANTINE,
                seats: [...honest, seat(CAROL, { scorePoints: 0, scoreReported: true, disqualified: true })],
            });

            // The pot does not change — nothing is taken away from anyone. It is simply
            // divided by twelve points instead of twenty.
            expect(after.pot).toBe(before.pot);
            expect(projectedShare(before, before.seats[0])).toBe(90n * UNIT);
            expect(projectedShare(after, after.seats[0])).toBe(150n * UNIT);

            const forfeited = projectedShare(before, before.seats[2]);
            const gained = after.seats
                .filter((entry) => !entry.disqualified)
                .reduce((sum, entry, i) => sum + projectedShare(after, entry) - projectedShare(before, before.seats[i]), 0n);
            expect(gained).toBe(forfeited);
        });

        it('pays a disqualified seat nothing at all', () => {
            const pool = poolView({
                seats: [
                    seat(ALICE, { scorePoints: 6, scoreReported: true }),
                    seat(BOB, { disqualified: true, scoreReported: true }),
                ],
            });

            expect(claimableFor(pool, BOB).amount).toBe(0n);
            expect(projectedShare(pool, pool.seats[1])).toBe(0n);
        });
    });

    describe('the states that do not pay', () => {
        it.each([PoolState.REGISTRATION, PoolState.RUNNING, PoolState.AWAITING_RESULTS, PoolState.QUARANTINE])(
            'pays nobody in state %s',
            (state) => {
                const pool = poolView({
                    state,
                    seats: [seat(ALICE, { scorePoints: 6, scoreReported: true }), seat(BOB)],
                });

                expect(claimableFor(pool, ALICE).amount).toBe(0n);
                expect(claimableFor(pool, CREATOR).amount).toBe(0n);
            },
        );

        it('previews the share during quarantine anyway, because that is what quarantine is for', () => {
            const pool = poolView({
                state: PoolState.QUARANTINE,
                seats: [
                    seat(ALICE, { scorePoints: 6, scoreReported: true }),
                    seat(BOB, { scorePoints: 2, scoreReported: true }),
                ],
            });

            expect(projectedShare(pool, pool.seats[0])).toBe((2n * BUY_IN * 6n) / 8n);
        });
    });

    describe('cancellation', () => {
        it('returns exactly what was paid in, and the deposit to the creator', () => {
            const pool = poolView({
                state: PoolState.CANCELLED,
                sponsorDeposited: 300n * UNIT,
                seats: [seat(ALICE), seat(CREATOR)],
            });

            expect(claimableFor(pool, ALICE).amount).toBe(BUY_IN);
            // The creator played too, so both refunds are summed rather than chosen between.
            expect(claimableFor(pool, CREATOR).amount).toBe(300n * UNIT + BUY_IN);
        });

        it('ignores the score a half-finished report left behind', () => {
            const pool = poolView({
                state: PoolState.CANCELLED,
                seats: [seat(ALICE, { scorePoints: 12, scoreReported: true }), seat(BOB)],
            });

            expect(claimableFor(pool, ALICE).amount).toBe(BUY_IN);
        });

        it('refuses a second refund and gives a stranger nothing', () => {
            const pool = poolView({
                state: PoolState.CANCELLED,
                seats: [seat(ALICE, { claimed: true })],
            });

            expect(claimableFor(pool, ALICE).amount).toBe(0n);
            expect(claimableFor(pool, addressOf(99)).amount).toBe(0n);
        });
    });

    describe('the formula itself', () => {
        it('floors, and never divides by zero', () => {
            expect(proportionalShare(10n, 1, 3)).toBe(3n);
            expect(proportionalShare(10n, 0, 3)).toBe(0n);
            expect(proportionalShare(10n, 5, 0)).toBe(0n);
        });

        it('holds at amounts that would overflow a double', () => {
            const pot = 10n ** 30n + 7n;
            expect(proportionalShare(pot, 1, 3)).toBe(pot / 3n);
        });
    });
});
