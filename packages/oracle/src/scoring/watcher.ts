import { Address } from '@ton/core';

import { PoolState } from '../chain/contract-wrappers';
import type { PoolReader } from '../chain/pool-reader';
import type { Logger } from '../logger';
import type { SeatLedger } from '../permits/ledger';
import type { ScoringService } from './service';

export type WatcherConfig = {
    intervalMs: number;
    /** Pools to watch on top of the ones this oracle has signed permits for. */
    extraPools: Address[];
};

/**
 * Does the oracle's half of the protocol without being asked.
 *
 * §5 of the specification promises that the score appears after `endsAt`; a service that has
 * to be poked over HTTP to produce it does not keep that promise, and the pool's only defence
 * against a silent oracle is to cancel itself and refund everyone. So every pool this oracle
 * has ever admitted somebody to is revisited on a timer.
 *
 * A pass never throws. One unreachable pool must not stop the pool next to it from being
 * reported, and there is no error worth propagating to a timer.
 */
export class PoolWatcher {
    private timer: NodeJS.Timeout | null = null;
    private running = false;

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
            if (seen.has(key)) {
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

            if (pool.state === PoolState.AWAITING_RESULTS || (pool.state === PoolState.RUNNING && now >= pool.config.endsAt)) {
                await this.deps.scoring.publish(address);
                return;
            }
            if (pool.state === PoolState.QUARANTINE) {
                await this.deps.scoring.sweepQuarantine(address);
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
                error: String(error),
            });
        }
    }
}
