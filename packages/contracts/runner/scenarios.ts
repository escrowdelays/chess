import { Address, toNano } from '@ton/core';

import { PoolState } from '../wrappers/pool-opcodes';
import type { Actor } from './actor';
import { nameOfState } from './chain';
import { seatsFor, type Runner } from './context';
import { at, check, log, sleep, tokens } from './log';
import {
    cancelEmptyPool,
    claim,
    createPool,
    joinPool,
    owedTo,
    payInWithBadPermit,
    pokeTowardsPayout,
    poolJettons,
    sendClaim,
    shareOf,
    type OpenPool,
} from './pool';
import { readAgain } from './retry';
import { oracleNeverGotToDecide, ServiceRefusal } from './services';

/**
 * What a run can be.
 *
 * Each of these was a twenty-minute errand with a wallet app open in another window, which is
 * why most of them had never been done at all: the interesting states of this contract are the
 * ones nobody reaches by accident, and reaching them by hand costs an evening each. What they
 * have in common is that the chain is real — a pool in testnet, real tUSDT, the oracle's own
 * wallet paying for its own messages — and the only thing standing in for something else is
 * Lichess, which is standing in for an evening of chess.
 */
export type Scenario = {
    name: string;
    what: string;
    /** Roughly how long it takes, so the log can say so before it starts. */
    minutes: number;
    /**
     * Set by a scenario that asks the oracle for nothing, so that a stopped oracle does not stop
     * it. Only the rescue needs this, and it needs it badly: the runs it exists to clean up after
     * are exactly the ones where the oracle is what broke.
     */
    withoutOracle?: boolean;
    run: (runner: Runner, args: string[]) => Promise<void>;
};

/** A buy-in each, so a pot of two is twenty and the shares are not round numbers. */
const BUY_IN = 10_000_000n;

/** Creating, faucet, joining and claiming, with room for the fees around them. */
const NEEDS_TON = toNano('0.8');

/** Enough for the runner to create the pool and get everybody into it before it closes. */
const REGISTRATION_SECONDS = 300;

