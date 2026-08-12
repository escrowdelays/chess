// Challenge Pool — one asynchronous tournament held over public Lichess matchmaking.
// See docs/SPEC.md for the mechanics: creation, deposits, the time-driven transitions,
// the score the oracle publishes, quarantine, and shares proportional to score points.

import "../shared/jetton-messages"
import "errors"
import "params"
import "storage"
import "messages"

contract ChallengePool {
    incomingMessages: AllowedMessageToPool
    storage: PoolStorage
}

type AllowedMessageToPool =
    | InitPool
    | PokeState
    | CancelPool
    | Claim
    | SubmitResults
    | DisqualifyPlayer
    | TransferNotificationForRecipient
    | ResponseWalletAddress

/// Orders the pool's own jetton wallet to pay someone.
///
/// `sendExcessesTo` is the recipient rather than the pool: the pool has no use for the
/// leftover TON and returning it to the caller keeps a claim close to free.
fun sendJettonsTo(
    poolJettonWallet: address,
    recipient: address,
    jettonAmount: coins,
    queryId: uint64,
    tonValue: coins,
    sendMode: int,
) {
    val transferMsg = createMessage({
        bounce: BounceMode.NoBounce,
        dest: poolJettonWallet,
        value: tonValue,
        body: AskToTransfer {
            queryId: queryId,
            jettonAmount: jettonAmount,
            transferRecipient: recipient,
            sendExcessesTo: recipient,
            customPayload: null,
            forwardTonAmount: 0,
            // a jetton wallet rejects a zero-length forward payload, so store one zero bit
            forwardPayload: beginCell().storeUint(0, 1).endCell().beginParse(),
        }
    });
    transferMsg.send(sendMode);
}

/// Sends a rejected deposit back and says why.
///
/// The reason travels as an external log instead of a forward payload: delivering a payload
/// would require paying forward TON out of the pool's balance, and the depositor learns
/// nothing they could act on anyway. Indexers and tests read the log.
fun refundDeposit(
    poolJettonWallet: address,
    depositor: address,
    jettonAmount: coins,
    queryId: uint64,
    reason: uint16,
) {
    val logMsg = createExternalLogMessage({
        dest: ExtOutLogBucket { topic: LOG_TOPIC_DEPOSIT_REFUNDED },
        body: RefundLog {
            reason: reason,
            depositor: depositor,
            jettonAmount: jettonAmount,
        }
    });
    logMsg.send(SEND_MODE_REGULAR);

    // Paid for out of what the depositor attached, never out of the pool's balance:
    // otherwise a stream of bad deposits would drain the gas the pool needs to finish.
    sendJettonsTo(
        poolJettonWallet,
        depositor,
        jettonAmount,
        queryId,
        0,
        SEND_MODE_CARRY_ALL_REMAINING_MESSAGE_VALUE | SEND_MODE_IGNORE_ERRORS,
    );
}

fun validatePoolConfig(config: PoolConfig) {
    assert (config.minParticipants >= MIN_PARTICIPANTS_ALLOWED) throw ERR_INVALID_CONFIG;
    assert (config.maxParticipants >= config.minParticipants) throw ERR_INVALID_CONFIG;
    // No check against MAX_PARTICIPANTS_HARD_CAP: it equals the uint8 ceiling of the field
    // itself, so a larger roster cannot even be expressed in the message. The constant is
    // kept for clients, which need to know the bound before they build the terms.
    assert (config.registrationDeadline <= config.startsAt) throw ERR_INVALID_CONFIG;
    assert (config.startsAt < config.endsAt) throw ERR_INVALID_CONFIG;
    assert (config.startsAt > blockchain.now()) throw ERR_INVALID_CONFIG;
    assert (config.oracleDeadline >= MIN_ORACLE_DEADLINE) throw ERR_INVALID_CONFIG;

    val rules = config.gameRules.load();
    assert (rules.gameLimit > 0) throw ERR_INVALID_CONFIG;
    assert (rules.clockInitial > 0) throw ERR_INVALID_CONFIG;
    assert (rules.minRating <= rules.maxRating) throw ERR_INVALID_CONFIG;
    assert (rules.perfType >= PERF_BULLET) throw ERR_INVALID_CONFIG;
    assert (rules.perfType <= PERF_RAPID) throw ERR_INVALID_CONFIG;
}

