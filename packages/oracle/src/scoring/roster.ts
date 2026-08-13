import { Address } from '@ton/core';

import type { PoolSnapshot } from '../chain/pool-reader';
import type { LinkStore } from '../links/store';
import type { SeatLedger } from '../permits/ledger';
import { lichessIdHash } from '../permits/lichess-id';

export type ResolvedSeat = {
    address: Address;
    lichessId: string;
    username: string;
    /** True once the pool has a score for this wallet; a second report would be refused. */
    scoreReported: boolean;
    disqualified: boolean;
};

export type UnresolvedSeat = {
    address: Address;
    lichessIdHash: bigint;
    scoreReported: boolean;
};

export type Roster = {
    seats: ResolvedSeat[];
    /** Wallets whose account the oracle can no longer name. They score zero; see below. */
    unresolved: UnresolvedSeat[];
    /** Every account in the pool, for §3.1's "the opponent is not a participant" rule. */
    lichessIds: Set<string>;
};

/**
 * Turns the pool's registry of account hashes back into names.
 *
 * `sha256` does not run backwards, so the hash on chain can only be matched against candidate
 * logins the service already knows. Three sources are tried, in decreasing order of how
 * directly they answer the question, and each candidate is accepted only if it hashes to what
 * the pool stored — the pool is the record of who actually paid, everything here is a hint:
 *
 *  1. the permit this oracle signed for that wallet in that pool;
 *  2. the account currently bound to the wallet;
 *  3. any account bound to any wallet whose hash matches, which recovers a player who moved
 *     their Lichess account to a different wallet after joining.
 *
 * A wallet that survives all three unnamed is reported with zero points rather than skipped.
 * Skipping would leave it unscored, and an unscored participant is indistinguishable from one
 * who played nothing — except that the report would quietly not be about them.
 */
export class RosterResolver {
    constructor(
        private readonly deps: {
            links: LinkStore;
            ledger: SeatLedger;
        },
    ) {}

    async resolve(pool: PoolSnapshot): Promise<Roster> {
        const poolKey = pool.address.toRawString();
        const promised = new Map<string, { lichessId: string; username: string }>();
        for (const seat of await this.deps.ledger.seatsOf(poolKey)) {
            promised.set(seat.tonAddress, { lichessId: seat.lichessId, username: seat.username });
        }

        const links = await this.deps.links.list();
        const byWallet = new Map(links.map((link) => [link.tonAddress, link]));
        const byHash = new Map(links.map((link) => [lichessIdHash(link.lichessId), link]));

        const seats: ResolvedSeat[] = [];
        const unresolved: UnresolvedSeat[] = [];

        for (const address of pool.participants.keys()) {
            const entry = pool.participants.get(address)!;
            const wallet = address.toRawString();

            const candidates = [promised.get(wallet), byWallet.get(wallet), byHash.get(entry.lichessIdHash)];
            const named = candidates.find(
                (candidate) => candidate && lichessIdHash(candidate.lichessId) === entry.lichessIdHash,
            );

            if (named) {
                seats.push({
                    address,
                    lichessId: named.lichessId.toLowerCase(),
                    username: named.username,
                    scoreReported: entry.scoreReported,
                    disqualified: entry.disqualified,
                });
            } else {
                unresolved.push({
                    address,
                    lichessIdHash: entry.lichessIdHash,
                    scoreReported: entry.scoreReported,
                });
            }
        }

        return { seats, unresolved, lichessIds: new Set(seats.map((seat) => seat.lichessId)) };
    }
}
