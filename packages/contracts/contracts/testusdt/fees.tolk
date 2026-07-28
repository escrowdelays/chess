const MINIMAL_MESSAGE_VALUE_BOUND = ton("0.01")

const MIN_TONS_FOR_STORAGE = ton("0.01")

const JETTON_WALLET_GAS_CONSUMPTION = ton("0.015")

/// Amount handed out per faucet call: 10 000 tokens with 6 decimals.
const FAUCET_AMOUNT = 10000000000

/// TON required to cover deploying the recipient wallet and the internal transfer.
const FAUCET_MIN_TON = ton("0.05")

/// TON forwarded to the recipient wallet together with the minted amount.
const FAUCET_FORWARD_TON = ton("0.03")
