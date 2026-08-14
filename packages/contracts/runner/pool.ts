import { Address, Cell } from '@ton/core';

import { ChallengePool, type ParticipantReply, type PoolStateReply } from '../wrappers/ChallengePool';
import { GasBudget } from '../wrappers/gas-budget';
import { PoolFactory } from '../wrappers/PoolFactory';
import { buildJoinPayloadWithRawSignature, type GameRules, type PoolTerms } from '../wrappers/pool-config';
import { PerfType, PoolState } from '../wrappers/pool-opcodes';
import { TestUsdtMaster } from '../wrappers/TestUsdtMaster';
import { TestUsdtWallet } from '../wrappers/TestUsdtWallet';
import type { Actor } from './actor';
import { nameOfState } from './chain';
import type { Runner } from './context';
import { at, check, log, sleep, tokens } from './log';
import { readAgain } from './retry';
import { oracleNeverGotToDecide } from './services';

/**
 * The five things anybody does to a pool, done from a key file instead of a wallet app.
 *
 * Every message is built by the same wrappers the web app builds its own from, and carries the
 * same `GasBudget` value: a run that attached its own idea of gas would prove nothing about the
 * amounts a real player is asked to sign for. What the runner replaces is the person, not the
 * transaction.
 */

/**
 * Game rules a pool has to have for the stand to be able to play it.
 *
 * The stand deals rapid 600+0 and gives its accounts a rating in rapid and nowhere else, so a
 * pool in any other category admits nobody — and one with any other clock admits everybody and
 * then counts none of their games. The corridor is the one from the demo form, and it is what
 * makes each account in the `gauntlet` scenario fail for its own separate reason: `beginner` is
 * under the floor, `grandmasterish` over the ceiling, `sandbagger` more than 100 below its own
 * 90-day anchor, `freshface` provisional, `newcomer` without a rapid rating at all.
 */
export const STAND_RULES: GameRules = {
    gameLimit: 20,
    perfType: PerfType.RAPID,
    clockInitial: 600,
    clockIncrement: 0,
    minRating: 1000,
    maxRating: 2200,
    maxRatingDrop: 100,
};

export type PoolPlan = {
    buyIn: bigint;
    minParticipants: number;
    maxParticipants: number;
    /** Seconds from now. Registration closes when the tournament starts. */
    startsIn: number;
    /** Seconds from now, and after `startsIn`. */
    endsIn: number;
    quarantinePeriod: number;
    rules?: Partial<GameRules>;
};

export function termsFor(plan: PoolPlan, now: number): PoolTerms {
    return {
        buyIn: plan.buyIn,
        minParticipants: plan.minParticipants,
        maxParticipants: plan.maxParticipants,
        registrationDeadline: now + plan.startsIn,
        startsAt: now + plan.startsIn,
        endsAt: now + plan.endsIn,
        // The floor the contract allows. Nothing in a run takes an hour, and the deadline only
        // matters when the oracle is the thing that is broken.
        oracleDeadline: 3600,
        quarantinePeriod: plan.quarantinePeriod,
        whitelist: null,
        gameRules: { ...STAND_RULES, ...plan.rules },
    };
}

export type OpenPool = {
    address: Address;
    terms: PoolTerms;
    seqno: number;
};

export async function createPool(runner: Runner, creator: Actor, plan: PoolPlan): Promise<OpenPool> {
    const now = Math.floor(Date.now() / 1000);
    const terms = termsFor(plan, now);
    // Unique per creator per second, and readable in a log as the moment the run started. A
    // repeated seqno would be harmless — the deploy lands on the pool already there, which
    // refuses to initialize twice — but it would also silently join somebody else's pool.
    const seqno = now;

    const address = await runner.chain.poolAddress(creator.address, seqno);
    log.step(`creating a pool of ${plan.minParticipants}–${plan.maxParticipants} at ${tokens(plan.buyIn)} tUSDT`);
    log.detail(`${address.toString()}`);
    log.detail(
        `starts ${at(terms.startsAt)}, ends ${at(terms.endsAt)}, quarantine ${terms.quarantinePeriod}s`,
    );

    const factory = runner.chain.open(PoolFactory.createFromAddress(runner.chain.factoryAddress));
    await creator.send('create the pool', (via) =>
        factory.sendCreatePool(via, { value: GasBudget.CREATE_POOL, poolSeqno: seqno, terms }),
    );

    // Two things, not one. A pool that is in REGISTRATION but has not had its TEP-89 discovery
    // answered yet sends every deposit straight back, and a buy-in refused that way looks
    // exactly like a buy-in refused for a reason the scenario cares about.
    await runner.chain.awaitPool(
        address,
        'the pool to open for buy-ins',
        (state) => state.state === PoolState.REGISTRATION && state.poolJettonWallet !== null,
        4 * 60_000,
    );
    check('the pool is open and knows its jetton wallet', true, address.toString());

    return { address, terms, seqno };
}

