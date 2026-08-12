// Pool error codes live in the 1000+ range so they never collide with the jetton
// codes (73..709) that the same test suite also observes.
//
// Two distinct families below:
//
//   ERR_*    thrown, the transaction reverts. Used only where nothing of value is
//            at stake in the incoming message, or where the sender is provably hostile.
//
//   REFUND_* NOT thrown. A jetton transfer notification cannot be rolled back — by the
//            time the pool sees it, the tokens already sit in the pool's jetton wallet.
//            Throwing would strand them there forever, so a rejected deposit is instead
//            sent back and the reason is emitted as a log.

const ERR_NOT_FROM_FACTORY = 1001
const ERR_ALREADY_INITIALIZED = 1002
const ERR_NOT_INITIALIZED = 1003
const ERR_WRONG_STATE = 1004
const ERR_NOT_FROM_CREATOR = 1005
const ERR_NOT_FROM_ORACLE = 1006
const ERR_UNKNOWN_JETTON_SENDER = 1007
const ERR_UNKNOWN_PARTICIPANT = 1008
const ERR_SCORE_ALREADY_SET = 1009
const ERR_SCORE_TOO_HIGH = 1010
const ERR_NOTHING_TO_CLAIM = 1011
const ERR_INVALID_CONFIG = 1012
const ERR_TOO_EARLY = 1013
const ERR_PARTICIPANTS_PRESENT = 1014
const ERR_NOT_FROM_JETTON_MASTER = 1015
const ERR_WALLET_ALREADY_KNOWN = 1016
const ERR_QUARANTINE_TOO_SHORT = 1017
const ERR_NOT_FROM_ADMIN = 1018
const ERR_ALREADY_DISQUALIFIED = 1019

const REFUND_WRONG_STATE = 1
const REFUND_REGISTRATION_CLOSED = 2
const REFUND_WRONG_AMOUNT = 3
const REFUND_POOL_FULL = 4
const REFUND_ALREADY_JOINED = 5
const REFUND_NOT_WHITELISTED = 6
const REFUND_BAD_PERMIT = 7
const REFUND_LICHESS_ID_TAKEN = 8
const REFUND_UNKNOWN_PAYLOAD = 9
const REFUND_NOT_CREATOR = 10
