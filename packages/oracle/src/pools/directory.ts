import { Address } from '@ton/core';

import { PoolState } from '../chain/contract-wrappers';
import type { PoolReader, PoolSummary } from '../chain/pool-reader';
import { reasonOf } from '../errors';
import type { Logger } from '../logger';
import type { SeatLedger } from '../permits/ledger';

/**
 * Which pools this oracle knows about.
 *
 * Two sources, and neither is a directory anybody curates. The seat ledger is a record of every
 * permit ever signed, so a pool appears in it the moment the oracle admits somebody to it —
 * which is also the moment the oracle takes on the duty to score it. `WATCH_POOLS` is the list
 * an operator adds by hand, for a pool nobody has joined yet or one whose ledger entry was
 * lost.
 *
 * Defined once because two things need exactly this list for opposite reasons: the watcher, to
 * decide what it owes work to, and the public list, to say what exists. A third source added to
 * one and not the other would be a pool the oracle scores but never mentions, or mentions but
 * never scores.
 */
export async function knownPools(deps: {
    ledger: SeatLedger;
    extraPools: readonly Address[];
}): Promise<Address[]> {
    const recorded = (await deps.ledger.pools()).map((raw) => Address.parseRaw(raw));
    const seen = new Set<string>();
    return [...recorded, ...deps.extraPools].filter((address) => {
        const key = address.toRawString();
        if (seen.has(key)) {
            return false;
        }
        seen.add(key);
        return true;
    });
}

/** `FINALIZED` and `CANCELLED` are terminal: no message moves a pool out of either. */
export function isSettled(state: number): boolean {
    return state === PoolState.FINALIZED || state === PoolState.CANCELLED;
}

/**
 * Whether a stranger reading the list could enter this pool right now.
 *
 * The first three checks `PermitService.decide` makes, in the same order, and none of the ones
 * about a particular wallet — a list cannot know who is reading it, so being open here is a
 * property of the pool and not a promise to anybody.
 *
 * A whitelisted pool is not open, even though somebody is certainly going to be admitted to it.
 * Its participants are invited by link, so nobody needs to find it here, and advertising it to
 * a public list is a refusal waiting for everyone who clicks.
 */
export function isOpenForJoining(pool: PoolSummary, now: number): boolean {
    return (
        pool.state === PoolState.REGISTRATION &&
        now < pool.config.registrationDeadline &&
        pool.participantCount < pool.config.maxParticipants &&
        !pool.config.whitelistEnabled
    );
}

export type ListedPool = {
    pool: PoolSummary;
    /** Nothing will happen to this pool again. Shown anyway; see `PoolDirectory`. */
    settled: boolean;
    open: boolean;
};

export type PoolListing = {
    pools: ListedPool[];
    /**
     * Pools that are known but could not be read on the last pass.
     *
     * Named rather than dropped. A pool that silently disappears from the list reads as "the
     * app lost my tournament", and an empty list would otherwise be indistinguishable from a
     * chain nobody could reach — which is the one case where the client should say so.
     */
    unreachable: Address[];
    /** When the chain was read for this listing. */
    computedAt: number;
};

export type PoolDirectoryConfig = {
    /** Seconds a listing is reused. The chain is read once per this, not once per request. */
    ttlSeconds: number;
    extraPools: Address[];
};

type CachedPools = {
    pools: PoolSummary[];
    unreachable: Address[];
    computedAt: number;
};

/**
 * The list of pools, for anybody who wants to see what is going on.
 *
 * Its whole design is one constraint: reading it must not cost a chain read per reader. A pool
 * per read is several requests to an HTTP endpoint that is rate limited and shared with
 * everything else the oracle does — the permits it signs, the reports it publishes — so a
 * refresh happens on a clock and every reader inside it gets the same answer.
 *
 * Terminal pools stay in the list, marked. They are the history of a community, and a list that
 * hides them shows a tournament that vanished when it finished; `?open=1` is for the caller who
 * wants only what can be joined, and that is a question about the phase and the clock, not
 * about whether the row should exist.
 */
export class PoolDirectory {
    private cached: CachedPools | null = null;

    /** A refresh under way, so that readers arriving mid-pass join it rather than start one. */
    private refreshing: Promise<CachedPools> | null = null;

    constructor(
        private readonly deps: {
            reader: PoolReader;
            ledger: SeatLedger;
            now: () => number;
            logger: Logger;
        },
        private readonly config: PoolDirectoryConfig,
    ) {}

    /**
     * `settled` and `open` are computed per call, not stored with the listing: the phase and the
     * roster are facts about the chain and may be a TTL old, but the clock is not, and a pool
     * whose registration closed a second ago must stop being open immediately.
     */
    async list(options: { openOnly?: boolean } = {}): Promise<PoolListing> {
        const cached = await this.pools();
        const now = this.deps.now();

        const pools = cached.pools.map((pool) => ({
            pool,
            settled: isSettled(pool.state),
            open: isOpenForJoining(pool, now),
        }));

        return {
            pools: options.openOnly ? pools.filter((entry) => entry.open) : pools,
            unreachable: cached.unreachable,
            computedAt: cached.computedAt,
        };
    }

    private async pools(): Promise<CachedPools> {
        if (this.cached && this.deps.now() - this.cached.computedAt < this.config.ttlSeconds) {
            return this.cached;
        }
        if (this.refreshing) {
            return this.refreshing;
        }

        const run = this.refresh()
            .then((cached) => {
                this.cached = cached;
                return cached;
            })
            .finally(() => void (this.refreshing = null));
        this.refreshing = run;
        return run;
    }

    /**
     * One pool at a time, like the watcher's pass. The endpoint is the scarce resource here, and
     * firing a request per pool at once is what earns a slow-down for everything else the oracle
     * has in flight — for a list that a reader will look at for a second either way.
     */
    private async refresh(): Promise<CachedPools> {
        const computedAt = this.deps.now();
        const addresses = await knownPools({ ledger: this.deps.ledger, extraPools: this.config.extraPools });

        const pools: PoolSummary[] = [];
        const unreachable: Address[] = [];
        for (const address of addresses) {
            try {
                pools.push(await this.deps.reader.summary(address));
            } catch (error) {
                unreachable.push(address);
                this.deps.logger.warn('pool list could not read a pool', {
                    pool: address.toString(),
                    ...reasonOf(error),
                });
            }
        }

        // What is about to happen first, what is over last, ties broken by address. A list whose
        // order moves between two refreshes of a page is a list people lose their place in.
        pools.sort(
            (left, right) =>
                Number(isSettled(left.state)) - Number(isSettled(right.state)) ||
                left.config.startsAt - right.config.startsAt ||
                left.address.toString().localeCompare(right.address.toString()),
        );

        return { pools, unreachable, computedAt };
    }
}