/**
 * Calls the faucet if, and only if, the wallet is short.
 *
 * It hands out ten thousand at a time, so this is normally a no-op after the first run — which
 * matters more than it sounds: a call costs 0.1 TON, and the TON in these wallets is the scarce
 * thing in a run, not the tUSDT.
 */
export async function topUpJettons(runner: Runner, actor: Actor, needs: bigint): Promise<bigint> {
    const balance = await runner.chain.jettonBalance(actor.address);
    if (balance >= needs) {
        return balance;
    }

    log.step(`${actor.name} has ${tokens(balance)} tUSDT and needs ${tokens(needs)}, calling the faucet`);
    const master = runner.chain.open(TestUsdtMaster.createFromAddress(await runner.chain.jettonMasterAddress()));
    await actor.send('call the faucet', (via) => master.sendFaucet(via, { value: GasBudget.FAUCET }));

    return runner.chain.awaitJettons(
        actor.address,
        `${actor.name}'s tUSDT to arrive`,
        (current) => current >= needs,
    );
}

/**
 * A player entering a pool: bind the Lichess account, get the permit signed, pay the buy-in.
 *
 * The buy-in is an ordinary jetton transfer and the permit rides in its forward payload, which
 * is what makes entry one transaction rather than two and keeps the oracle out of the gas
 * business. Nothing here is privileged: the permit is only usable by a transfer from the very
 * address it names.
 */
export async function joinPool(
    runner: Runner,
    pool: OpenPool,
    actor: Actor,
    lichessUsername: string,
): Promise<void> {
    log.step(`${actor.name} enters as ${lichessUsername}`);
    await runner.oracle.linkAccount(actor, lichessUsername);

    // The oracle reads the pool's rules off the chain before it signs anything, so its endpoint
    // is as exposed to a Toncenter outage as the runner's own reads are — and a burst there used
    // to end a run at its most expensive moment: after the other player had already paid in.
    const permit = await readAgain(
        `a permit for ${lichessUsername}`,
        () => runner.oracle.permit(pool.address, actor.address),
        120_000,
        oracleNeverGotToDecide,
    );
    check(
        `the oracle signed a permit for ${lichessUsername}`,
        BigInt(permit.buyIn) === pool.terms.buyIn,
        `rating ${permit.currentRating}, anchor ${permit.referenceRating ?? 'none'}, valid until ${at(permit.validUntil)}`,
    );

    await topUpJettons(runner, actor, pool.terms.buyIn);
    await payIn(runner, pool, actor, Cell.fromBase64(permit.payload));

    const seat = await runner.chain.awaitSeat(
        pool.address,
        actor.address,
        `${actor.name} to appear on the roster`,
        (found) => found.found,
    );
    check(
        `${actor.name} holds a seat`,
        seat.buyInPaid === pool.terms.buyIn,
        `paid ${tokens(seat.buyInPaid)} tUSDT`,
    );
}

/**
 * The transfer itself: buy-in to the pool, permit in the forward payload, excess back home.
 *
 * Exported because a run against the real Lichess cannot go through `joinPool`: the binding
 * there is made by a person in a browser, not by the runner. Such a run still has to pay in
 * exactly the way everybody else does, and a second transcription of this transfer would be a
 * second thing to keep in step with the gas budget.
 */
export async function payIn(runner: Runner, pool: OpenPool, actor: Actor, forwardPayload: Cell): Promise<void> {
    const wallet = runner.chain.open(
        TestUsdtWallet.createFromAddress(await runner.chain.jettonWalletOf(actor.address)),
    );
    await actor.send('pay the buy-in', (via) =>
        wallet.sendTransfer(via, {
            value: GasBudget.JETTON_TRANSFER,
            jettonAmount: pool.terms.buyIn,
            recipient: pool.address,
            sendExcessesTo: actor.address,
            forwardTonAmount: GasBudget.JETTON_FORWARD,
            forwardPayload,
        }),
    );
}

/**
 * A buy-in the pool has to refuse, and the refusal costing the sender nothing but gas.
 *
 * The permit is shaped exactly like a real one and signed by nobody, which is the case the
 * forward budget is actually sized for: the tokens have already moved by the time the pool sees
 * them, so it cannot throw, and sending them back is a jetton transfer paid for out of that
 * same forward.
 */
