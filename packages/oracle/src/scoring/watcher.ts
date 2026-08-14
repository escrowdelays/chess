import { Address } from '@ton/core';

import { PoolState } from '../chain/contract-wrappers';
import { OracleError } from '../errors';
import type { PoolReader } from '../chain/pool-reader';
import type { Logger } from '../logger';
import type { SeatLedger } from '../permits/ledger';
import type { ScoringService } from './service';

export type WatcherConfig = {
    intervalMs: number;
    /** Pools to watch on top of the ones this oracle has signed permits for. */
    extraPools: Address[];
    /**
     * How long after `quarantineUntil` to leave the last poke to somebody who wants their
     * money, before sending it anyway. Zero sends it as soon as the quarantine is over.
     */
    finalizeGraceSeconds: number;
};

/**
 * Does the oracle's half of the protocol without being asked.
 *
 * §5 of the specification promises that the score appears after `endsAt`; a service that has
 * to be poked over HTTP to produce it does not keep that promise, and the pool's only defence
 * against a silent oracle is to cancel itself and refund everyone. So every pool this oracle
 * has ever admitted somebody to is revisited on a timer — until it is finished, and then never
 * again.
 *
 * A pass never throws. One unreachable pool must not stop the pool next to it from being
 * reported, and there is no error worth propagating to a timer.
 */
export class PoolWatcher {
    private timer: NodeJS.Timeout | null = null;
    private running = false;

    /**
     * Pools that will never need this oracle again.
     *
     * The watch list comes from the seat ledger, which is a record of every permit ever signed
     * and therefore only grows. Without this, a pool that paid out months ago is still read
     * once a minute forever, and each read is several requests to an endpoint that is the
     * scarce resource here — so the oldest pools crowd out the live ones the pass exists for.
     *
     * Dropping them is safe because `FINALIZED` and `CANCELLED` are terminal: no message moves
     * a pool out of either, so "there is nothing left to do here" cannot stop being true. Only
     * a successful read qualifies — a pool that could not be reached has not said anything
     * about its state and stays on the list.
     *
     * Kept in memory rather than on disk on purpose. A restart re-reads each finished pool
     * once and drops it again, which costs one read apiece; a flag persisted for the wrong
     * pool would blind the oracle to a live one until somebody went and edited a file. The
     * cheap failure is the one that heals itself.
     */
    private readonly settled = new Set<string>();

    /**
     * Pools whose accounts have had their last look at Lichess.
     *
     * The verdict and the poke used to travel together, and now they are minutes or hours
     * apart, so the pass that pokes is no longer the pass that checked. Without this the
     * re-check would repeat every pass for the whole grace — one request per participant per
     * minute, which is what the site bans by IP for — and moving it to the pass that pokes
     * instead would be worse: anybody may finalize the pool the moment the quarantine ends,
     * and a verdict that arrives after that is a verdict about money already gone.
     *
     * In memory for the same reason as `settled`: a restart costs one more look per seat,
     * once, while a flag written to disk for the wrong pool would need a human to undo it.
     */
    private readonly swept = new Set<string>();

    constructor(
        private readonly deps: {
            reader: PoolReader;
            scoring: ScoringService;
            ledger: SeatLedger;
            now: () => number;
            logger: Logger;
        },
        private readonly config: WatcherConfig,
    ) {}

    start(): void {
        if (this.timer) {
            return;
        }
        this.timer = setInterval(() => void this.pass(), this.config.intervalMs);
        // The HTTP server is what keeps the process alive; this timer should not.
        this.timer.unref?.();
    }

    stop(): void {
        if (this.timer) {
            clearInterval(this.timer);
            this.timer = null;
        }
    }

    /** One sweep over every known pool. Overlapping passes are skipped, not queued. */
    async pass(): Promise<void> {
        if (this.running) {
            return;
        }
        this.running = true;
        try {
            for (const address of await this.pools()) {
                await this.visit(address);
            }
        } catch (error) {
            this.deps.logger.error('pool watcher pass failed', { error: String(error) });
        } finally {
            this.running = false;
        }
    }

