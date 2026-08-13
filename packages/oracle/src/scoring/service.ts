import { Address } from '@ton/core';

import { PoolState } from '../chain/contract-wrappers';
import type { PoolReader, PoolSnapshot } from '../chain/pool-reader';
import type { PoolWriter } from '../chain/pool-writer';
import { ErrorCode, OracleError } from '../errors';
import { perfDescriptorOf } from '../lichess/perf-type';
import type { LichessClient } from '../lichess/types';
import type { LinkStore } from '../links/store';
import type { Logger } from '../logger';
import type { SeatLedger } from '../permits/ledger';
import { RosterResolver, type ResolvedSeat, type Roster, type UnresolvedSeat } from './roster';
import { ScoreCollector, type GameFilter, type ScoreCard } from './rules';

export type SeatScore = {
    seat: ResolvedSeat;
    card: ScoreCard;
    /** Set when Lichess could not be read for this player; the score is then a zero by default. */
    failure?: string;
};

export type ScoringReport = {
    pool: PoolSnapshot;
    filter: GameFilter;
    scores: SeatScore[];
    unresolved: UnresolvedSeat[];
    totalPoints: number;
};

export type PublishOutcome = {
    report: ScoringReport;
    /** Wallets actually written to the chain; those already scored are left alone. */
    submitted: { address: Address; points: number }[];
    chunks: number;
    poked: boolean;
};

export type SweepOutcome = {
    checked: number;
    disqualified: { address: Address; username: string }[];
};

export type ScoringConfig = {
    /**
     * Participants per `SubmitResults`. The contract walks the dictionary it is handed, so
     * this is the one number that decides how much gas one message burns — and the reason the
     * message was designed to arrive in pieces at all.
     */
    chunkSize: number;
    /** How long to give a poke to be processed before treating this pass as a lost cause. */
    settleAttempts: number;
    settleIntervalMs: number;
};

/**
 * The second half of the oracle's job: after `endsAt`, say what everybody scored.
 *
 * Nothing here decides anything on its own. The rules come from the pool's own config, the
 * roster comes from the pool's own registry, and the games come from Lichess; this class only
 * puts them in the right order and gets the answer onto the chain before `oracleDeadline`
 * unwinds the pool and hands everyone their buy-in back.
 */
export class ScoringService {
    private readonly roster: RosterResolver;

    constructor(
        private readonly deps: {
            reader: PoolReader;
            writer: PoolWriter;
            links: LinkStore;
            ledger: SeatLedger;
            lichess: LichessClient;
            now: () => number;
            sleep: (ms: number) => Promise<void>;
            logger: Logger;
        },
        private readonly config: ScoringConfig,
    ) {
        this.roster = new RosterResolver({ links: deps.links, ledger: deps.ledger });
    }

    /** Reads and scores a pool without sending anything. */
    async score(poolAddress: Address): Promise<ScoringReport> {
        return this.scoreSnapshot(await this.ourPool(poolAddress));
    }

    /**
     * Moves a pool past a deadline it slept through. A pool cannot wake itself, and the poke
     * pays the sender nothing, so nobody is in a hurry to send it — but until somebody does,
     * registration stays open on a tournament that is over and no score can be accepted.
     */
    async wake(poolAddress: Address): Promise<void> {
        const pool = await this.ourPool(poolAddress);
        await this.deps.writer.poke(pool.address);
        this.deps.logger.info('poked a pool past a deadline it slept through', {
            pool: pool.address.toString(),
            state: pool.state,
        });
    }