export async function payInWithBadPermit(runner: Runner, pool: OpenPool, actor: Actor): Promise<void> {
    log.step(`${actor.name} pays in with a permit signed by nobody`);
    const before = await topUpJettons(runner, actor, pool.terms.buyIn);

    const forged = buildJoinPayloadWithRawSignature(
        {
            poolAddress: pool.address,
            playerAddress: actor.address,
            lichessIdHash: 0n,
            validUntil: Math.floor(Date.now() / 1000) + 600,
        },
        Buffer.alloc(64, 0x11),
    );
    await payIn(runner, pool, actor, forged);

    // Waited out rather than polled for. The balance ends where it started, so "unchanged" is
    // also what it looks like before the transfer has left at all, and a poll would see that
    // first and call it a refund.
    log.step('waiting out the round trip: the tokens leave, the pool refuses, they come back');
    await sleep(60_000);

    const after = await runner.chain.awaitJettons(
        actor.address,
        'the refused buy-in to come back',
        (current) => current === before,
        4 * 60_000,
    );
    const seat = await runner.chain.participant(pool.address, actor.address);
    check(
        'the pool sent the refused buy-in back and gave away no seat',
        after === before && !seat.found,
        `${tokens(after)} tUSDT, unchanged`,
    );
}

/** Anyone may send this and nobody is paid for it, which is why the runner can do it at all. */
export async function poke(runner: Runner, pool: Address, actor: Actor): Promise<void> {
    const contract = runner.chain.open(ChallengePool.createFromAddress(pool));
    await actor.send('poke the pool', (via) => contract.sendPoke(via, { value: GasBudget.POKE }));
}

/**
 * Which transition a poke would perform right now, and when it becomes possible.
 *
 * A transcription of the `PokeState` branch of ChallengePool.tolk: the contract cannot notice a
 * deadline, so every one of these is a message somebody has to send, and each refuses with
 * `ERR_TOO_EARLY` before its moment. `null` means no clock is running — the pool has arrived
 * somewhere final, or it is waiting for the oracle rather than for time.
 */
export function transitionDue(
    state: PoolStateReply,
    config: { startsAt: number; endsAt: number; oracleDeadline: number; minParticipants: number },
): { becomes: number; dueAt: number } | null {
    switch (state.state) {
        case PoolState.REGISTRATION:
            return {
                becomes: state.participantCount >= config.minParticipants ? PoolState.RUNNING : PoolState.CANCELLED,
                dueAt: config.startsAt,
            };
        case PoolState.RUNNING:
            return { becomes: PoolState.AWAITING_RESULTS, dueAt: config.endsAt };
        case PoolState.AWAITING_RESULTS:
            // Only after the oracle has run out of time. Before that the pool is waiting for a
            // report, not for a clock, and cancelling it would throw away a score that is coming.
            return { becomes: PoolState.CANCELLED, dueAt: config.endsAt + config.oracleDeadline };
        case PoolState.QUARANTINE:
            return { becomes: PoolState.FINALIZED, dueAt: state.quarantineUntil };
        default:
            return null;
    }
}

/**
 * Walks a stranded pool as far towards paying as the clock currently allows.
 *
 * The oracle normally does this, and does it for pools it has issued a permit for — which is
 * every pool anybody got into. A run that died earlier than that leaves a pool nothing is
 * watching, and then the money waits for a message nobody has a reason to send. So the rescue
 * sends it: one step per poke, each step confirmed by reading the state back, because a wallet
 * accepting an external message is not the pool having acted on the internal one.
 *
 * It never waits for a deadline that has not arrived. A pool that needs another forty minutes
 * before anything can happen is reported as such and left alone; the command is cheap to run
 * again later, and a rescue that hangs for an hour is worse than one that explains itself.
 */