fun onInternalMessage(in: InMessage) {
    val msg = lazy AllowedMessageToPool.fromSlice(in.body);

    match (msg) {
        InitPool => {
            var storage = PoolStorage.load();
            assert (in.senderAddress == storage.factoryAddress) throw ERR_NOT_FROM_FACTORY;
            assert (storage.state == STATE_UNINITIALIZED) throw ERR_ALREADY_INITIALIZED;

            val config = msg.config.load();
            validatePoolConfig(config);

            storage.config = msg.config;
            storage.state = STATE_REGISTRATION;
            storage.save();

            // Ask the jetton master which wallet will hold this pool's money. Until the
            // answer arrives the pool cannot distinguish a real deposit from tokens minted
            // by a counterfeit jetton, so deposits are refused in the meantime.
            val discoveryMsg = createMessage({
                bounce: BounceMode.NoBounce,
                dest: config.jettonMasterAddress,
                value: WALLET_DISCOVERY_VALUE,
                body: RequestWalletAddress {
                    queryId: msg.queryId,
                    ownerAddress: contract.getAddress(),
                    includeOwnerAddress: false,
                }
            });
            discoveryMsg.send(SEND_MODE_PAY_FEES_SEPARATELY);
        }

        ResponseWalletAddress => {
            var storage = PoolStorage.load();
            assert (storage.state != STATE_UNINITIALIZED) throw ERR_NOT_INITIALIZED;

            val config = storage.config!.load();
            assert (in.senderAddress == config.jettonMasterAddress) throw ERR_NOT_FROM_JETTON_MASTER;

            var runtime = storage.runtime.load();
            // Accepted once and only once: a jetton master that answers twice must not be
            // able to redirect a funded pool's money to a wallet of its choosing.
            assert (runtime.poolJettonWallet == null) throw ERR_WALLET_ALREADY_KNOWN;

            runtime.poolJettonWallet = msg.jettonWalletAddress;
            storage.runtime = runtime.toCell();
            storage.save();
        }

        TransferNotificationForRecipient => {
            var storage = PoolStorage.load();
            assert (storage.state != STATE_UNINITIALIZED) throw ERR_NOT_INITIALIZED;

            var runtime = storage.runtime.load();
            val poolWallet = runtime.poolJettonWallet;
            // The one check that must throw rather than refund: if this is not our wallet,
            // the "tokens" may be a worthless forgery and refunding would be theatre.
            assert (poolWallet != null) throw ERR_UNKNOWN_JETTON_SENDER;
            assert (in.senderAddress == poolWallet!) throw ERR_UNKNOWN_JETTON_SENDER;

            val depositor = msg.transferInitiator;
            if (depositor == null) {
                // Minted straight to the pool: there is no sender to refund, so the tokens
                // simply join the prize fund.
                runtime.pot += msg.jettonAmount;
                runtime.sponsorDeposited += msg.jettonAmount;
                storage.runtime = runtime.toCell();
                storage.save();
                return;
            }

            var payload = msg.forwardPayload;
            if (payload.remainingBitsCount() < 32) {
                refundDeposit(poolWallet!, depositor!, msg.jettonAmount, msg.queryId, REFUND_UNKNOWN_PAYLOAD);
                return;
            }

            val opcode = payload.loadUint(32);
            val config = storage.config!.load();
            val nowAt = blockchain.now();

            if (opcode == OP_SPONSOR) {
                if (storage.state != STATE_REGISTRATION) {
                    refundDeposit(poolWallet!, depositor!, msg.jettonAmount, msg.queryId, REFUND_WRONG_STATE);
                    return;
                }
                // Only the creator may sponsor. Refunds on cancellation pay the sponsor back,
                // and tracking an arbitrary number of sponsors would need a second registry.
                if (depositor! != storage.creatorAddress) {
                    refundDeposit(poolWallet!, depositor!, msg.jettonAmount, msg.queryId, REFUND_NOT_CREATOR);
                    return;
                }

                runtime.sponsorDeposited += msg.jettonAmount;
                runtime.pot += msg.jettonAmount;
                storage.runtime = runtime.toCell();
                storage.save();
                return;
            }

            if (opcode != OP_JOIN_POOL) {
                refundDeposit(poolWallet!, depositor!, msg.jettonAmount, msg.queryId, REFUND_UNKNOWN_PAYLOAD);
                return;
            }

            if (storage.state != STATE_REGISTRATION) {
                refundDeposit(poolWallet!, depositor!, msg.jettonAmount, msg.queryId, REFUND_WRONG_STATE);
                return;
            }
            if (nowAt >= config.registrationDeadline) {
                refundDeposit(poolWallet!, depositor!, msg.jettonAmount, msg.queryId, REFUND_REGISTRATION_CLOSED);
                return;
            }
            // Exactly the buy-in: an unequal stake would break the "every point costs the
            // same" property the payout formula rests on.
            if (msg.jettonAmount != config.buyIn) {
                refundDeposit(poolWallet!, depositor!, msg.jettonAmount, msg.queryId, REFUND_WRONG_AMOUNT);
                return;
            }
            if (runtime.participantCount >= config.maxParticipants) {
                refundDeposit(poolWallet!, depositor!, msg.jettonAmount, msg.queryId, REFUND_POOL_FULL);
                return;
            }
            if (storage.participants.exists(depositor!)) {
                refundDeposit(poolWallet!, depositor!, msg.jettonAmount, msg.queryId, REFUND_ALREADY_JOINED);
                return;
            }
            if (config.whitelistEnabled) {
                if (!config.whitelist.exists(depositor!)) {
                    refundDeposit(poolWallet!, depositor!, msg.jettonAmount, msg.queryId, REFUND_NOT_WHITELISTED);
                    return;
                }
            }
            if (payload.remainingRefsCount() < 1) {
                refundDeposit(poolWallet!, depositor!, msg.jettonAmount, msg.queryId, REFUND_BAD_PERMIT);
                return;
            }

            val signed = SignedJoinPermit.fromCell(payload.loadRef());
            val permit = signed.permit.load();
            val oracle = config.oracle.load();

            if (!isSignatureValid(signed.permit.hash(), signed.signature as slice, oracle.oraclePublicKey)) {
                refundDeposit(poolWallet!, depositor!, msg.jettonAmount, msg.queryId, REFUND_BAD_PERMIT);
                return;
            }
            // A permit names one pool, one player and an expiry. Without all three, a single
            // rating check would unlock every pool for everyone, forever.
            if (permit.poolAddress != contract.getAddress()) {
                refundDeposit(poolWallet!, depositor!, msg.jettonAmount, msg.queryId, REFUND_BAD_PERMIT);
                return;
            }
            if (permit.playerAddress != depositor!) {
                refundDeposit(poolWallet!, depositor!, msg.jettonAmount, msg.queryId, REFUND_BAD_PERMIT);
                return;
            }
            if (permit.validUntil < nowAt) {
                refundDeposit(poolWallet!, depositor!, msg.jettonAmount, msg.queryId, REFUND_BAD_PERMIT);
                return;
            }

            // One Lichess account, one seat: the obvious Sybil route is to enter the same
            // pool several times from different TON wallets. Answered from a dedicated
            // index, so the check costs the same on a pool of three and a pool of two
            // hundred — a scan over the roster would make the last seat the priciest.
            if (runtime.takenLichessIds.exists(permit.lichessIdHash)) {
                refundDeposit(poolWallet!, depositor!, msg.jettonAmount, msg.queryId, REFUND_LICHESS_ID_TAKEN);
                return;
            }

            runtime.takenLichessIds.set(permit.lichessIdHash, true);
            storage.participants.set(depositor!, {
                lichessIdHash: permit.lichessIdHash,
                buyInPaid: msg.jettonAmount,
                scorePoints: 0,
                scoreReported: false,
                disqualified: false,
                claimed: false,
            });
            runtime.participantCount += 1;
            runtime.pot += msg.jettonAmount;
            storage.runtime = runtime.toCell();
            storage.save();
        }

        PokeState => {
            var storage = PoolStorage.load();
            assert (storage.state != STATE_UNINITIALIZED) throw ERR_NOT_INITIALIZED;

            val config = storage.config!.load();
            val runtime = storage.runtime.load();
            val nowAt = blockchain.now();

            if (storage.state == STATE_REGISTRATION) {
                assert (nowAt >= config.startsAt) throw ERR_TOO_EARLY;
                storage.state = runtime.participantCount >= config.minParticipants
                    ? STATE_RUNNING
                    : STATE_CANCELLED;
                storage.save();
                return;
            }

            if (storage.state == STATE_RUNNING) {
                assert (nowAt >= config.endsAt) throw ERR_TOO_EARLY;
                storage.state = STATE_AWAITING_RESULTS;
                storage.save();
                return;
            }

            if (storage.state == STATE_AWAITING_RESULTS) {
                // The oracle went quiet. Nobody's money may be held hostage by a service
                // that stopped answering, so the pool unwinds itself.
                assert (nowAt >= config.endsAt + config.oracleDeadline) throw ERR_TOO_EARLY;
                storage.state = STATE_CANCELLED;
                storage.save();
                return;
            }

            if (storage.state == STATE_QUARANTINE) {
                assert (nowAt >= runtime.quarantineUntil) throw ERR_TOO_EARLY;

                var finalized = runtime;
                // Freeze the two numbers every share is computed from. `pot` cannot serve as
                // the divisor's partner because it shrinks with every claim, and the count
                // of outstanding shares tells the creator's sweep when nobody is owed
                // anything anymore.
                finalized.finalPot = finalized.pot;
                finalized.unclaimedShares = finalized.totalScorePoints > 0
                    ? finalized.scoredCount
                    : finalized.participantCount - finalized.disqualifiedCount;

                storage.runtime = finalized.toCell();
                storage.state = STATE_FINALIZED;
                storage.save();
                return;
            }

            throw ERR_WRONG_STATE;
        }

        SubmitResults => {
            var storage = PoolStorage.load();
            assert (storage.state != STATE_UNINITIALIZED) throw ERR_NOT_INITIALIZED;

            val config = storage.config!.load();
            val oracle = config.oracle.load();
            assert (in.senderAddress == oracle.oracleAddress) throw ERR_NOT_FROM_ORACLE;
            // Before endsAt there is nothing to report, and once the pool has moved on the
            // report is void: a score arriving after the pool self-cancelled must not
            // resurrect it. The one race left is benign — an oracle that reports late but
            // before anyone pokes is still accepted, which is better than losing the report.
            assert (storage.state == STATE_AWAITING_RESULTS) throw ERR_WRONG_STATE;

            var runtime = storage.runtime.load();
            val rules = config.gameRules.load();
            val maxScorePoints = rules.gameLimit * SCORE_POINTS_WIN;

            var cursor = msg.scores.findFirst();
            while (cursor.isFound) {
                val player = cursor.getKey();
                val points = cursor.loadValue();

                // An address nobody in this pool holds means the report was built against
                // the wrong roster, so the whole chunk goes. Skipping the line quietly
                // would mean accepting a table we already know to be wrong.
                val found = storage.participants.get(player);
                assert (found.isFound) throw ERR_UNKNOWN_PARTICIPANT;

                var entry = found.loadValue();
                assert (!entry.scoreReported) throw ERR_SCORE_ALREADY_SET;
                // A score above two points per game is impossible under the pool's own
                // rules, so it is a bug in the oracle rather than a result.
                assert (points <= maxScorePoints) throw ERR_SCORE_TOO_HIGH;

                entry.scorePoints = points;
                entry.scoreReported = true;
                storage.participants.set(player, entry);

                runtime.totalScorePoints += points;
                if (points > 0) {
                    runtime.scoredCount += 1;
                }

                cursor = msg.scores.iterateNext(cursor);
            }

            // Participants left out of the report keep their zero: not playing is a legal
            // outcome, and it costs the buy-in rather than the right to be paid.
            if (msg.isFinal) {
                val nowAt = blockchain.now();
                runtime.resultsPublishedAt = nowAt;
                runtime.quarantineUntil = nowAt + config.quarantinePeriod;
                storage.state = STATE_QUARANTINE;
            }
            // Until then the report is unfinished: if the oracle abandons it halfway, the
            // pool is still in AwaitingResults and oracleDeadline unwinds it.

            storage.runtime = runtime.toCell();
            storage.save();
        }

        DisqualifyPlayer => {
            var storage = PoolStorage.load();
            assert (storage.state != STATE_UNINITIALIZED) throw ERR_NOT_INITIALIZED;

            val config = storage.config!.load();
            val oracle = config.oracle.load();
            assert (in.senderAddress == oracle.oracleAddress) throw ERR_NOT_FROM_ORACLE;
            // Quarantine and nowhere else. Earlier there is no score to void; later somebody
            // may already have been paid, and taking a share back is not possible.
            assert (storage.state == STATE_QUARANTINE) throw ERR_WRONG_STATE;

            val found = storage.participants.get(msg.playerAddress);
            assert (found.isFound) throw ERR_UNKNOWN_PARTICIPANT;

            var entry = found.loadValue();
            assert (!entry.disqualified) throw ERR_ALREADY_DISQUALIFIED;

            var runtime = storage.runtime.load();
            runtime.totalScorePoints -= entry.scorePoints;
            if (entry.scorePoints > 0) {
                runtime.scoredCount -= 1;
            }
            runtime.disqualifiedCount += 1;

            // The buy-in stays in the pot. Nothing is transferred anywhere: the honest
            // players' shares grow by exactly what the cheater paid in, because the same
            // pot is now divided by fewer points.
            entry.scorePoints = 0;
            entry.disqualified = true;
            storage.participants.set(msg.playerAddress, entry);

            storage.runtime = runtime.toCell();
            storage.save();
        }

        CancelPool => {
            var storage = PoolStorage.load();
            assert (in.senderAddress == storage.creatorAddress) throw ERR_NOT_FROM_CREATOR;
            assert (storage.state == STATE_REGISTRATION) throw ERR_WRONG_STATE;

            val runtime = storage.runtime.load();
            // Calling off a pool people have already paid into would be a rug, so the
            // creator's escape hatch closes the moment the first participant joins.
            assert (runtime.participantCount == 0) throw ERR_PARTICIPANTS_PRESENT;

            storage.state = STATE_CANCELLED;
            storage.save();
        }

        Claim => {
            var storage = PoolStorage.load();
            // The only two states that pay. Registration, Running, AwaitingResults and
            // Quarantine all hold the money: quarantine exists precisely so that a score
            // can be published without the money moving yet.
            assert (storage.state == STATE_CANCELLED || storage.state == STATE_FINALIZED) throw ERR_WRONG_STATE;

            var runtime = storage.runtime.load();
            val claimant = in.senderAddress;
            var amount: coins = 0;

            val found = storage.participants.get(claimant);

            if (storage.state == STATE_CANCELLED) {
                // The creator may also be a participant, so both refunds are summed rather
                // than treated as alternatives.
                if (claimant == storage.creatorAddress) {
                    if (!runtime.sponsorClaimed) {
                        amount += runtime.sponsorDeposited;
                        runtime.sponsorClaimed = true;
                    }
                }

                if (found.isFound) {
                    var entry = found.loadValue();
                    if (!entry.claimed) {
                        amount += entry.buyInPaid;
                        entry.claimed = true;
                        storage.participants.set(claimant, entry);
                    }
                }
            } else {
                if (found.isFound) {
                    var entry = found.loadValue();
                    if (!entry.claimed && !entry.disqualified) {
                        if (runtime.totalScorePoints == 0) {
                            // Nobody scored, so there is nothing to divide proportionally:
                            // every honest participant takes back what they paid. This branch
                            // is checked before the formula, never inside it, because the
                            // formula would divide by zero.
                            amount += entry.buyInPaid;
                            entry.claimed = true;
                            runtime.unclaimedShares -= 1;
                            storage.participants.set(claimant, entry);
                        } else if (entry.scorePoints > 0) {
                            // §4 of the spec: every point is worth the same, floor(Pot × SP / totalSP).
                            amount += mulDivFloor(runtime.finalPot, entry.scorePoints, runtime.totalScorePoints);
                            entry.claimed = true;
                            runtime.unclaimedShares -= 1;
                            storage.participants.set(claimant, entry);
                        }
                        // A participant who scored nothing while others did has a share of
                        // zero and nothing to claim: the buy-in stays in the pot.
                    }
                }

                if (claimant == storage.creatorAddress) {
                    if (!runtime.sponsorClaimed && runtime.totalScorePoints == 0) {
                        // What the honest participants' refunds leave behind: the sponsor
                        // deposit plus the buy-in of everyone disqualified. Closed form
                        // rather than a scan, because every participant paid the same buy-in
                        // by construction — an unequal one is refunded on arrival.
                        val config = storage.config!.load();
                        amount += runtime.sponsorDeposited + config.buyIn * runtime.disqualifiedCount;
                        runtime.sponsorClaimed = true;
                    }

                    if (runtime.unclaimedShares == 0) {
                        // Nobody is owed a share anymore, so what is left is the remainder of
                        // the floor division — under one minimal unit per participant. Only
                        // then: sweeping earlier would take money that still belongs to
                        // someone. An assignment rather than an addition because this is the
                        // whole of the rest, including anything counted above.
                        amount = runtime.pot;
                    }
                }
            }

            assert (amount > 0) throw ERR_NOTHING_TO_CLAIM;

            runtime.pot -= amount;
            storage.runtime = runtime.toCell();
            storage.save();

            sendJettonsTo(
                runtime.poolJettonWallet!,
                claimant,
                amount,
                msg.queryId,
                0,
                SEND_MODE_CARRY_ALL_REMAINING_MESSAGE_VALUE,
            );
        }

        else => {
            assert (in.body.isEmpty()) throw ERR_WRONG_STATE
        }
    }
}