export const scenarios: Scenario[] = [
    {
        name: 'preflight',
        what: 'the checks every run starts with, and nothing else — costs nothing, spends nothing',
        minutes: 1,
        run: async () => {
            check('everything needed for a run is up and agrees with everything else', true);
        },
    },

    {
        name: 'happy',
        what: 'two players, a score, a quarantine of zero, and the pot paid out to the last unit',
        minutes: 12,
        run: async (runner) => {
            const [creator, challenger] = await seatsFor(runner, 2, NEEDS_TON);
            const pool = await createPool(runner, creator, {
                buyIn: BUY_IN,
                minParticipants: 2,
                maxParticipants: 2,
                startsIn: REGISTRATION_SECONDS,
                endsIn: REGISTRATION_SECONDS + 180,
                quarantinePeriod: 0,
            });

            await enter(runner, pool, [
                [creator, 'whitepawn'],
                [challenger, 'blackrook'],
            ]);
            await awaitStart(runner, pool);
            await playOut(runner, pool);
            await awaitScore(runner, pool, { whitepawn: 5, blackrook: 2 });

            log.step('waiting for the pool to be finalized');
            const finalized = await runner.chain.awaitPool(
                pool.address,
                'FINALIZED',
                (state) => state.state === PoolState.FINALIZED,
                6 * 60_000,
            );
            check(
                'the oracle released the money without anyone opening a page',
                finalized.state === PoolState.FINALIZED,
                `pot ${tokens(finalized.finalPot)} tUSDT over ${finalized.totalScorePoints} points`,
            );

            // The challenger first and the creator last, because the creator's claim is also the
            // sweep: the remainder of the floor division only belongs to them once nobody else
            // is owed a share, and until then the contract will not hand it over.
            const smaller = shareOf(finalized.finalPot, 2, finalized.totalScorePoints);
            const larger = shareOf(finalized.finalPot, 5, finalized.totalScorePoints);

            const second = await claim(runner, pool.address, challenger, 'the smaller share');
            check('the challenger was paid two sevenths of the pot', second === smaller, `${tokens(second)} tUSDT`);

            const first = await claim(runner, pool.address, creator, 'the larger share and the remainder');
            check(
                'the creator was paid the rest, including the unit that divided into nobody',
                first === finalized.finalPot - second,
                `${tokens(first)} tUSDT: a share of ${tokens(larger)} plus ${first - larger} left over`,
            );
            await checkPoolIsEmpty(runner, pool);
        },
    },

    {
        name: 'quarantine',
        what: 'a real quarantine, a player Lichess flags in the middle of it, and the money moving only after',
        minutes: 17,
        run: async (runner) => {
            const [creator, cheat] = await seatsFor(runner, 2, NEEDS_TON);
            const pool = await createPool(runner, creator, {
                buyIn: BUY_IN,
                minParticipants: 2,
                maxParticipants: 2,
                startsIn: REGISTRATION_SECONDS,
                endsIn: REGISTRATION_SECONDS + 180,
                // Long enough that the flag can be raised inside it and be seen, short enough
                // that a run is not an afternoon. Production asks for 72 hours; what is being
                // tested is that the period is honoured at all, not how long it is.
                quarantinePeriod: 240,
            });

            await enter(runner, pool, [
                [creator, 'whitepawn'],
                [cheat, 'blackrook'],
            ]);
            await awaitStart(runner, pool);
            await playOut(runner, pool);

            const scored = await awaitScore(runner, pool, { whitepawn: 5, blackrook: 2 });
            check(
                'the money is held rather than paid, and for a period that is not zero',
                scored.state === PoolState.QUARANTINE && scored.quarantineUntil > nowSeconds(),
                `locked until ${at(scored.quarantineUntil)}, ${scored.quarantineUntil - nowSeconds()}s from now`,
            );

            // The whole point of a quarantine: the games were clean when they were scored, and
            // Lichess says otherwise afterwards. Nothing on the chain changes here — the flag
            // is on the account, and the oracle is the only thing that reads it.
            log.step('Lichess flags blackrook for a terms of service violation');
            await runner.stand.accounts([{ username: 'blackrook', rating: 1380, tosViolation: true }]);

            const finalized = await runner.chain.awaitPool(
                pool.address,
                'FINALIZED, once the quarantine has run out',
                (state) => state.state === PoolState.FINALIZED,
                8 * 60_000,
            );

            const cheatSeat = await runner.chain.participant(pool.address, cheat.address);
            check('the flagged player was disqualified', cheatSeat.disqualified, `${cheat.name}, 2 points forfeited`);

            // The order is the thing being checked, not the fact. A poke that arrived first
            // would have finalized the pool with the cheat's points still in the divisor, and
            // the honest player's share would have been five sevenths of the pot instead of all
            // of it — a payment that cannot be called back.
            check(
                'the disqualification landed before the money was released, not after',
                finalized.totalScorePoints === 5,
                `the divisor is ${finalized.totalScorePoints}, which is the honest player's points alone`,
            );
            check(
                'the forfeited buy-in stayed in the pot',
                finalized.finalPot === BUY_IN * 2n,
                `${tokens(finalized.finalPot)} tUSDT over one scoring player`,
            );

            const paid = await claim(runner, pool.address, creator, 'the whole pot');
            check(
                'the honest player took everything, including what the cheat paid in',
                paid === finalized.finalPot,
                `${tokens(paid)} tUSDT`,
            );

            await claimIsRefused(runner, pool, cheat);
            await checkPoolIsEmpty(runner, pool);
        },
    },

    {
        name: 'shortfall',
        what: 'a pool that nobody fills, cancelling itself and handing the buy-ins back',
        minutes: 6,
        run: async (runner) => {
            const [creator, challenger] = await seatsFor(runner, 2, NEEDS_TON);
            // Room for three and only two will come. Nothing about the run says so in advance;
            // the pool finds out at `startsAt` like it would with a third player stuck in a
            // wallet confirmation.
            const pool = await createPool(runner, creator, {
                buyIn: BUY_IN,
                minParticipants: 3,
                maxParticipants: 3,
                startsIn: REGISTRATION_SECONDS,
                endsIn: REGISTRATION_SECONDS + 180,
                quarantinePeriod: 0,
            });

            await enter(runner, pool, [
                [creator, 'whitepawn'],
                [challenger, 'blackrook'],
            ]);

            const cancelled = await runner.chain.awaitPool(
                pool.address,
                'the pool to give up at its own start time',
                (state) => state.state === PoolState.CANCELLED,
                untilAfter(pool.terms.startsAt, 5 * 60_000),
            );
            check(
                'a pool one short of its minimum cancelled itself rather than starting',
                cancelled.state === PoolState.CANCELLED,
                `${cancelled.participantCount} of ${pool.terms.minParticipants} needed`,
            );

            const back = await claim(runner, pool.address, challenger, 'the buy-in back');
            check('the challenger got the whole buy-in back', back === BUY_IN, `${tokens(back)} tUSDT`);

            const creatorBack = await claim(runner, pool.address, creator, 'the buy-in back');
            check('the creator got the whole buy-in back too', creatorBack === BUY_IN, `${tokens(creatorBack)} tUSDT`);
            await checkPoolIsEmpty(runner, pool);
        },
    },

    {
        name: 'refusals',
        what: 'every way to be turned away at the door, and a buy-in the pool sends back',
        minutes: 3,
        run: async (runner) => {
            const [creator, challenger] = await seatsFor(runner, 2, NEEDS_TON);
            const pool = await createPool(runner, creator, {
                buyIn: BUY_IN,
                minParticipants: 2,
                maxParticipants: 2,
                // Long enough that nothing here is refused merely for being late, which would
                // pass the check for the wrong reason.
                startsIn: 900,
                endsIn: 1200,
                quarantinePeriod: 0,
            });

            // Refused before Lichess is even involved: a proof the challenger's wallet signed,
            // presented for the creator's address. Until the oracle checked this, the address on
            // a binding was simply whatever the client typed.
            await refusedAt(
                'the door',
                'TON_PROOF_INVALID',
                () =>
                    runner.oracle.linkAccount(
                        {
                            address: creator.address,
                            tonProof: (payload, domain) => challenger.tonProof(payload, domain),
                        },
                        'whitepawn',
                    ),
                'a wallet signature from somebody else',
            );

            // Refused while binding the account: the oracle will not even record a binding for
            // an account in this state, so there is nothing to ask a permit about.
            for (const [username, expected] of [
                ['flagged', 'TOS_VIOLATION'],
                ['closedaccount', 'ACCOUNT_CLOSED'],
            ] as const) {
                await refusedAt('the door', expected, () => runner.oracle.linkAccount(creator, username), username);
            }

            // Refused while asking for a permit: the account is fine, the player is not — for
            // one distinct reason each, which is the only thing that makes a refusal actionable.
            for (const [username, expected] of [
                ['freshface', 'PROVISIONAL_RATING'],
                ['sandbagger', 'RATING_DROP_TOO_LARGE'],
                ['beginner', 'RATING_BELOW_MIN'],
                ['grandmasterish', 'RATING_ABOVE_MAX'],
                ['newcomer', 'NO_RATING_FOR_PERF'],
            ] as const) {
                await refusedAt(
                    'the permit',
                    expected,
                    async () => {
                        await runner.oracle.linkAccount(creator, username);
                        await runner.oracle.permit(pool.address, creator.address);
                    },
                    username,
                );
            }

            // And the half of it the oracle cannot do: money that has already moved. The tokens
            // are on the pool's wallet by the time it sees them, so it cannot refuse by
            // throwing — it has to send them back, out of the gas the transfer carried.
            await payInWithBadPermit(runner, pool, challenger);

            log.step('closing the pool nobody got into');
            await cancelEmptyPool(runner, pool.address, creator);
            check('an empty pool can still be called off by its creator', true, pool.address.toString());
        },
    },

    {
        name: 'claim',
        what: 'takes whatever a named pool still owes these wallets — for a run that died halfway',
        minutes: 4,
        withoutOracle: true,
        run: async (runner, args) => {
            if (!args[0]) {
                throw new Error('Which pool? Pass its address: npm run play -- claim EQ...');
            }
            const pool = Address.parse(args[0]);
            const config = await runner.chain.poolConfig(pool);
            const opening = await runner.chain.poolState(pool);
            log.detail(`the pool is ${nameOfState(opening.state)} and holds ${tokens(opening.pot)} tUSDT`);

            // Nothing pays out until the pool is FINALIZED or CANCELLED, and it cannot get there
            // by itself. Waiting for the oracle to notice is not a plan: it watches the pools it
            // signed a permit for, and a run that died before the first permit left a pool
            // nothing is watching at all.
            const settled = await pokeTowardsPayout(runner, pool, runner.actors[0]);
            if (settled.state !== PoolState.FINALIZED && settled.state !== PoolState.CANCELLED) {
                log.detail(`${nameOfState(settled.state)} pays nobody — run this again once the pool has moved on`);
                return;
            }

            // The creator last, always: their claim is also the sweep of what floor division
            // left behind, and the contract only hands that over once nobody else is owed a
            // share. Going first would work and leave the remainder stranded.
            for (const actor of [...runner.actors.slice(1), runner.actors[0]]) {
                const state = await runner.chain.poolState(pool);
                const seat = await runner.chain.participant(pool, actor.address);
                const owed = owedTo(state, seat, actor.address.equals(state.creatorAddress), config.buyIn);

                if (owed === 0n) {
                    log.detail(`${actor.name}: nothing owed`);
                    continue;
                }
                const paid = await claim(runner, pool, actor, `${tokens(owed)} tUSDT`);
                check(`${actor.name} was paid what the pool owed`, paid === owed, `${tokens(paid)} tUSDT`);
            }

            const left = await poolJettons(runner, pool);
            log.detail(`${tokens(left)} tUSDT left on the pool's jetton wallet`);
        },
    },
];

