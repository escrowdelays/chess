/**
 * Opcodes must stay in sync with contracts/shared/jetton-messages.tolk.
 * All values except FAUCET_MINT are fixed by TEP-74 / TEP-89.
 */
export const JettonOpcodes = {
    TRANSFER: 0x0f8a7ea5,
    TRANSFER_NOTIFICATION: 0x7362d09c,
    INTERNAL_TRANSFER: 0x178d4519,
    EXCESSES: 0xd53276db,
    BURN: 0x595f07bc,
    BURN_NOTIFICATION: 0x7bdd97de,
    REQUEST_WALLET_ADDRESS: 0x2c76b973,
    RESPONSE_WALLET_ADDRESS: 0xd1735400,
    MINT: 0x00000015,
    CHANGE_ADMIN: 0x00000003,
    CHANGE_CONTENT: 0x00000004,
    /** testnet-only extension */
    FAUCET_MINT: 0x0faa1c71,
} as const;

/** Mirrors contracts/testusdt/errors.tolk */
export const JettonErrors = {
    NOT_FROM_ADMIN: 73,
    UNAUTHORIZED_BURN: 74,
    NOT_ENOUGH_AMOUNT_TO_RESPOND: 75,
    WRONG_WORKCHAIN: 333,
    NOT_FROM_OWNER: 705,
    NOT_ENOUGH_BALANCE: 706,
    INVALID_WALLET: 707,
    INVALID_PAYLOAD: 708,
    NOT_ENOUGH_TON: 709,
} as const;

/** Mirrors contracts/testusdt/fees.tolk */
export const FaucetParams = {
    /** 10 000 tokens with 6 decimals */
    AMOUNT: 10_000_000_000n,
    MIN_TON: 50_000_000n,
} as const;
