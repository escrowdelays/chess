import { Address } from '@ton/core';

import { buildJoinPayload } from '../chain/contract-wrappers';
import { PoolState } from '../chain/contract-wrappers';
import type { PoolReader, PoolSnapshot } from '../chain/pool-reader';
import { ErrorCode, OracleError } from '../errors';
import type { LichessClient } from '../lichess/types';
import type { LinkingService } from '../links/service';
import type { AccountLink } from '../links/store';
import { checkEligibility, RatingSnapshot } from '../rating/eligibility';
import { AnchorOptions } from '../rating/anchor';
import type { SeatLedger } from './ledger';
import { lichessIdHash } from './lichess-id';

export type PermitDecision =
    | { allowed: true; pool: PoolSnapshot; link: AccountLink; accountHash: bigint; rating: RatingSnapshot }
    | {
          allowed: false;
          code: ErrorCode;
          message: string;
          pool: PoolSnapshot;
          link: AccountLink | null;
          rating: RatingSnapshot | null;
      };

export type IssuedPermit = {
    /** Base64 BOC of the forward payload to attach to the buy-in transfer. */
    payload: string;
    validUntil: number;
    poolAddress: string;
    playerAddress: string;
    lichessId: string;
    username: string;
    currentRating: number;
    referenceRating: number | null;
    /** What the transfer has to carry, so the client does not have to read the pool itself. */
    buyIn: string;
    jettonMasterAddress: string;
};

export type PermitConfig = {
    /**
     * How long a signed permit stays usable. Short by design: the permit is the proof that a
     * rating check passed, and a rating check is only true for as long as the rating is.
     */
    ttlSeconds: number;
    anchorOptions?: AnchorOptions;
};

/**
 * Decides who may enter a pool, and signs that decision.
 *
 * The signature is the whole point of the service: the contract can verify a key, not a rating
 * history, so it accepts a buy-in from anyone holding a permit signed by the oracle the pool
 * was created with. That makes this the only place where the anti-sandbagging rules are
 * actually enforced, and the reason it re-reads both the pool and the account instead of
 * trusting anything the caller says.
 *
 * The pool checks that duplicate the contract — state, deadline, capacity, whitelist, one seat
 * per account — are not redundant. The contract refunds a rejected buy-in, which costs the
 * player two transfers and a confusing round trip; refusing to sign costs them nothing.
 */
export class PermitService {
    constructor(
        private readonly deps: {
            reader: PoolReader;
            links: LinkingService;
            lichess: LichessClient;
            now: () => number;
            oracleKeys: { publicKey: Buffer; secretKey: Buffer };
            /** Records who was cleared for which pool; scoring reads it back after `endsAt`. */
            ledger: SeatLedger;
        },
        private readonly config: PermitConfig,
    ) {}

    async decide(request: { tonAddress: Address; poolAddress: Address }): Promise<PermitDecision> {
        const pool = await this.deps.reader.read(request.poolAddress);
        const now = this.deps.now();

        // A permit signed by a key the pool does not know is not a rejection to report to the
        // player — it means this oracle was pointed at someone else's pool, and no answer it
        // gives about that pool is meaningful.
        const ourKey = BigInt(`0x${this.deps.oracleKeys.publicKey.toString('hex')}`);
        if (pool.config.oraclePublicKey !== ourKey) {
            throw OracleError.rejected(
                ErrorCode.WRONG_ORACLE,
                'This pool was created with a different oracle key, so a permit from here would be refused',
                { pool: request.poolAddress.toString() },
            );
        }

        const reject = (code: ErrorCode, message: string, link: AccountLink | null = null, rating: RatingSnapshot | null = null) =>
            ({ allowed: false, code, message, pool, link, rating }) as const;

        if (pool.state !== PoolState.REGISTRATION) {
            return reject(ErrorCode.POOL_NOT_IN_REGISTRATION, 'This pool is no longer accepting participants');
        }
        if (now >= pool.config.registrationDeadline) {
            return reject(ErrorCode.REGISTRATION_CLOSED, 'Registration for this pool has closed');
        }
        if (pool.participantCount >= pool.config.maxParticipants) {
            return reject(ErrorCode.POOL_FULL, `This pool is full (${pool.config.maxParticipants} participants)`);
        }
        if (pool.config.whitelistEnabled && pool.config.whitelist?.get(request.tonAddress) !== true) {
            return reject(ErrorCode.NOT_WHITELISTED, 'This pool only admits addresses from its whitelist');
        }
        if (pool.participants.has(request.tonAddress)) {
            return reject(ErrorCode.ALREADY_JOINED, 'This wallet has already joined the pool');
        }

        const link = await this.deps.links.linkOf(request.tonAddress);
        if (!link) {
            return reject(ErrorCode.NOT_LINKED, 'This wallet has no Lichess account bound to it yet');
        }

        const accountHash = lichessIdHash(link.lichessId);
        if (this.seatTakenBy(pool, accountHash)) {
            return reject(
                ErrorCode.LICHESS_ID_TAKEN,
                `Lichess account ${link.username} already holds a seat in this pool`,
                link,
            );
        }

        const [user, history] = await Promise.all([
            this.deps.lichess.getUser(link.username),
            this.deps.lichess.getRatingHistory(link.username),
        ]);

        const verdict = checkEligibility({
            user,
            history,
            rules: pool.config.gameRules,
            now,
            anchorOptions: this.config.anchorOptions,
        });

        if (!verdict.eligible) {
            return reject(verdict.code, verdict.message, link, verdict.snapshot);
        }
        return { allowed: true, pool, link, accountHash, rating: verdict.snapshot };
    }

    async issue(request: { tonAddress: Address; poolAddress: Address }): Promise<IssuedPermit> {
        const decision = await this.decide(request);
        if (!decision.allowed) {
            throw OracleError.rejected(decision.code, decision.message, {
                ...(decision.rating
                    ? { currentRating: decision.rating.currentRating, referenceRating: decision.rating.referenceRating }
                    : {}),
            });
        }

        const { pool, link, accountHash, rating } = decision;
        const validUntil = Math.min(this.deps.now() + this.config.ttlSeconds, pool.config.registrationDeadline);

        const payload = buildJoinPayload(
            {
                poolAddress: pool.address,
                playerAddress: request.tonAddress,
                lichessIdHash: accountHash,
                validUntil,
            },
            this.deps.oracleKeys.secretKey,
        );

        // Written before the permit is handed over, not after the buy-in lands: the oracle
        // never sees the buy-in, and a hash on chain cannot be turned back into a login.
        await this.deps.ledger.record({
            poolAddress: pool.address.toRawString(),
            tonAddress: request.tonAddress.toRawString(),
            lichessId: link.lichessId,
            username: link.username,
            issuedAt: this.deps.now(),
        });

        return {
            payload: payload.toBoc().toString('base64'),
            validUntil,
            poolAddress: pool.address.toString(),
            playerAddress: request.tonAddress.toString(),
            lichessId: link.lichessId,
            username: link.username,
            currentRating: rating.currentRating,
            referenceRating: rating.referenceRating,
            buyIn: pool.config.buyIn.toString(),
            jettonMasterAddress: pool.config.jettonMasterAddress.toString(),
        };
    }

    /**
     * The contract answers this from a dedicated index; off chain the roster is already in
     * hand, so a scan costs nothing and needs no extra get method.
     */
    private seatTakenBy(pool: PoolSnapshot, accountHash: bigint): boolean {
        for (const key of pool.participants.keys()) {
            if (pool.participants.get(key)?.lichessIdHash === accountHash) {
                return true;
            }
        }
        return false;
    }
}
