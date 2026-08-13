import { Address, beginCell, Cell } from '@ton/core';

import {
    buildJettonTransferBody,
    buildSponsorPayload,
    FaucetParams,
    GasBudget,
    JettonOpcodes,
    PoolOpcodes,
    poolTermsToCell,
} from './contracts';
import type { PoolTerms } from './contracts';

/**
 * Every transaction the app can ask a wallet to sign, as a TON Connect message.
 *
 * TON Connect takes a destination, a TON amount and a body as base64 — there is no `Sender`
 * to hand to the contract wrappers, so the bodies are built here from the same serializers the
 * wrappers use. Nothing in this file talks to the network: a message is a value, and the wallet
 * decides whether it is ever sent.
 */

export type TonConnectMessage = {
    address: string;
    amount: string;
    payload?: string;
    stateInit?: string;
};

/** Re-exported so callers can quote the price of a button without reaching past this file. */
export { GasBudget };

function message(to: Address, amount: bigint, body?: Cell): TonConnectMessage {
    return {
        address: to.toString(),
        amount: amount.toString(),
        ...(body ? { payload: body.toBoc().toString('base64') } : {}),
    };
}

export function createPoolMessage(factory: Address, poolSeqno: number, terms: PoolTerms): TonConnectMessage {
    return message(
        factory,
        GasBudget.CREATE_POOL,
        beginCell()
            .storeUint(PoolOpcodes.CREATE_POOL, 32)
            .storeUint(0n, 64)
            .storeUint(poolSeqno, 32)
            .storeRef(poolTermsToCell(terms))
            .endCell(),
    );
}

/**
 * A buy-in is an ordinary jetton transfer; what makes it a join is the forward payload, which
 * is the permit the oracle signed. The player's own wallet is the sender, so the app never
 * holds a key and the oracle never pays for the entry.
 */
export function joinMessage(args: {
    playerJettonWallet: Address;
    pool: Address;
    buyIn: bigint;
    player: Address;
    permitPayload: string;
}): TonConnectMessage {
    return message(
        args.playerJettonWallet,
        GasBudget.JETTON_TRANSFER,
        buildJettonTransferBody({
            jettonAmount: args.buyIn,
            recipient: args.pool,
            sendExcessesTo: args.player,
            forwardTonAmount: GasBudget.JETTON_FORWARD,
            forwardPayload: Cell.fromBase64(args.permitPayload),
        }),
    );
}

export function sponsorMessage(args: {
    creatorJettonWallet: Address;
    pool: Address;
    amount: bigint;
    creator: Address;
}): TonConnectMessage {
    return message(
        args.creatorJettonWallet,
        GasBudget.JETTON_TRANSFER,
        buildJettonTransferBody({
            jettonAmount: args.amount,
            recipient: args.pool,
            sendExcessesTo: args.creator,
            forwardTonAmount: GasBudget.JETTON_FORWARD,
            forwardPayload: buildSponsorPayload(),
        }),
    );
}

export function claimMessage(pool: Address): TonConnectMessage {
    return message(
        pool,
        GasBudget.CLAIM,
        beginCell().storeUint(PoolOpcodes.CLAIM, 32).storeUint(0n, 64).endCell(),
    );
}

export function pokeMessage(pool: Address): TonConnectMessage {
    return message(
        pool,
        GasBudget.POKE,
        beginCell().storeUint(PoolOpcodes.POKE_STATE, 32).storeUint(0n, 64).endCell(),
    );
}

/**
 * Test tokens for the caller, straight from the jetton master.
 *
 * The faucet is an unrestricted extension of the testnet tUSDT master — no admin key, no
 * arguments, always the same amount to whoever asked — which is why the app can offer it as a
 * button. It exists on this jetton only; on mainnet the master is the real USDT and there is
 * nothing here to call.
 */
export function faucetMessage(jettonMaster: Address): TonConnectMessage {
    return message(
        jettonMaster,
        GasBudget.FAUCET,
        beginCell().storeUint(JettonOpcodes.FAUCET_MINT, 32).storeUint(0n, 64).endCell(),
    );
}

export const FAUCET_AMOUNT = FaucetParams.AMOUNT;

/** Only before anybody has paid in; after that the creator's escape hatch is closed. */
export function cancelMessage(pool: Address): TonConnectMessage {
    return message(
        pool,
        GasBudget.POKE,
        beginCell().storeUint(PoolOpcodes.CANCEL_POOL, 32).storeUint(0n, 64).endCell(),
    );
}
