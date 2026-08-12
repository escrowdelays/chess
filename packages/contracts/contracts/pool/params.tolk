// Protocol-wide constants for the Challenge Pool. Mirrored in wrappers/pool-opcodes.ts.

// --- pool states, see docs/SPEC.md §1 ---

const STATE_UNINITIALIZED = 0
const STATE_REGISTRATION = 1
const STATE_RUNNING = 2
const STATE_AWAITING_RESULTS = 3
const STATE_QUARANTINE = 4
const STATE_FINALIZED = 5
const STATE_CANCELLED = 6

// --- Lichess performance categories ---

const PERF_BULLET = 1
const PERF_BLITZ = 2
const PERF_RAPID = 3

// --- configuration bounds enforced on pool creation ---

/// Upper bound on the roster. The number itself is `participantCount`'s uint8 ceiling:
/// no single message iterates the registry, so the cost of a join does not grow with the
/// pool's size and nothing below this bound is expensive. Going higher means widening
/// participantCount to uint16 and splitting result reporting into chunks.
const MAX_PARTICIPANTS_HARD_CAP = 255

/// A pool of one has nothing to distribute.
const MIN_PARTICIPANTS_ALLOWED = 2

/// Below this the oracle has no realistic chance to report, and the pool would
/// self-cancel even when everyone played honestly.
const MIN_ORACLE_DEADLINE = 3600

/// Score points use a doubled scale so that a draw is an integer: win 2, draw 1.
const SCORE_POINTS_WIN = 2
const SCORE_POINTS_DRAW = 1

// --- TON amounts ---

/// Attached to a jetton transfer the pool initiates itself (refund or payout)
/// when the caller did not supply value to carry.
const POOL_JETTON_SEND_VALUE = ton("0.05")

/// Attached to the TEP-89 wallet address discovery request.
const WALLET_DISCOVERY_VALUE = ton("0.05")

// --- external log topics, for indexers and tests ---

const LOG_TOPIC_DEPOSIT_REFUNDED = 0x01