/**
 * The two accounts a run plays with, exactly as the `gauntlet` roster starts them.
 *
 * Restated before every entry rather than assumed, because a scenario is allowed to change an
 * account — the quarantine one has Lichess flag a player — and a stand is a long-lived process.
 * Without this, one run of `quarantine` would leave `blackrook` unable to enter anything ever
 * again, and the next scenario would fail for a reason that has nothing to do with it.
 */
const PLAYERS: Record<string, { username: string; rating: number }> = {
    whitepawn: { username: 'whitepawn', rating: 1450 },
    blackrook: { username: 'blackrook', rating: 1380 },
};

/** Everyone pays in at once: separate wallets, separate seqno chains, nothing shared but the pool. */
async function enter(runner: Runner, pool: OpenPool, entrants: [Actor, string][]): Promise<void> {
    await runner.stand.accounts(entrants.map(([, username]) => PLAYERS[username]));

    const outcomes = await Promise.allSettled(
        entrants.map(([actor, username]) => joinPool(runner, pool, actor, username)),
    );
    const failed = outcomes.find((outcome) => outcome.status === 'rejected');
    if (failed) {
        throw (failed as PromiseRejectedResult).reason;
    }

    const state = await runner.chain.poolState(pool.address);
    check(
        `all ${entrants.length} paid in`,
        state.participantCount === entrants.length,
        `pot ${tokens(state.pot)} tUSDT`,
    );
}

