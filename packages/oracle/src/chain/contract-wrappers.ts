/**
 * The single point where the oracle reaches into the contracts package.
 *
 * `packages/contracts/wrappers` is the shared boundary of the project: message layouts,
 * opcodes and the permit signature live there and are owned by the contract track. Routing
 * every import through this one file keeps that dependency visible — if the layout of a
 * message changes, exactly one file in the oracle has to be looked at.
 *
 * Both packages resolve `@ton/core` from the workspace root, so an `Address` built here is
 * the same class as the one the wrappers check with `instanceof`. Installing the oracle
 * outside the workspace would give it a second copy of `@ton/core` and every `storeAddress`
 * in the wrappers would start rejecting perfectly good addresses.
 */

export {
    buildJoinPayload,
    buildScoresDict,
    buildWhitelist,
    gameRulesToCell,
    joinPermitToCell,
    oracleConfigToCell,
    parseGameRules,
    parsePoolConfig,
    parseParticipants,
    participantEntryValue,
    PoolConfigLayoutError,
} from '../../../contracts/wrappers/pool-config';

export type {
    JoinPermit,
    ParticipantEntry,
    GameRules,
    PoolConfigView,
} from '../../../contracts/wrappers/pool-config';

export { ChallengePool } from '../../../contracts/wrappers/ChallengePool';
export type { ParticipantReply, PoolStateReply } from '../../../contracts/wrappers/ChallengePool';

export {
    PerfType,
    PoolErrors,
    PoolOpcodes,
    PoolState,
    RefundReason,
    ScorePoints,
} from '../../../contracts/wrappers/pool-opcodes';

/**
 * Not a contract layout, but a layout with the same problem: the runner signs `ton_proof` for
 * wallets it owns and this service verifies proofs from wallets it does not, so the bytes have to
 * be described once. The lowest package both of them depend on is this one.
 */
export { signTonProof, tonProofMessageHash } from '../../../contracts/wrappers/ton-proof';
export type { SignedTonProof, TonProofMessage } from '../../../contracts/wrappers/ton-proof';