struct PoolStateReply {
    state: uint8
    participantCount: uint8
    disqualifiedCount: uint8
    scoredCount: uint8
    unclaimedShares: uint8
    pot: coins
    sponsorDeposited: coins
    finalPot: coins
    totalScorePoints: uint32
    quarantineUntil: uint32
    resultsPublishedAt: uint32
    sponsorClaimed: bool
    poolJettonWallet: address?
    creatorAddress: address
    factoryAddress: address
    poolSeqno: uint32
}

get fun get_pool_state(): PoolStateReply {
    val storage = PoolStorage.load();
    val runtime = storage.runtime.load();

    return {
        state: storage.state,
        participantCount: runtime.participantCount,
        disqualifiedCount: runtime.disqualifiedCount,
        scoredCount: runtime.scoredCount,
        unclaimedShares: runtime.unclaimedShares,
        pot: runtime.pot,
        sponsorDeposited: runtime.sponsorDeposited,
        finalPot: runtime.finalPot,
        totalScorePoints: runtime.totalScorePoints,
        quarantineUntil: runtime.quarantineUntil,
        resultsPublishedAt: runtime.resultsPublishedAt,
        sponsorClaimed: runtime.sponsorClaimed,
        poolJettonWallet: runtime.poolJettonWallet,
        creatorAddress: storage.creatorAddress,
        factoryAddress: storage.factoryAddress,
        poolSeqno: storage.poolSeqno,
    }
}

