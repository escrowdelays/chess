// TEP-74 / TEP-89 message layouts, shared by the test token and by protocol contracts.
//
// Layouts follow the reference Tolk jetton implementation from ton-blockchain/tolk-bench
// (contracts_Tolk/01_jetton), so that the test token is wire-compatible with real
// jettons such as USDT on TON.

type ForwardPayloadRemainder = RemainingBitsAndRefs

/// Owner -> own jetton wallet: "send jettons to someone".
struct (0x0f8a7ea5) AskToTransfer {
    queryId: uint64
    jettonAmount: coins
    transferRecipient: address
    sendExcessesTo: address?
    customPayload: cell?
    forwardTonAmount: coins
    forwardPayload: ForwardPayloadRemainder
}

/// Jetton wallet -> its owner: "you have received jettons".
/// This is the message protocol contracts listen to in order to detect incoming deposits.
struct (0x7362d09c) TransferNotificationForRecipient {
    queryId: uint64
    jettonAmount: coins
    transferInitiator: address?
    forwardPayload: ForwardPayloadRemainder
}

/// Jetton wallet -> jetton wallet: the actual value transfer step.
struct (0x178d4519) InternalTransferStep {
    queryId: uint64
    jettonAmount: coins
    transferInitiator: address? // null when minting (not initiated by another wallet)
    sendExcessesTo: address?
    forwardTonAmount: coins
    forwardPayload: ForwardPayloadRemainder
}

/// Generic "here is your TON change back".
struct (0xd53276db) ReturnExcessesBack {
    queryId: uint64
}

struct (0x595f07bc) AskToBurn {
    queryId: uint64
    jettonAmount: coins
    sendExcessesTo: address?
    customPayload: cell?
}

struct (0x7bdd97de) BurnNotificationForMinter {
    queryId: uint64
    jettonAmount: coins
    burnInitiator: address
    sendExcessesTo: address?
}

/// TEP-89 discovery.
struct (0x2c76b973) RequestWalletAddress {
    queryId: uint64
    ownerAddress: address
    includeOwnerAddress: bool
}

struct (0xd1735400) ResponseWalletAddress {
    queryId: uint64
    jettonWalletAddress: address?
    ownerAddress: Cell<address>?
}

struct (0x00000015) MintNewJettons {
    queryId: uint64
    mintRecipient: address
    tonAmount: coins
    internalTransferMsg: Cell<InternalTransferStep>
}

struct (0x00000003) ChangeMinterAdmin {
    queryId: uint64
    newAdminAddress: address
}

struct (0x00000004) ChangeMinterContent {
    queryId: uint64
    newContent: cell
}

/// Testnet-only: permissionless self-service faucet.
/// Deliberately NOT part of TEP-74 — see TestUsdtMaster.tolk.
struct (0x0faa1c71) FaucetMint {
    queryId: uint64
}