export async function pokeTowardsPayout(runner: Runner, pool: Address, poker: Actor): Promise<PoolStateReply> {
    let state = await runner.chain.poolState(pool);

    while (state.state !== PoolState.FINALIZED && state.state !== PoolState.CANCELLED) {
        const due = transitionDue(state, await runner.chain.poolConfig(pool));
        const now = Math.floor(Date.now() / 1000);

        if (!due) {
            // Only UNINITIALIZED gets here, and a poke is refused in it: the pool exists as an
            // address but never finished being created, so it holds nothing and owes nobody.
            log.detail(`${nameOfState(state.state)}: no clock is running, so a poke would be refused`);
            return state;
        }
        if (due.dueAt > now) {
            log.detail(
                `${nameOfState(state.state)}: nothing to poke for another ${due.dueAt - now}s, until ` +
                    `${at(due.dueAt)} makes it ${nameOfState(due.becomes)}` +
                    (state.state === PoolState.AWAITING_RESULTS ? ' — and the oracle may report before that' : ''),
            );
            return state;
        }

        const from = state.state;
        log.step(
            `nobody moved this pool past ${at(due.dueAt)}, so the runner does: ` +
                `${nameOfState(from)} → ${nameOfState(due.becomes)}`,
        );
        await poke(runner, pool, poker);

        // Waits for the state to change rather than for the predicted one to appear. A pool this
        // late can owe several transitions at once, and if the oracle is watching after all, it
        // may take the next one before this poll gets around to looking — insisting on the
        // predicted state would then time out over a pool that is moving perfectly well. What the
        // prediction is for is deciding whether to poke; the loop re-reads and decides again.
        state = await runner.chain.awaitPool(
            pool,
            `${nameOfState(from)} to become ${nameOfState(due.becomes)}`,
            (seen) => seen.state !== from,
            3 * 60_000,
        );
    }
    return state;
}

/** Creator only, and only while nobody has paid in. */
export async function cancelEmptyPool(runner: Runner, pool: Address, creator: Actor): Promise<void> {
    const contract = runner.chain.open(ChallengePool.createFromAddress(pool));
    await creator.send('cancel the empty pool', (via) => contract.sendCancel(via, { value: GasBudget.POKE }));
    await runner.chain.awaitState(pool, PoolState.CANCELLED, 3 * 60_000);
}

/** Asks the pool to pay. Whether it does is a separate question, and sometimes the question. */
export async function sendClaim(runner: Runner, pool: Address, actor: Actor, expect: string): Promise<void> {
    const contract = runner.chain.open(ChallengePool.createFromAddress(pool));
    await actor.send(`claim ${expect}`, (via) => contract.sendClaim(via, { value: GasBudget.CLAIM }));
}

/** Takes whatever the pool owes this wallet and reports how much that turned out to be. */
export async function claim(runner: Runner, pool: Address, actor: Actor, expect: string): Promise<bigint> {
    const before = await runner.chain.jettonBalance(actor.address);
    await sendClaim(runner, pool, actor, expect);

    const after = await runner.chain.awaitJettons(
        actor.address,
        `${actor.name}'s ${expect} to arrive`,
        (current) => current > before,
        4 * 60_000,
    );
    return after - before;
}

/** What is left in the pool's own jetton wallet; zero is the only correct answer at the end. */
export async function poolJettons(runner: Runner, pool: Address): Promise<bigint> {
    return runner.chain.jettonBalance(pool);
}

/** `⌊pot × points / total⌋`, the contract's own arithmetic, so a claim can be checked against it. */
export function shareOf(finalPot: bigint, points: number, totalPoints: number): bigint {
    if (totalPoints === 0) {
        return 0n;
    }
    return (finalPot * BigInt(points)) / BigInt(totalPoints);
}

/**
 * What a pool would pay this wallet if it asked right now — the Claim branch of ChallengePool
 * .tolk, restated.
 *
 * Only ever used to decide whether asking is worth it. A claim with nothing behind it is
 * refused by the contract, and a refusal is indistinguishable over an HTTP API from a payout
 * that has not arrived yet: the scenario would wait out its whole timeout to learn nothing.
 */
export function owedTo(
    state: PoolStateReply,
    seat: ParticipantReply,
    isCreator: boolean,
    buyIn: bigint,
): bigint {
    let amount = 0n;

    if (state.state === PoolState.CANCELLED) {
        if (isCreator && !state.sponsorClaimed) {
            amount += state.sponsorDeposited;
        }
        if (seat.found && !seat.claimed) {
            amount += seat.buyInPaid;
        }
        return amount;
    }
    if (state.state !== PoolState.FINALIZED) {
        return 0n;
    }

    if (seat.found && !seat.claimed && !seat.disqualified) {
        if (state.totalScorePoints === 0) {
            amount += seat.buyInPaid;
        } else if (seat.scorePoints > 0) {
            amount += shareOf(state.finalPot, seat.scorePoints, state.totalScorePoints);
        }
    }
    if (isCreator) {
        if (!state.sponsorClaimed && state.totalScorePoints === 0) {
            amount += state.sponsorDeposited + buyIn * BigInt(state.disqualifiedCount);
        }
        if (state.unclaimedShares === 0) {
            amount = state.pot;
        }
    }
    return amount;
}
