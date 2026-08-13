/**
 * The single point where the web app reaches into the contracts package.
 *
 * `packages/contracts/wrappers` is the shared boundary of the project, and the app depends on
 * it for more than convenience: a pool's address is the hash of the cell `buildInitialPoolStorage`
 * writes, so the address this app shows before a pool exists is only right for as long as the
 * two agree. Importing the TypeScript source rather than a copy is what keeps them agreeing.
 *
 * The oracle keeps the same file for the same reason — when a message layout changes, exactly
 * one file per package has to be looked at.
 */

export {
    buildInitialPoolStorage,
    ChallengePool,
} from '../../../contracts/wrappers/ChallengePool';
export type { ParticipantReply, PoolIdentity, PoolStateReply } from '../../../contracts/wrappers/ChallengePool';

export { PoolFactory } from '../../../contracts/wrappers/PoolFactory';

export {
    buildSponsorPayload,
    buildWhitelist,
    gameRulesToCell,
    parseGameRules,
    parsePoolConfig,
    parseParticipants,
    poolTermsToCell,
    PoolConfigLayoutError,
} from '../../../contracts/wrappers/pool-config';

export type {
    GameRules,
    ParticipantEntry,
    PoolConfigView,
    PoolTerms,
} from '../../../contracts/wrappers/pool-config';

export {
    LogTopics,
    PerfType,
    PoolErrors,
    PoolLimits,
    PoolOpcodes,
    PoolState,
    RefundReason,
    ScorePoints,
} from '../../../contracts/wrappers/pool-opcodes';

export { FaucetParams, JettonErrors, JettonOpcodes } from '../../../contracts/wrappers/jetton-opcodes';

export { GasBudget } from '../../../contracts/wrappers/gas-budget';

export { buildJettonTransferBody, TestUsdtWallet } from '../../../contracts/wrappers/TestUsdtWallet';
export { TestUsdtMaster } from '../../../contracts/wrappers/TestUsdtMaster';
