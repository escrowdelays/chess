import "storage"

// Message layouts for the Challenge Pool and its factory.
// Opcodes are mirrored in wrappers/pool-opcodes.ts.

// --- factory ---

/// Creator -> factory. `poolSeqno` is chosen by the creator, which lets a client derive
/// the pool address before the pool exists. Reusing a seqno is harmless: the deploy lands
/// on the already-deployed pool, which refuses a second InitPool.
struct (0x1a5c0101) CreatePool {
    queryId: uint64
    poolSeqno: uint32
    terms: Cell<PoolTerms>
}

struct (0x1a5c0102) SetOracle {
    queryId: uint64
    oracle: Cell<OracleConfig>
}

struct (0x1a5c0103) SetPoolCode {
    queryId: uint64
    poolCode: cell
}

struct (0x1a5c0104) SetFactoryAdmin {
    queryId: uint64
    newAdminAddress: address
}

// --- pool ---

/// Factory -> pool, delivered together with the deploy. Accepted exactly once.
struct (0x1a5c0001) InitPool {
    queryId: uint64
    config: Cell<PoolConfig>
}

/// Anyone -> pool: "a deadline has passed, catch up". A contract cannot wake itself, so
/// every time-driven transition needs someone to poke it. Whoever pokes gains nothing,
/// which is why it is permissionless: any participant is motivated to do it.
struct (0x1a5c0002) PokeState {
    queryId: uint64
}

/// Creator -> pool. Only while nobody has joined; cancelling a pool people already paid
/// into would be a rug.
struct (0x1a5c0003) CancelPool {
    queryId: uint64
}

/// Participant or creator -> pool. Pull-based by design: the pool never pushes money out
/// on its own, so one hostile recipient cannot stall everyone else's withdrawal.
struct (0x1a5c0004) Claim {
    queryId: uint64
}

/// Oracle -> pool, one chunk of the final table.
///
/// A roster of 255 cannot travel inline: a cell holds 1023 bits and one line costs 267 bits
/// of address plus 32 of score, so three lines fill the root. Hence a dictionary in a ref,
/// and hence chunks — the oracle sends as many messages as it likes and closes the report
/// with `isFinal`. Because the pool walks the chunk rather than the roster, the oracle picks
/// the size and the gas a report costs is bounded by the sender.
struct (0x1a5c0005) SubmitResults {
    queryId: uint64
    scores: map<address, uint32>    // 1 + ref
    isFinal: bool                   // the chunk that closes the report and starts quarantine
}

/// Oracle -> pool, during quarantine only: Lichess flagged the account as a ToS violation.
/// Voids the score; the buy-in stays in the pot, which is what makes cheating expensive for
/// the cheater and profitable for everyone else.
struct (0x1a5c0006) DisqualifyPlayer {
    queryId: uint64
    playerAddress: address
}

// --- jetton transfer forward payloads ---

/// What the oracle signs to let a player in. Signed off-chain, so joining costs one
/// transaction rather than a round trip through the oracle's wallet.
///
/// `poolAddress` binds the permit to one pool and `validUntil` limits how long a stale
/// rating check stays usable — without those, one permit would open every pool forever.
struct JoinPermit {
    poolAddress: address        // 267
    playerAddress: address      // 267
    lichessIdHash: uint256      // 256
    validUntil: uint32          // 32
}                               // 822 bits

struct SignedJoinPermit {
    signature: bits512
    permit: Cell<JoinPermit>
}

/// Forward payloads are parsed by hand rather than through a union, because a deposit with
/// a payload the pool cannot read must be refunded, not thrown away — and a failed
/// `fromSlice` would take the whole transaction down with the tokens already moved.
///
/// Layout of both payloads: a 32-bit opcode, then for OP_JOIN_POOL a single ref holding
/// a SignedJoinPermit. One ref keeps the payload small enough to sit inside the transfer
/// body's root cell, which has under 150 bits to spare.
const OP_JOIN_POOL = 0x6a6f696e   // "join"
const OP_SPONSOR = 0x73706f6e     // "spon"

/// Emitted when a deposit is sent back, so that indexers and tests can tell a rejected
/// buy-in from a successful one without guessing.
struct RefundLog {
    reason: uint16
    depositor: address
    jettonAmount: coins
}
