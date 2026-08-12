import "params"

// Storage layouts for the Challenge Pool and its factory.
//
// Cell budget matters here: a cell holds 1023 bits and 4 refs, so anything that would
// overflow the root is pushed into a child cell. The comments record the bit cost of
// each field, because adding one address to the wrong struct silently breaks the build.

/// Who is allowed to report results, and the key their off-chain permits are signed with.
/// Snapshotted into the pool at creation: rotating the oracle in the factory must not
/// change the rules of a pool that people already paid into.
struct OracleConfig {
    oracleAddress: address      // 267
    oraclePublicKey: uint256    // 256
}                               // 523 bits

/// Which Lichess games count towards the score. Enforced off-chain by the oracle;
/// stored on-chain so that the rules a participant agreed to are a matter of record.
struct GameRules {
    gameLimit: uint16           // first N qualifying games are counted
    perfType: uint8             // PERF_BULLET / PERF_BLITZ / PERF_RAPID
    clockInitial: uint16        // seconds, exact match required
    clockIncrement: uint16      // seconds, exact match required
    minRating: uint16
    maxRating: uint16
    maxRatingDrop: uint16       // allowed gap below the 90-day reference rating
}                               // 104 bits

/// The part of the configuration the creator chooses.
struct PoolTerms {
    buyIn: coins                        // 124
    minParticipants: uint8              // 8
    maxParticipants: uint8              // 8
    registrationDeadline: uint32        // 32
    startsAt: uint32                    // 32
    endsAt: uint32                      // 32
    oracleDeadline: uint32              // 32, counted from endsAt
    quarantinePeriod: uint32            // 32, counted from the results being published
    whitelistEnabled: bool              // 1
    whitelist: map<address, bool>       // 1 + ref
    gameRules: Cell<GameRules>          // ref
}                                       // 302 bits, 2 refs

/// The frozen rules of one pool: the creator's terms plus what the factory pins down.
/// Immutable once written — there is no message that rewrites it.
struct PoolConfig {
    oracle: Cell<OracleConfig>          // ref
    gameRules: Cell<GameRules>          // ref
    jettonMasterAddress: address        // 267
    buyIn: coins                        // 124
    minParticipants: uint8              // 8
    maxParticipants: uint8              // 8
    registrationDeadline: uint32        // 32
    startsAt: uint32                    // 32
    endsAt: uint32                      // 32
    oracleDeadline: uint32              // 32
    quarantinePeriod: uint32            // 32
    whitelistEnabled: bool              // 1
    whitelist: map<address, bool>       // 1 + ref
}                                       // 569 bits, 3 refs

/// Everything that changes over the life of the pool.
struct PoolRuntime {
    /// Learned via TEP-89 discovery right after deployment. Until it is known the pool
    /// cannot tell a real deposit from tokens sent by a counterfeit jetton, so deposits
    /// are refused.
    poolJettonWallet: address?          // 2 or 267
    pot: coins                          // 124, sponsorDeposited + every buyIn still held
    sponsorDeposited: coins             // 124
    /// The pot as it stood the moment the pool was finalized. Shares are computed against
    /// this rather than against `pot`, which shrinks with every claim.
    finalPot: coins                     // 124
    participantCount: uint8             // 8
    disqualifiedCount: uint8            // 8
    /// How many non-disqualified participants hold a non-zero score. Together with
    /// `participantCount` and `disqualifiedCount` this is enough to know how many shares
    /// are still owed without ever walking the roster.
    scoredCount: uint8                  // 8
    /// Shares owed but not yet taken, fixed at finalization and counted down by claims.
    /// While it is above zero the creator cannot sweep what is left in the pot.
    unclaimedShares: uint8              // 8
    totalScorePoints: uint32            // 32, sum over non-disqualified participants
    quarantineUntil: uint32             // 32
    resultsPublishedAt: uint32          // 32
    sponsorClaimed: bool                // 1
    /// Which Lichess accounts already hold a seat. A second index rather than a scan over
    /// `participants`, so that checking "one account, one seat" costs the same whether the
    /// pool holds three players or two hundred.
    takenLichessIds: map<uint256, bool> // 1 + ref
}                                       // <= 770 bits, 1 ref

struct ParticipantEntry {
    /// sha256 of the Lichess username, the on-chain half of the account binding.
    lichessIdHash: uint256              // 256
    buyInPaid: coins                    // 124
    scorePoints: uint32                 // 32
    /// Whether the oracle has already reported this participant's score. Distinct from
    /// `scorePoints != 0`, because a genuine score of zero must not be reportable twice:
    /// results arrive in chunks and a resent chunk would otherwise add points again.
    scoreReported: bool                 // 1
    disqualified: bool                  // 1
    claimed: bool                       // 1
}                                       // 415 bits

/// The first three fields are the pool's identity: they alone determine the contract
/// address, so `(factory, creator, seqno)` is enough for anyone to find a pool without
/// an indexer. Everything after them starts at a fixed default — see buildInitialPoolStorage.
struct PoolStorage {
    factoryAddress: address                         // 267
    creatorAddress: address                         // 267
    poolSeqno: uint32                               // 32
    state: uint8                                    // 8
    config: Cell<PoolConfig>?                       // 1 + ref, null until initialized
    runtime: Cell<PoolRuntime>                      // ref
    participants: map<address, ParticipantEntry>    // 1 + ref
}                                                   // 576 bits, 3 refs

struct FactoryStorage {
    adminAddress: address               // 267
    jettonMasterAddress: address        // 267
    poolsCreated: uint32                // 32
    /// Policy knob rather than a constant: a testnet factory is deployed with 0 so that
    /// a demo does not take three days, a mainnet factory with 72 hours as Lichess asks.
    minQuarantinePeriod: uint32         // 32
    oracle: Cell<OracleConfig>          // ref
    poolCode: cell                      // ref
}                                       // 598 bits, 2 refs

fun PoolStorage.load() {
    return PoolStorage.fromCell(contract.getData())
}

fun PoolStorage.save(self) {
    contract.setData(self.toCell())
}

fun FactoryStorage.load() {
    return FactoryStorage.fromCell(contract.getData())
}

fun FactoryStorage.save(self) {
    contract.setData(self.toCell())
}

/// The exact storage a pool has at the moment of deployment, before InitPool fills it in.
/// The factory uses it to derive the address; the pool's address is the hash of this state,
/// so this function must stay byte-for-byte in sync with its TypeScript twin in
/// wrappers/ChallengePool.ts.
fun buildInitialPoolStorage(factoryAddress: address, creatorAddress: address, poolSeqno: uint32): PoolStorage {
    val emptyRuntime: PoolRuntime = {
        poolJettonWallet: null,
        pot: 0,
        sponsorDeposited: 0,
        finalPot: 0,
        participantCount: 0,
        disqualifiedCount: 0,
        scoredCount: 0,
        unclaimedShares: 0,
        totalScorePoints: 0,
        quarantineUntil: 0,
        resultsPublishedAt: 0,
        sponsorClaimed: false,
        takenLichessIds: [],
    };

    return {
        factoryAddress,
        creatorAddress,
        poolSeqno,
        state: STATE_UNINITIALIZED,
        config: null,
        runtime: emptyRuntime.toCell(),
        participants: [],
    }
}

fun calcDeployedPool(factoryAddress: address, creatorAddress: address, poolSeqno: uint32, poolCode: cell): AutoDeployAddress {
    return {
        stateInit: {
            code: poolCode,
            data: buildInitialPoolStorage(factoryAddress, creatorAddress, poolSeqno).toCell()
        }
    }
}