/**
 * A pool cannot notice its own start time, and whoever pokes it is paid nothing for doing so.
 * The oracle does it because the oracle is the party with a deadline — so watching this happen
 * is watching the watcher.
 */
async function awaitStart(runner: Runner, pool: OpenPool): Promise<void> {
    const state = await runner.chain.awaitPool(
        pool.address,
        `the oracle to start the pool at ${at(pool.terms.startsAt)}`,
        (seen) => seen.state !== PoolState.REGISTRATION,
        untilAfter(pool.terms.startsAt, 5 * 60_000),
    );
    check(
        'the pool was started by the oracle, not by a person',
        state.state === PoolState.RUNNING,
        nameOfState(state.state),
    );
}

/**
 * The chess, which is the part that used to cost an evening.
 *
 * The opponents are strangers by construction: a game between two members of the same pool is
 * the most direct collusion there is and does not count, so the stand pairs each game with
 * somebody new. Five points against two, from three games and two.
 */
async function playOut(runner: Runner, pool: OpenPool): Promise<void> {
    const firstGame = pool.terms.startsAt + 30;
    log.step('playing the games');

    for (const [player, results] of [
        ['whitepawn', ['win', 'win', 'draw']],
        ['blackrook', ['win', 'loss']],
    ] as const) {
        const played = await runner.stand.play({
            player,
            results: [...results],
            startAt: firstGame,
            spacingSeconds: 30,
            perf: 'rapid',
            clockInitial: pool.terms.gameRules.clockInitial,
            clockIncrement: pool.terms.gameRules.clockIncrement,
        });
        log.detail(`${player}: ${results.join(', ')} in ${played.games.length} rapid games from ${at(firstGame)}`);
    }
}

