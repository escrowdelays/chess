import { Address, beginCell, Cell, toNano } from '@ton/core';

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
 * What serving one pool costs the oracle, at the values it attaches to its own messages.
 *
 * The oracle pays out of its own wallet for everything the pool cannot pay for itself: the
 * pokes that move a pool between phases, because nobody is paid for sending one, and the score
 * report, which travels in chunks of `RESULTS_CHUNK_SIZE` seats so that one message stays
 * inside the gas limit. Three pokes is the ceiling rather than the rule — the last one, out of
 * quarantine, is normally sent by whoever wants their share first — and the report is sized on
 * the roster cap because that is the only number known while the pool is being created.
 *
 * These mirror `POKE_VALUE`, `SUBMIT_RESULTS_VALUE` and `RESULTS_CHUNK_SIZE` in the oracle's
 * config, which are its defaults and not something this app can read. An operator who runs
 * with other values is the one paying the difference, and it is a difference in TON per pool,
 * not a broken pool: nothing here is a price the contracts enforce.
 */
const ORACLE_POKES_PER_POOL = 3n;
const ORACLE_POKE_VALUE = toNano('0.05');
const ORACLE_REPORT_CHUNK_VALUE = toNano('0.1');
const ORACLE_REPORT_CHUNK_SIZE = 25;

export function oraclePrepayment(maxParticipants: number): bigint {
    const chunks = BigInt(Math.max(1, Math.ceil(maxParticipants / ORACLE_REPORT_CHUNK_SIZE)));
    return ORACLE_POKES_PER_POOL * ORACLE_POKE_VALUE + chunks * ORACLE_REPORT_CHUNK_VALUE;
}

/**
 * The oracle's costs, paid forward by the creator in the same signature as the pool.
 *
 * It is a plain transfer to the oracle's wallet, and deliberately nothing more: no contract
 * records it, no pool checks it, and an oracle serves a pool that never paid exactly as it
 * serves one that did. That is the whole design. A payment the service depended on would
 * create a pool that exists and is ignored — a state somebody has to notice, explain and
 * repair — and that is worth more than the TON it would save.
 *
 * The recipient comes from the factory, which is where the pool itself will read it from when
 * it decides whose reports to trust. Taking it from this browser's settings would let a
 * mistyped address quietly send the money to a stranger.
 */
export function oraclePrepaymentMessage(args: {
    oracle: Address;
    maxParticipants: number;
    poolSeqno: number;
}): TonConnectMessage {
    return message(
        args.oracle,
        oraclePrepayment(args.maxParticipants),
        // A text comment, which is what a wallet shows and what an operator reads. The seqno
        // alone identifies the pool, because the sender of this transfer is its creator and the
        // pair (creator, seqno) is what the factory turns into an address.
        beginCell()
            .storeUint(0, 32)
            .storeStringTail(`chesscrow pool ${args.poolSeqno}`)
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