    private async pools(): Promise<Address[]> {
        const known = (await this.deps.ledger.pools()).map((raw) => Address.parseRaw(raw));
        const seen = new Set<string>();
        return [...known, ...this.config.extraPools].filter((address) => {
            const key = address.toRawString();
            if (seen.has(key) || this.settled.has(key)) {
                return false;
            }
            seen.add(key);
            return true;
        });
    }

    private async visit(address: Address): Promise<void> {
        try {
            const pool = await this.deps.reader.read(address);
            const now = this.deps.now();

            // Checked first because it is the answer for most of the list most of the time: a
            // pool spends minutes being interesting and the rest of its existence finished.
            if (pool.state === PoolState.FINALIZED || pool.state === PoolState.CANCELLED) {
                this.settled.add(address.toRawString());
                this.deps.logger.info('pool watcher is done with a pool', {
                    pool: address.toString(),
                    state: pool.state === PoolState.FINALIZED ? 'FINALIZED' : 'CANCELLED',
                });
                return;
            }

            if (pool.state === PoolState.AWAITING_RESULTS || (pool.state === PoolState.RUNNING && now >= pool.config.endsAt)) {
                await this.deps.scoring.publish(address);
                return;
            }
            if (pool.state === PoolState.QUARANTINE) {
                // The re-check happens once, at the end, and not on every pass. Only the last
                // verdict decides anything — a flag Lichess raises is not taken back — while
                // asking on every pass would mean one request per participant per minute for as
                // long as the quarantine runs, which over the 72 hours §3.4 asks for is tens of
                // thousands of requests to a site that bans by IP for a dense stream.
                if (now < pool.quarantineUntil) {
                    return;
                }
                const key = address.toRawString();
                const checkedJustNow = !this.swept.has(key);
                if (checkedJustNow) {
                    await this.deps.scoring.sweepQuarantine(address);
                    this.swept.add(key);
                }

                // The one poke this oracle can hand to somebody else. A pool cannot notice its
                // own quarantine expiring, and the sender is paid nothing for telling it — but
                // here, and only here, the incentive already lands on a participant: getting
                // paid requires FINALIZED, so whoever wants their share pokes it themselves and
                // the share is the reward. So the oracle waits first and sends it only if
                // nobody did, which is what keeps the promise that the money does not depend on
                // a winner being online.
                const pokeAt = pool.quarantineUntil + this.config.finalizeGraceSeconds;
                if (now < pokeAt) {
                    // Once per pool, not once per pass: an oracle that says nothing for an hour
                    // is indistinguishable from one that has stopped working.
                    if (checkedJustNow) {
                        this.deps.logger.info('leaving the last poke to whoever claims first', {
                            pool: address.toString(),
                            until: pokeAt,
                        });
                    }
                    return;
                }
                await this.deps.scoring.wake(address);
                return;
            }
            // A pool nobody woke up at `startsAt` is still taking registrations for a
            // tournament that should already be over, and it can never reach a state where a
            // score is accepted. Whoever pokes it gets nothing for it, so the oracle — the
            // only party that is always running — does it.
            if (pool.state === PoolState.REGISTRATION && now >= pool.config.startsAt) {
                await this.deps.scoring.wake(address);
            }
        } catch (error) {
            this.deps.logger.warn('pool watcher skipped a pool', {
                pool: address.toString(),
                ...reasonOf(error),
            });
        }
    }
}

/**
 * What went wrong, in enough detail to act on.
 *
 * `String(error)` keeps the class and the message and drops `details`, which is where an
 * OracleError carries the cause it wrapped. Without it a read that failed and a send whose
 * confirmation never arrived reach the log as the same line — and one of them means a message
 * may already be on its way, so they call for opposite responses.
 */
function reasonOf(error: unknown): Record<string, unknown> {
    if (error instanceof OracleError) {
        return { error: error.code, message: error.message, ...error.details };
    }
    return { error: String(error) };
}