/** Waits for the score to reach the chain and checks it against what the oracle says it computed. */
async function awaitScore(runner: Runner, pool: OpenPool, expected: Record<string, number>) {
    const state = await runner.chain.awaitPool(
        pool.address,
        `the score, some time after ${at(pool.terms.endsAt)}`,
        (seen) => seen.state === PoolState.QUARANTINE || seen.state === PoolState.FINALIZED,
        untilAfter(pool.terms.endsAt, 6 * 60_000),
    );

    const total = Object.values(expected).reduce((sum, points) => sum + points, 0);
    check(
        'the oracle scored the pool and published it without being asked',
        state.totalScorePoints === total,
        `${state.totalScorePoints} points over ${state.participantCount} players`,
    );

    // The chain is the authority on what was paid; this is the oracle explaining itself, and it
    // is the only place that says why a game was thrown away.
    if (runner.config.oracleAdminToken) {
        const report = await readAgain(
            "the oracle's own account of the score",
            () => runner.oracle.results(pool.address),
            120_000,
            oracleNeverGotToDecide,
        );
        for (const line of report.scores) {
            const rejected = Object.entries(line.rejected)
                .map(([reason, count]) => `${count} ${reason}`)
                .join(', ');
            log.detail(
                `${line.username}: ${line.points} points from ${line.countedGames} of ${line.gamesSeen} games` +
                    (rejected ? ` (${rejected})` : ''),
            );
            check(`${line.username} scored ${expected[line.username] ?? '?'}`, line.points === expected[line.username]);
        }
    }
    return state;
}

/**
 * A claim that has to bounce.
 *
 * There is nothing to wait for when nothing is supposed to happen, so this waits out the time a
 * payout would have taken and then checks that none did.
 */
async function claimIsRefused(runner: Runner, pool: OpenPool, actor: Actor): Promise<void> {
    const before = await runner.chain.jettonBalance(actor.address);
    log.step(`${actor.name} tries to claim anyway`);
    await sendClaim(runner, pool.address, actor, 'nothing');

    await sleep(45_000);
    const after = await runner.chain.jettonBalance(actor.address);
    check('a disqualified player is paid nothing at all', after === before, `${tokens(after)} tUSDT, unchanged`);
}

async function checkPoolIsEmpty(runner: Runner, pool: OpenPool): Promise<void> {
    const left = await poolJettons(runner, pool.address);
    check('the pool paid out everything it held', left === 0n, `${tokens(left)} tUSDT left on its jetton wallet`);
}

async function refusedAt(
    where: string,
    expected: string,
    attempt: () => Promise<unknown>,
    who: string,
): Promise<void> {
    try {
        await attempt();
    } catch (error) {
        if (!(error instanceof ServiceRefusal)) {
            throw error;
        }
        check(`${who} is turned away at ${where} with ${expected}`, error.code === expected, error.message);
        return;
    }
    check(`${who} is turned away at ${where} with ${expected}`, false, 'nothing was refused');
}

const nowSeconds = (): number => Math.floor(Date.now() / 1000);

/** A timeout that runs from the moment being waited for rather than from now. */
const untilAfter = (unix: number, graceMs: number): number => Math.max(unix - nowSeconds(), 0) * 1000 + graceMs;