    /**
     * Scores the pool and writes the table to the chain.
     *
     * A pool whose `endsAt` has passed but that nobody has poked is still `Running`, and the
     * contract refuses a report in that state. Since the oracle is the party with a deadline,
     * it pokes the pool itself rather than waiting for a participant to do it.
     */
    async publish(poolAddress: Address): Promise<PublishOutcome> {
        let pool = await this.ourPool(poolAddress);
        const now = this.deps.now();

        if (now < pool.config.endsAt) {
            throw OracleError.rejected(
                ErrorCode.POOL_STILL_RUNNING,
                'The tournament window has not closed yet, so there is nothing final to report',
                { endsAt: pool.config.endsAt, now },
            );
        }

        let poked = false;
        if (pool.state === PoolState.RUNNING) {
            await this.deps.writer.poke(pool.address);
            poked = true;
            pool = await this.awaitPokeLanding(poolAddress);
        }

        if (pool.state !== PoolState.AWAITING_RESULTS) {
            throw OracleError.rejected(
                ErrorCode.POOL_NOT_AWAITING_RESULTS,
                `This pool is not waiting for a score (state ${pool.state})`,
                { state: pool.state },
            );
        }
        if (now >= pool.config.endsAt + pool.config.oracleDeadline) {
            // Still worth trying: the contract accepts a late report right up until somebody
            // pokes the pool into Cancelled, and losing a finished table is worse than racing.
            this.deps.logger.warn('reporting past the oracle deadline', {
                pool: pool.address.toString(),
                deadline: pool.config.endsAt + pool.config.oracleDeadline,
            });
        }

        const report = await this.scoreSnapshot(pool);

        // A run that died between chunks left some participants already scored, and a second
        // score for the same wallet is refused for the whole chunk it travels in. Re-reporting
        // is therefore not idempotent, and the ones already on the chain have to be dropped.
        const pending: [Address, number][] = report.scores
            .filter((score) => !score.seat.scoreReported)
            .map((score) => [score.seat.address, score.card.points]);
        for (const seat of report.unresolved) {
            if (!seat.scoreReported) {
                pending.push([seat.address, 0]);
            }
        }

        const chunks = intoChunks(pending, this.config.chunkSize);
        for (const [index, scores] of chunks.entries()) {
            await this.deps.writer.submitResults(pool.address, {
                scores,
                isFinal: index === chunks.length - 1,
            });
        }

        this.deps.logger.info('published results', {
            pool: pool.address.toString(),
            participants: report.scores.length + report.unresolved.length,
            submitted: pending.length,
            chunks: chunks.length,
            totalPoints: report.totalPoints,
        });

        return {
            report,
            submitted: pending.map(([address, points]) => ({ address, points })),
            chunks: chunks.length,
            poked,
        };
    }

    /**
     * The quarantine pass of §5: Lichess catches engine use hours or days after the fact, so
     * the score is published immediately and the accounts are re-checked while the money is
     * still locked.
     *
     * Only `tosViolation` disqualifies. A closed account is not swept: it already scores
     * nothing, because its games cannot be read, and forfeiting a share is the whole of what
     * §9 asks for. Disqualification does more than forfeit — it also moves the buy-in to the
     * creator when nobody scored — and that is a verdict about cheating, not about privacy.
     */
    async sweepQuarantine(poolAddress: Address): Promise<SweepOutcome> {
        const pool = await this.ourPool(poolAddress);
        if (pool.state !== PoolState.QUARANTINE) {
            throw OracleError.rejected(
                ErrorCode.POOL_NOT_IN_QUARANTINE,
                `Disqualification is only possible during the quarantine (state ${pool.state})`,
                { state: pool.state },
            );
        }

        const roster = await this.roster.resolve(pool);
        const candidates = roster.seats.filter((seat) => !seat.disqualified);
        const disqualified: { address: Address; username: string }[] = [];

        for (const seat of candidates) {
            let flagged: boolean;
            try {
                flagged = (await this.deps.lichess.getUser(seat.username)).tosViolation === true;
            } catch (cause) {
                // A player Lichess will not talk about is not a player Lichess has convicted.
                this.deps.logger.warn('could not re-check an account during quarantine', {
                    pool: pool.address.toString(),
                    username: seat.username,
                    error: String(cause),
                });
                continue;
            }

            if (flagged) {
                await this.deps.writer.disqualify(pool.address, seat.address);
                disqualified.push({ address: seat.address, username: seat.username });
                this.deps.logger.info('disqualified for a terms of service violation', {
                    pool: pool.address.toString(),
                    player: seat.address.toString(),
                    username: seat.username,
                });
            }
        }

        return { checked: candidates.length, disqualified };
    }

