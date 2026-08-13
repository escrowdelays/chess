import { toNano } from '@ton/core';

/**
 * What a client has to attach to each call it makes to a pool.
 *
 * These are budgets, not fees, and the two halves behave differently. A wallet returns the
 * excess of a message it sends, so being generous with the total costs nothing; but whatever
 * is forwarded *into* a pool stays there — a pool pays out jettons and never pays out TON —
 * so the forward is the part that is really spent. That is why the numbers below are not one
 * flat figure: the totals are comfortable, the forwards are close to the bone.
 *
 * Every floor named here was measured against the compiled contracts in
 * `tests/gas-budget.spec.ts`, which also runs a whole pool at exactly these values. Raising a
 * budget is always safe; lowering one is a question for that test, not for judgement.
 */
export const GasBudget = {
    /** Deploy plus the TEP-89 discovery the pool sends itself on initialization; floor 0.055. */
    CREATE_POOL: toNano('0.1'),

    /** A jetton wallet chain costs about 0.05 above whatever it forwards. */
    JETTON_TRANSFER: toNano('0.2'),

    /**
     * What reaches the pool, and the one number a deposit really costs. It buys more than the
     * seat: a permit the pool refuses is sent back out of this same value, and a refund is a
     * jetton transfer of its own — which is why the floor here is 0.045 and not the 0.004 that
     * a join which succeeds gets by on.
     */
    JETTON_FORWARD: toNano('0.08'),

    /** A claim makes the pool send jettons, so it pays for a transfer of its own; floor 0.05. */
    CLAIM: toNano('0.1'),

    /** A poke rewrites one field and sends nothing; floor is under 0.005. */
    POKE: toNano('0.02'),

    /**
     * Twice the contract's minimum on purpose. The master forwards most of what it receives to
     * deploy the recipient's jetton wallet, so a call at exactly the minimum leaves it paying
     * for the mint out of its own balance — and the faucet has no balance of its own.
     */
    FAUCET: toNano('0.1'),
} as const;