get fun get_pool_config(): Cell<PoolConfig> {
    val storage = PoolStorage.load();
    assert (storage.state != STATE_UNINITIALIZED) throw ERR_NOT_INITIALIZED;
    return storage.config!
}

struct ParticipantReply {
    found: bool
    lichessIdHash: uint256
    buyInPaid: coins
    scorePoints: uint32
    scoreReported: bool
    disqualified: bool
    claimed: bool
}

get fun get_participant(playerAddress: address): ParticipantReply {
    val storage = PoolStorage.load();
    val found = storage.participants.get(playerAddress);

    if (!found.isFound) {
        return {
            found: false,
            lichessIdHash: 0,
            buyInPaid: 0,
            scorePoints: 0,
            scoreReported: false,
            disqualified: false,
            claimed: false,
        }
    }

    val entry = found.loadValue();
    return {
        found: true,
        lichessIdHash: entry.lichessIdHash,
        buyInPaid: entry.buyInPaid,
        scorePoints: entry.scorePoints,
        scoreReported: entry.scoreReported,
        disqualified: entry.disqualified,
        claimed: entry.claimed,
    }
}

/// Raw participant dictionary, for clients that want the whole roster in one call.
get fun get_participants(): cell? {
    val storage = PoolStorage.load();
    return storage.participants.toLowLevelDict()
}