    private async scoreSnapshot(pool: PoolSnapshot): Promise<ScoringReport> {
        const roster = await this.roster.resolve(pool);
        const filter = gameFilterOf(pool, roster);

        if (roster.unresolved.length > 0) {
            this.deps.logger.warn('participants whose Lichess account could not be named', {
                pool: pool.address.toString(),
                wallets: roster.unresolved.map((seat) => seat.address.toString()),
            });
        }

        const scores: SeatScore[] = [];
        // One player at a time: the fetcher serializes requests anyway, and finishing a
        // player before starting the next is what makes stopping at the game limit save
        // anything at all.
        for (const seat of roster.seats) {
            scores.push(await this.scoreSeat(seat, filter));
        }

        return {
            pool,
            filter,
            scores,
            unresolved: roster.unresolved,
            totalPoints: scores.reduce((total, score) => total + score.card.points, 0),
        };
    }

    private async scoreSeat(seat: ResolvedSeat, filter: GameFilter): Promise<SeatScore> {
        const collector = new ScoreCollector(seat.lichessId, filter);

        try {
            // `rated` and `perfType` are also checked below; asking Lichess for the narrower
            // slice is not about trust, it is about not streaming games that cannot count.
            const games = this.deps.lichess.streamGames({
                username: seat.username,
                since: filter.startsAt,
                until: filter.endsAt,
                perfType: filter.perfKey,
                rated: true,
            });

            for await (const game of games) {
                collector.offer(game);
                if (collector.full) {
                    break;
                }
            }
        } catch (cause) {
            // One unreadable account must not cost everybody else their pool: a report that
            // never arrives is a pool that self-cancels on `oracleDeadline`.
            const failure = cause instanceof OracleError ? cause.code : String(cause);
            this.deps.logger.warn('could not read the games of a participant', {
                username: seat.username,
                error: failure,
            });
            return { seat, card: collector.card(), failure };
        }

        return { seat, card: collector.card() };
    }

    /**
     * A wallet accepting the poke is not the pool having processed it: the internal message
     * still has to be delivered. Reading the state straight back would usually find the pool
     * exactly as it was, and the report would be abandoned for a whole watch interval.
     */
    private async awaitPokeLanding(address: Address): Promise<PoolSnapshot> {
        for (let attempt = 0; ; attempt++) {
            const pool = await this.ourPool(address);
            if (pool.state !== PoolState.RUNNING || attempt >= this.config.settleAttempts) {
                return pool;
            }
            await this.deps.sleep(this.config.settleIntervalMs);
        }
    }

    /** Reads the pool and refuses to act on one that was created with a different oracle. */
    private async ourPool(address: Address): Promise<PoolSnapshot> {
        const pool = await this.deps.reader.read(address);
        if (!pool.config.oracleAddress.equals(this.deps.writer.address)) {
            throw OracleError.rejected(
                ErrorCode.WRONG_ORACLE,
                'This pool reports to a different oracle address, so anything sent from here would bounce',
                { pool: address.toString(), expects: pool.config.oracleAddress.toString() },
            );
        }
        return pool;
    }
}

export function gameFilterOf(pool: PoolSnapshot, roster: Roster): GameFilter {
    const rules = pool.config.gameRules;
    return {
        perfKey: perfDescriptorOf(rules.perfType).apiKey,
        clockInitial: rules.clockInitial,
        clockIncrement: rules.clockIncrement,
        startsAt: pool.config.startsAt,
        endsAt: pool.config.endsAt,
        gameLimit: rules.gameLimit,
        poolLichessIds: roster.lichessIds,
        poolLichessIdHashes: new Set(roster.unresolved.map((seat) => seat.lichessIdHash)),
    };
}

function intoChunks<T>(items: T[], size: number): T[][] {
    if (items.length === 0) {
        // Still one message: `isFinal` is what moves the pool into quarantine, and a pool
        // where nobody could be scored still has to get there or it self-cancels.
        return [[]];
    }
    const chunks: T[][] = [];
    for (let index = 0; index < items.length; index += size) {
        chunks.push(items.slice(index, index + size));
    }
    return chunks;
}
